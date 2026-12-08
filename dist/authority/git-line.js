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
    ...["cd", "pwd", "echo", "printf", "test", "[", "true", "false", "set", "command", "fi", "done"],
    ...["ls", "cat", "head", "tail", "wc", "grep", "sed", "sort", "uniq", "cut", "tr", "diff", "mkdir", "cp", "mv", "rm", "touch"],
    ...["npm", "node", "npx", "tsc", "gh", "orchid", "make"],
]);
/** Words that only shape the line (`if git diff --quiet; then ...`); the parser leaves them in a command's words. */
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!"]);
/** Builtins that set variables. */
const ASSIGNS = new Set(["declare", "typeset", "local", "readonly", "export", "unset", "read", "mapfile", "readarray", "let", "getopts", "for", "select"]);
const SET_OPTIONS = new Set(["pipefail", "errexit", "nounset", "xtrace"]);
const SETS = "A line that runs git can't set variables; run that in a separate command.";
const LOOP = " To work on several files, name them for git (`git add a.ts b.ts`) or give a pathspec (`git add '*.ts'`).";
const UNREADABLE = "Orchid cannot read all of this line, and it may run git. Run git on a line of its own, with plain words beside it.";
const short = (text) => (text.length > 40 ? `${text.slice(0, 37)}...` : text);
const beside = (name) => `A line that runs git may use only plain commands beside it (cd, ls, cat, grep, sed, echo, test, mkdir, cp, mv, rm, npm, node, gh, make and a few more); run \`${short(name)}\` in a separate command.`;
/** Git by name, any case (Windows and macOS find `GIT` as git), with a folder or `.exe`. */
export const isGit = (word) => /^git(\.exe)?$/i.test(word.split(/[\\/]/).at(-1));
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
/**
 * Whether a line may run git: a command it runs is named git, or by a word that is not plain text
 * (`$G`, `{git,status}`, `gi?`), a plain word anywhere names git (`setsid git ...`: a program that
 * runs another), or the walk cannot follow a script (`sh -c "$x"`, nesting too deep). A line the
 * parser cannot read may run git when its text holds `git` in any case once quotes and backslashes
 * are gone, or holds `$'`, `${`, `$(`, a backtick or `{a,b}`, from which a name can be built.
 */
export function mayRunGit(command, parsed, start) {
    if (!parsed.ok)
        return /git/i.test(command.replace(/[\\'"]/g, "")) || /\$'|\$\{|\$\(|`|\{[^{}]*,[^{}]*\}/.test(command);
    const named = walkCommands(command, start, (words, _at, _depth, dynamic) => (isGit(words[0]) || /^git-/i.test(words[0]) || dynamic[0] || /[*?[]|^~/.test(words[0]) ? true : undefined), () => true);
    if (named)
        return true;
    for (const item of items(parsed.script.list))
        if (item.kind === "command" && item.words.some((w) => literal(w) && isGit(w.text)))
            return true;
    return false;
}
/** Why a line that may run git breaks the grammar, or undefined. Assumes mayRunGit; git's own options are judged elsewhere. */
export function gitLineProblem(parsed) {
    if (!parsed.ok)
        return UNREADABLE;
    for (const item of items(parsed.script.list)) {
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
    if (!literal(first))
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
        if ((name === "test" || name === "[") && args.some((a) => /^-[vR]$/.test(a)))
            return `\`${name} -v\` reads its operand as a variable, whose subscript can set variables. Run it in a separate command.`;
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
