/**
 * Programs every supervised agent may run without asking, because with the arguments allowed
 * here they only read: they print to stdout and change no file, start no other program and use
 * no network. Agents need them to look around (the first real run spent a turn on each refusal
 * of `ls -la`, `wc -l` or `sed -n`). Each entry says which arguments would break that promise;
 * the refusal names what to use instead.
 *
 * To add a program: it must not write files, run commands or reach the network with any
 * argument, or its check must refuse the arguments that do.
 */
const anyArgs = () => undefined;
/** Refuses any of `flags`, also written `--flag=value` or bundled into short flags (`-ni`). */
function refuseFlags(flags, advice) {
    const long = flags.filter((f) => f.startsWith("--"));
    const short = flags.filter((f) => /^-[A-Za-z]$/.test(f)).map((f) => f[1]);
    const words = flags.filter((f) => !f.startsWith("--") && !/^-[A-Za-z]$/.test(f));
    return (args) => {
        for (const a of args) {
            if (a === "--")
                break;
            if (words.includes(a))
                return advice;
            if (a.startsWith("--") && long.some((f) => a === f || a.startsWith(`${f}=`)))
                return advice;
            if (/^-[A-Za-z]/.test(a) && !a.startsWith("--") && short.some((s) => a.slice(1).includes(s)))
                return advice;
        }
        return undefined;
    };
}
/** An address: a line number, `$`, a /regex/, or `first~step`. */
const ADDR = String.raw `(?:\d+(?:~\d+)?|\$|/(?:[^/\\]|\\.)*/I?)`;
/** sed commands that only print: p, =, l, q, d, n, and s/// without the w or e flags. */
const SED_COMMAND = new RegExp(String.raw `^\s*(?:${ADDR}(?:\s*,\s*(?:${ADDR}|\+\d+))?)?\s*!?\s*(?:[p=lqdnN]|s/(?:[^/\\]|\\.)*/(?:[^/\\]|\\.)*/[gpiI0-9]*)?\s*$`);
const SED_ADVICE = "Use sed only to print, such as `sed -n '1,80p' <file>`; edit files with the Edit tool.";
function sedCheck(args) {
    const scripts = [];
    let explicit = false;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "-e" || a === "--expression") {
            explicit = true;
            scripts.push(args[++i] ?? "");
        }
        else if (a.startsWith("--expression=")) {
            explicit = true;
            scripts.push(a.slice(13));
        }
        else if (a === "-f" || a.startsWith("--file") || a.startsWith("-i") || a.startsWith("--in-place") || /^-[a-zA-Z]*[if]/.test(a))
            return SED_ADVICE;
        else if (a.startsWith("-") && a !== "-")
            continue;
        else if (!explicit && !scripts.length)
            scripts.push(a);
    }
    if (!scripts.length)
        return SED_ADVICE;
    return scripts.every((s) => s.split(/[;\n]/).every((part) => SED_COMMAND.test(part))) ? undefined : SED_ADVICE;
}
const FIND_ADVICE = "Use find only to list, without -exec, -ok, -delete or -fprint; read what it finds with the Read tool, and remove files with `orchid archive <paths> --reason \"...\"`.";
export const READ_ONLY = {
    cat: anyArgs,
    head: anyArgs,
    tail: anyArgs,
    wc: anyArgs,
    ls: anyArgs,
    grep: anyArgs,
    egrep: anyArgs,
    fgrep: anyArgs,
    // --pre runs a program on every file it searches.
    rg: refuseFlags(["--pre"], "Run rg without --pre."),
    find: refuseFlags(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"], FIND_ADVICE),
    diff: anyArgs,
    cmp: anyArgs,
    comm: anyArgs,
    jq: anyArgs,
    // -o writes the result to a file; --compress-program runs one.
    sort: refuseFlags(["-o", "--output", "--compress-program"], "Run sort without -o; write files with the Write tool."),
    // A second file name is where uniq writes.
    uniq: (args) => (args.filter((a) => !a.startsWith("-")).length > 1 ? "Give uniq one input at most; it writes to a second name." : undefined),
    sed: sedCheck,
    cut: anyArgs,
    tr: anyArgs,
    nl: anyArgs,
    column: anyArgs,
    stat: anyArgs,
    du: anyArgs,
    df: anyArgs,
    realpath: anyArgs,
    readlink: anyArgs,
    basename: anyArgs,
    dirname: anyArgs,
    pwd: anyArgs,
    which: anyArgs,
    echo: anyArgs,
    printf: refuseFlags(["-v"], "Run printf without -v."),
    true: anyArgs,
};
export const READ_ONLY_NAMES = Object.keys(READ_ONLY);
/** Undefined when `words` is a read-only program with safe arguments; else why not, or null when it is no read-only program. */
export function readOnlyProblem(words) {
    const check = Object.hasOwn(READ_ONLY, words[0] ?? "") ? READ_ONLY[words[0]] : undefined;
    if (!check)
        return null;
    return check(words.slice(1));
}
