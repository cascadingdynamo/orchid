import { assignmentWord, walkCommands } from "../shell/walk.js";
/**
 * A line that runs git (#164 review, round 8). Rounds 5 to 7 denied the bash features that change
 * which git runs or what it reads, one at a time, and each review found more. So a line that runs
 * git, or may, is held to a small positive grammar instead, and anything outside it is refused:
 * every word is plain text after quote removal, no variable is set, and beside git there are only
 * the plain commands below. This closes the easy paths; the OS sandbox is the boundary (#106).
 */
/** The commands a git line may use beside git: none of them changes this shell or reads its words as code. */
const BESIDE_GIT = new Set([
    ...["cd", "pwd", "echo", "printf", "test", "[", "[[", "true", "false", "set", "command", "fi", "done"],
    ...["ls", "cat", "head", "tail", "wc", "grep", "sed", "sort", "uniq", "cut", "tr", "diff", "mkdir", "cp", "mv", "rm", "touch"],
    ...["npm", "node", "npx", "tsc", "gh", "orchid", "make"],
]);
/** Programs that take `git` as a plain argument without running it (`which git`, `apt install git`). */
const INERT = new Set(["which", "type", "whereis", "man", "apt", "apt-get", "brew", "pip", "pytest", "grep", "rg", "echo", "printf"]);
/** Words that only shape the line (`if git diff --quiet; then ...`); the parser leaves them in a command's words. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!"]);
/** Builtins that set variables. */
const ASSIGNS = new Set(["declare", "typeset", "local", "readonly", "export", "unset", "read", "mapfile", "readarray", "let", "getopts", "for", "select"]);
const SET_OPTIONS = new Set(["pipefail", "errexit", "nounset", "xtrace"]);
const SETS = "A line that runs git can't set variables; run that in a separate command.";
const LOOP = " To work on several files, name them for git (`git add a.ts b.ts`) or give a pathspec (`git add '*.ts'`).";
const UNREADABLE = "Orchid cannot read all of this line, and it may run git. Run git on a line of its own, with plain words beside it.";
const short = (text) => (text.length > 40 ? `${text.slice(0, 37)}...` : text);
const BESIDE = "A line that runs git may use only plain commands beside it";
const beside = (name) => `${BESIDE} (cd, ls, cat, grep, sed, echo, test, mkdir, cp, mv, rm, npm, node, gh, make and a few more); run \`${short(name)}\` in a separate command.`;
/** Git by name, any case (Windows and macOS find `GIT` as git), with a folder or `.exe`. */
export const isGit = (word) => /^git(\.exe)?$/i.test(word.split(/[\\/]/).at(-1));
/**
 * Whether a command name may be git: its part after the last `/` outside an expansion is empty,
 * holds an expansion, glob, brace or `~`, or is git or git-<name>. `$HOME/bin/tool` is that tool;
 * `$G`, `$HOME/$x`, `gi?` and `$(echo /x/git)` may be git.
 */
