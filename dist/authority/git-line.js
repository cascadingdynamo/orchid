import { ANY_VARIABLE, assignedVariables, assignmentWord, walkCommands } from "../shell/walk.js";
import { mayStartWith } from "../shell/glob.js";
/**
 * A line that runs git (#164 review, round 8). Rounds 5 to 7 denied the bash features that change
 * which git runs or what it reads, one at a time, and each review found more. So a line that runs
 * git, or may, is held to a small positive grammar instead, and anything outside it is refused:
 * every word is plain text after quote removal, no variable is set, and beside git there are only
 * the plain commands below. This closes the easy paths; the OS sandbox is the boundary (#106).
 *
 * In a sandboxed session (#598, #599) only what can change which git runs, or what it reads, is held
 * to that: git's own words, variables git reads, and builtins that change this shell. A program
 * beside git can't reach this shell, and a loop or a variable for a command that isn't git can't
 * reach git.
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
/**
 * In a sandboxed session: the builtins (bash's and zsh's) that run code in this shell or change what a
 * later word on the line runs. Any other command is a program, which can't change the shell git runs in.
 */
const CHANGES_SHELL = new Set("eval let source . exec alias unalias trap enable disable hash rehash shopt setopt unsetopt emulate builtin mapfile readarray coproc function functions autoload zmodload fc bind complete".split(" "));
/** Programs whose arguments are a command, or a script, to run. */
const RUNS_ITS_WORDS = new Set("sh bash zsh dash ksh fish su env xargs parallel flock watch nohup stdbuf ionice nice timeout time sudo doas setsid strace ltrace unshare nsenter script busybox".split(" "));
/** Variables git, the loader or the shell reads (any case: zsh ties `path` to PATH, curl reads `http_proxy`). */
const GIT_READS = /^(GIT|ORCHID|LD|DYLD|SSH|XDG|BASH|ZSH|PERL|LESS|GNUPG|GPG|LC)(_?\w*)$|_PROXY$|^(PATH|HOME|USER|LOGNAME|IFS|ENV|SHELL|SHELLOPTS|CDPATH|FPATH|MANPATH|MODULE_PATH|FUNCTIONS|ALIASES|COMMANDS|PWD|OLDPWD|TMPDIR|PAGER|EDITOR|VISUAL|BROWSER|ZDOTDIR|EMAIL|LANG|PROMPT_COMMAND|PS[0-4]|OPTIND|POSIXLY_CORRECT)$/i;
/** A git subcommand's operands that may be a glob or braces: it only reads them, or stages or commits what they match. */
const TAKES_GLOBS = new Set(["add", "commit", "status", "diff", "log", "show", "ls-files", "blame", "grep"]);
/** An expansion that only gives a value: `$x`, `${x}`, `${x%.ts}`, `${x:-y}`, `$(...)` (its commands are judged on their own). Any other may assign or run code. */
export const COMPLEX = /\$(?:\(\(|\[|\{(?![A-Za-z_]\w*(?:(?::?[-+]|[%#]{1,2})[^$`{}[\]]*)?\}))/;
/** Whether a variable changes which program a name runs, or what one loads. */
const steersShell = (name) => name === ANY_VARIABLE || GIT_READS.test(name);
const READ_VARIABLE = (name) => `\`${name}\` is a variable git or the shell reads, so a line that runs git can't set it. Drop it.`;
const SETS = "A line that runs git can't set variables; run that in a separate command.";
const LOOP = " To work on several files, name them for git (`git add a.ts b.ts`) or give a pathspec (`git add '*.ts'`).";
export const UNREADABLE = "Orchid cannot read all of this line (a function or an array, say), so it can't tell whether it runs git. Put that part in a script file, or write it as plain commands.";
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
    if (part === "[" || part === "[[")
        return false;
    return part === "" || /[$`*?[\]{}~]/.test(part) || isGit(part) || /^git-/i.test(part);
}
/** A word bash takes as it is written: no expansion, substitution, brace, glob or `~`. */
const literal = (w) => !w.expands && !w.braces && !w.pattern && !w.opaque && w.substitutions.length === 0;
/** Every item in `list`, its groups' and case arms' too, and those in the commands substituted into its words. */
export function* items(list) {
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
    if (walkCommands(command, start, (words) => (!assignmentWord(words[0]) && nameMayBeGit(words[0]) ? true : undefined), () => true))
        return "command";
    for (const item of items(parsed.script.list)) {
        const [name, ...args] = item.kind === "command" ? commandWords(item.words) : [];
        if (name && literal(name) && !BESIDE_GIT.has(name.text) && !INERT.has(name.text) && args.some((w) => literal(w) && isGit(w.text)))
            return "argument";
    }
    return undefined;
}
const SCRIPT_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** `bash "$TMPDIR/run.sh"`: a shell whose only words the shell works out name a file in the session's temp folder (`tmp`), so it runs a script as `bash ./run.sh` does. */
export function shellOfTmpScript(words, dynamic, tmp) {
    if (!SCRIPT_SHELLS.has(words[0] ?? ""))
        return false;
    // Plain options, never -c (a command string), then the script; its own arguments are the script's, as for `./x.sh "$PWD"`.
    let i = 1;
    while (i < words.length && !dynamic[i] && words[i].startsWith("-") && words[i] !== "--") {
        if (/^-[a-zA-Z]*c|^--/.test(words[i]) && words[i] !== "--")
            return false;
        i++;
    }
    if (words[i] === "--")
        i++;
    return i < words.length && !!dynamic[i] && tmp(words[i]);
}
/**
 * For a sandboxed worker in its own worktree (#617 review): whether git may run on a line Orchid
 * parsed. Only a word that is git (any case, quotes removed), a command name the shell works out,
 * `eval`, or a shell whose script a variable names (`tmp(word)` aside: the session's temp folder)
 * counts; a wrapper's or shell's other words the walk can't follow don't, as the OS sandbox holds
 * them. Unparsed lines keep mayRunGit's answer.
 */
export function sandboxedMayRunGit(command, parsed, start, tmp) {
    const plain = mayRunGit(command, parsed, start);
    if (!plain || !parsed.ok)
        return plain;
    let shellOfTmp = false;
    const found = walkCommands(command, start, (words, _at, _depth, dynamic) => {
        const name = words[0] ?? "";
        shellOfTmp = false;
        if (words.some((w) => /^git$/i.test(w.split(/[\\/]/).at(-1) ?? "")) || dynamic[0] || name === "eval")
            return true;
        if (SCRIPT_SHELLS.has(name) && words.slice(1).some((w, i) => dynamic[i + 1])) {
            if (shellOfTmpScript(words, dynamic, tmp))
                shellOfTmp = true;
            else
                return true;
        }
        return undefined;
    }, 
    // What the walk can't follow: only a shell running a script in the temp folder, just judged, is no sign of git.
    () => !shellOfTmp);
    return found ? plain : undefined;
}
/** Every way a line that may run git breaks the grammar. Assumes mayRunGit; git's own options are judged elsewhere. */
export function gitLineProblems(parsed, how, sandboxed = false) {
    if (!parsed.ok)
        return [UNREADABLE];
    const out = [];
    const all = [...items(parsed.script.list)];
    for (const item of all) {
        if (item.kind === "subshell" && item.arith !== undefined)
            out.push(worked(`((${item.arith}))`));
        if (sandboxed) {
            const words = item.kind === "command" ? item.words : item.kind === "case" ? [item.subject, ...item.patterns] : [];
            const complex = [...words, ...item.redirects.map((r) => r.target)].find((w) => w.expands && COMPLEX.test(w.text));
            if (complex)
                out.push(worked(complex.text));
            else if (item.kind === "command" && item.words.length)
                out.push(...(sandboxedProblem(item.words) ?? []));
            continue;
        }
        if (item.kind === "case")
            out.push(beside("case"));
        for (const r of item.redirects) {
            if ((r.op === "<<" || r.op === "<<-") && r.target.expands)
                out.push("A heredoc on a line that runs git takes a quoted delimiter (<<'EOF') or a body without $ and backticks, which the shell works out when the line runs.");
            if (r.op !== "<<" && r.op !== "<<-" && !literal(r.target))
                out.push(worked(r.target.text));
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
            out.push(how === "argument"
                ? `\`${named}\` with a \`git\` argument can't be checked: Orchid treats it as running git, and it is not one of the plain commands allowed beside git. Run git directly, with its arguments written out.`
                : `\`${named}\` runs git here, and Orchid judges git only when it runs directly. Run git directly, with its arguments written out.`);
        }
        else if (problem)
            out.push(problem);
    }
    return out;
}
/** Why one command of a sandboxed session's git line may change which git runs or what it reads. */
function sandboxedProblem(all) {
    let words = all;
    while (words.length && literal(words[0]) && KEYWORDS.has(words[0].text))
        words = words.slice(1);
    const prefix = [];
    while (words.length && assignmentWord(words[0].text))
        prefix.push(...assignedVariables([words[0].text], [words[0].expands])), (words = words.slice(1));
    const set = [...prefix, ...assignedVariables(words.map((w) => w.text), words.map((w) => w.expands))];
    // `PATH=x npm test` sets it for npm alone; with no command, for the rest of the line.
    const steers = (words.length ? set.slice(prefix.length) : set).find(steersShell) ?? prefix.find((v) => v === ANY_VARIABLE);
    if (steers)
        return [steers === ANY_VARIABLE ? SETS : READ_VARIABLE(steers)];
    const [first, ...rest] = words;
    if (!first)
        return undefined;
    const name = first.text;
    if (!literal(first) && nameMayBeGit(name))
        return [`\`${short(name)}\` names a command only when the line runs, so it may be git. Name the program in plain text.`];
    if (isGit(name)) {
        // `X=1 git ...` hands X to git.
        if (prefix.length)
            return [SETS];
        return gitWordsProblem(words);
    }
    const git = /^git-(.+)$/i.exec(name.split(/[\\/]/).at(-1));
    if (git)
        return [`\`${short(name)}\` is one of git's own programs; run it as \`git ${git[1]}\` so Orchid can judge it.`];
    const args = rest.map((w) => w.text);
    if (CHANGES_SHELL.has(name) || (name === "command" && !/^-[vV]$/.test(args[0] ?? "") && args.length > 0) || (/^(declare|typeset|local)$/.test(name) && args.some((a) => /^-\w*n/.test(a))) || (name === "set" && setProblem(args)))
        return [`\`${short(name)}\` can change what git runs as on this line. Run it in a separate command.`];
    const tested = arithmeticTest(name, args);
    if (tested)
        return [tested];
    const base = name.split(/[\\/]/).at(-1);
    const runs = RUNS_ITS_WORDS.has(base) ? args.some((a) => /\bgit\b/i.test(a.replace(/[\\'"]/g, ""))) : !BESIDE_GIT.has(name) && !INERT.has(name) && rest.some((w) => literal(w) && isGit(w.text));
    if (runs)
        return [`\`${short(name)}\` runs git here, and Orchid judges git only when it runs directly. Run git directly, with its arguments written out.`];
    return undefined;
}
/** Git's own words in a sandboxed session: plain text, but for a quoted commit message and the files a reading subcommand, add or commit is given. */
function gitWordsProblem(words) {
    const sub = words[1]?.text ?? "";
    const bad = words.find((w, i) => {
        if (literal(w))
            return false;
        if (w.expands)
            return !(sub === "commit" && w.single && !w.pattern && !w.opaque && !COMPLEX.test(w.text) && /^(-a?m|--message)$/.test(words[i - 1].text));
        return !(i > 1 && TAKES_GLOBS.has(sub) && !mayStartWith(w.source, "-") && !w.text.startsWith("~"));
    });
    return bad ? [worked(bad.text, sub === "commit")] : undefined;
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
        return arithmeticTest(name, args) ?? badWord(words);
    }
    return badWord(words);
}
/** Why a test's operands may run as arithmetic, which can set variables or run commands. */
function arithmeticTest(name, args) {
    // `test -v 'a[PATH=1]'` evaluates the subscript as arithmetic, which assigns.
    if ((name === "test" || name === "[" || name === "[[") && args.some((a) => /^-[vR]$/.test(a)))
        return `\`${name} -v\` reads its operand as a variable, whose subscript can set variables. Run it in a separate command.`;
    // `[[ x -eq 0 ]]` evaluates both sides as arithmetic, which reads and sets variables (test and [ do not).
    const arith = (i) => /^-(eq|ne|lt|le|gt|ge)$/.test(args[i] ?? "") && !(/^[+-]?\d+$/.test(args[i - 1] ?? "") && /^[+-]?\d+$/.test(args[i + 1] ?? ""));
    if (name === "[[" && args.some((_, i) => arith(i)))
        return "`[[ a -eq b ]]` evaluates its operands as arithmetic, which can set variables; on a line that runs git give it plain numbers, or run it in a separate command.";
    return undefined;
}
function badWord(words) {
    const bad = words.find((w) => !literal(w));
    return bad ? worked(bad.text, isGit(words[0].text) && words.some((w) => w.text === "commit")) : undefined;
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