function nameMayBeGit(name) {
    let depth = 0;
    let tick = false;
    let last = -1;
    for (let i = 0; i < name.length; i++) {
        const c = name[i];
        if (c === "`")
            tick = !tick;
        else if (c === "$" && (name[i + 1] === "(" || name[i + 1] === "{"))
            (depth++, i++);
        else if (depth > 0 && (c === "(" || c === "{"))
            depth++;
        else if (depth > 0 && (c === ")" || c === "}"))
            depth--;
        else if (c === "/" && depth === 0 && !tick)
            last = i;
    }
    const part = name.slice(last + 1);
    return part === "" || /[$`*?[\]{}~]/.test(part) || isGit(part) || /^git-/i.test(part);
}
/** A word bash takes as it is written: no expansion, substitution, brace, glob or `~`. */
const literal = (w) => !w.expands && !w.braces && !w.pattern && !w.opaque && w.substitutions.length === 0;
/** Every item in `list`, its groups' and case arms' too, and those in the commands substituted into its words. */
function* items(list) {
    for (const pl of list.pipelines) {
        for (const item of pl.items) {
            yield item;
            const words = item.kind === "command" ? item.words : item.kind === "case" ? [item.subject, ...item.patterns] : [];
            for (const w of [...words, ...item.redirects.map((r) => r.target)])
                for (const sub of w.substitutions)
                    yield* items(sub);
            for (const body of item.kind === "command" ? [] : item.kind === "case" ? item.arms : [item.body])
                yield* items(body);
        }
    }
}
/** A command's words without the keywords and assignments in front of it. */
function commandWords(words) {
    let i = 0;
    while (i < words.length && literal(words[i]) && (KEYWORDS.has(words[i].text) || assignmentWord(words[i].text)))
        i++;
    return words.slice(i);
}
/**
 * Whether a line may run git, and how: "command" when a command it runs is git, or is named so it
 * may be (nameMayBeGit), or the walk cannot follow a script (`sh -c "$x"`, nesting too deep);
 * "argument" when a plain `git` word is an argument of a program that may run it (`setsid git`),
 * that is, one neither allowed beside git nor INERT. A line the parser cannot read may run git when
 * its text holds `git` in any case once quotes and backslashes are gone, or holds any `$`,
 * backtick, glob character, `~` or brace expansion: a function definition makes a line unreadable,
 * and a name can be built from those.
 */
export function mayRunGit(command, parsed, start) {
    if (!parsed.ok)
        return /git/i.test(command.replace(/[\\'"]/g, "")) || /[$`*?[~]|\{[^{}]*(,|\.\.)[^{}]*\}/.test(command) ? "command" : undefined;
    if (walkCommands(command, start, (words) => (nameMayBeGit(words[0]) ? true : undefined), () => true))
        return "command";
    for (const item of items(parsed.script.list)) {
        const [name, ...args] = item.kind === "command" ? commandWords(item.words) : [];
        if (name && literal(name) && !BESIDE_GIT.has(name.text) && !INERT.has(name.text) && args.some((w) => literal(w) && isGit(w.text)))
            return "argument";
    }
    return undefined;
}
/** Why a line that may run git breaks the grammar, or undefined. Assumes mayRunGit; git's own options are judged elsewhere. */
export function gitLineProblem(parsed, how) {
    if (!parsed.ok)
        return UNREADABLE;
    const all = [...items(parsed.script.list)];
    for (const item of all) {
        if (item.kind === "subshell" && item.arith !== undefined)
            return worked(`((${item.arith}))`);
        if (item.kind === "case")
            return beside("case");
        for (const r of item.redirects) {
            if ((r.op === "<<" || r.op === "<<-") && r.target.expands)
                return "A heredoc on a line that runs git takes a quoted delimiter (<<'EOF') or a body without $ and backticks, which the shell works out when the line runs.";
            if (r.op !== "<<" && r.op !== "<<-" && !literal(r.target))
                return worked(r.target.text);
        }
        if (item.kind !== "command")
            continue;
        let words = item.words;
        while (words.length && literal(words[0]) && KEYWORDS.has(words[0].text))
            words = words.slice(1);
        const problem = words.length ? commandProblem(words) : undefined;
        // Alone, or where git is only an argument, "run it separately" would not help: say why git counts.
        if (problem?.startsWith(BESIDE) && (how === "argument" || all.length === 1) && words.slice(1).some((w) => literal(w) && isGit(w.text))) {
            const named = short(words[0].text);
            return how === "argument"
                ? `\`${named}\` with a \`git\` argument can't be checked: Orchid treats it as running git, and it is not one of the plain commands allowed beside git. Run git directly, with its arguments written out.`
                : `\`${named}\` runs git here, and Orchid judges git only when it runs directly. Run git directly, with its arguments written out.`;
        }
        if (problem)
            return problem;
    }
    return undefined;
}
/** A word worked out when the line runs. */
const worked = (text, commit = false) => `\`${short(text)}\` is worked out by the shell when the line runs (a variable, substitution, glob, brace or ~), and a line that runs git takes only plain words. Write the value out, or run that part in a separate command.${commit ? " For a long commit message: git commit -F - <<'EOF'." : ""}`;
function commandProblem(words) {
    const [first, ...rest] = words;
    const name = first.text;
    if (assignmentWord(name))
        return SETS;
    if (!literal(first) && nameMayBeGit(name))
        return `\`${short(name)}\` names a command only when the line runs, so it may be git. Name the program in plain text.`;
    const args = rest.map((w) => w.text);
    if (!isGit(name)) {
        const git = /^git-(.+)$/i.exec(name.split(/[\\/]/).at(-1));
        if (git)
            return `\`${short(name)}\` is one of git's own programs; run it as \`git ${git[1]}\` so Orchid can judge it.`;
        if (ASSIGNS.has(name) || (name === "printf" && args.some((a) => /^-[a-zA-Z]*v/.test(a))))
            return name === "for" || name === "select" || name === "read" ? SETS + LOOP : SETS;
        if (!BESIDE_GIT.has(name))
            return beside(name);
        if (name === "command" && !/^-[vV]$/.test(args[0] ?? ""))
            return beside("command");
        if (name === "set" && setProblem(args))
            return beside(`set ${args.join(" ")}`);
        // `test -v 'a[PATH=1]'` evaluates the subscript as arithmetic, which assigns.
        if ((name === "test" || name === "[" || name === "[[") && args.some((a) => /^-[vR]$/.test(a)))
            return `\`${name} -v\` reads its operand as a variable, whose subscript can set variables. Run it in a separate command.`;
        // `[[ x -eq 0 ]]` evaluates both sides as arithmetic, which reads and sets variables (test and [ do not).
        const arith = (i) => /^-(eq|ne|lt|le|gt|ge)$/.test(args[i] ?? "") && !(/^[+-]?\d+$/.test(args[i - 1] ?? "") && /^[+-]?\d+$/.test(args[i + 1] ?? ""));
        if (name === "[[" && args.some((_, i) => arith(i)))
            return "`[[ a -eq b ]]` evaluates its operands as arithmetic, which can set variables; on a line that runs git give it plain numbers, or run it in a separate command.";
    }
    const bad = words.find((w) => !literal(w));
    return bad ? worked(bad.text, isGit(name) && args.includes("commit")) : undefined;
}
/** `set` with only -e, -u, -x and -o pipefail/errexit/nounset/xtrace. */
function setProblem(args) {
    let named = 0;
    for (const a of args) {
        if (named > 0 && SET_OPTIONS.has(a))
            named--;
        else if (!/^[-+][euxo]+$/.test(a))
            return true;
        else
            named += a.split("o").length - 1;
    }
    return named > 0;
}
