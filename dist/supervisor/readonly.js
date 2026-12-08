/**
 * Programs every supervised agent may run without asking, because with the arguments allowed
 * here they only read: they print to stdout and change no file, start no other program and use
 * no network. Agents need them to look around (the first real run spent a turn on each refusal
 * of `ls -la`, `wc -l` or `sed -n`). Each entry says which arguments would break that promise;
 * the refusal names what to use instead.
 *
 * To add a program: it must not write files, run commands or reach the network with any
 * argument, or its check must allow only options known to be safe (`parseOptions`): GNU tools
 * take any prefix of a long option, so refusing named options is walked around by abbreviating
 * them. The programs with `anyArgs` have no option that writes or runs anything, so no
 * abbreviation can reach one. find's predicates and rg's options are not abbreviated by those
 * programs, so their refusals are exact.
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
/** The arguments split by `spec`, or the first option it does not list. */
function parseOptions(args, spec) {
    const out = { values: [], positional: [] };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
            out.positional.push(...args.slice(i + 1));
            break;
        }
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            const name = eq < 0 ? a : a.slice(0, eq);
            if (spec.longValued.includes(name))
                out.values.push({ option: name, value: eq < 0 ? (args[++i] ?? "") : a.slice(eq + 1) });
            else if (spec.longOptional?.includes(name))
                continue;
            else if (eq < 0 && spec.long.includes(name))
                continue;
            else
                return { unknown: a };
        }
        else if (a.startsWith("-") && a !== "-") {
            for (let j = 1; j < a.length; j++) {
                const c = a[j];
                if (spec.valued.includes(c)) {
                    out.values.push({ option: `-${c}`, value: j + 1 < a.length ? a.slice(j + 1) : (args[++i] ?? "") });
                    break;
                }
                if (!spec.flags.includes(c))
                    return { unknown: `-${c}` };
            }
        }
        else
            out.positional.push(a);
    }
    return out;
}
/** An address: a line number, `$`, a /regex/, or `first~step`. */
const ADDR = String.raw `(?:\d+(?:~\d+)?|\$|/(?:[^/\\]|\\.)*/I?)`;
/** sed commands that only print: p, =, l, q, d, n, and s/// without the w or e flags. */
const SED_COMMAND = new RegExp(String.raw `^\s*(?:${ADDR}(?:\s*,\s*(?:${ADDR}|\+\d+))?)?\s*!?\s*(?:[p=lqdnN]|s/(?:[^/\\]|\\.)*/(?:[^/\\]|\\.)*/[gpiI0-9]*)?\s*$`);
const SED_ADVICE = "Use sed only to print, such as `sed -n '1,80p' <file>`; edit files with the Edit tool.";
// No -i/--in-place (edits), no -f/--file (a script Orchid cannot read first).
const SED_OPTIONS = {
    flags: "nErsuz",
    valued: "el",
    long: ["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--posix", "--debug", "--sandbox", "--help", "--version"],
    longValued: ["--expression", "--line-length"],
};
function sedCheck(args) {
    const parsed = parseOptions(args, SED_OPTIONS);
    if ("unknown" in parsed)
        return SED_ADVICE;
    const scripts = parsed.values.filter((v) => v.option === "-e" || v.option === "--expression").map((v) => v.value);
    // Without -e the first operand is the script; with it, every operand is a file.
    if (!scripts.length && parsed.positional.length)
        scripts.push(parsed.positional[0]);
    if (!scripts.length)
        return SED_ADVICE;
    return scripts.every((s) => s.split(/[;\n]/).every((part) => SED_COMMAND.test(part))) ? undefined : SED_ADVICE;
}
const SORT_ADVICE = "Run sort with its ordering options only (no -o, -T or --compress-program); write files with the Write tool.";
// No -o/--output (writes), -T/--temporary-directory (writes there), --compress-program (runs one).
const SORT_OPTIONS = {
    flags: "bdfghiMnRrVcCmsuz",
    valued: "ktS",
    long: [
        "--ignore-leading-blanks", "--dictionary-order", "--ignore-case", "--general-numeric-sort", "--human-numeric-sort",
        "--ignore-nonprinting", "--month-sort", "--numeric-sort", "--random-sort", "--reverse", "--version-sort", "--check",
        "--merge", "--stable", "--unique", "--zero-terminated", "--debug", "--help", "--version",
    ],
    // Not --files0-from: it reads the names of the files to sort from a file Orchid does not see (#226).
    longValued: ["--key", "--field-separator", "--buffer-size", "--parallel", "--sort", "--random-source"],
};
const sortCheck = (args) => ("unknown" in parseOptions(args, SORT_OPTIONS) ? SORT_ADVICE : undefined);
const UNIQ_OPTIONS = {
    flags: "cdDiuz",
    valued: "fsw",
    long: ["--count", "--repeated", "--ignore-case", "--unique", "--zero-terminated", "--help", "--version"],
    longValued: ["--skip-fields", "--skip-chars", "--check-chars"],
    longOptional: ["--all-repeated", "--group"],
};
/** A second file name is where uniq writes. */
const uniqCheck = (args) => {
    const parsed = parseOptions(args, UNIQ_OPTIONS);
    if ("unknown" in parsed)
        return "Run uniq with its counting and comparing options only.";
    return parsed.positional.length > 1 ? "Give uniq one input at most; it writes to a second name." : undefined;
};
const FIND_ADVICE = "Use find only to list, without -exec, -ok, -delete or -fprint; read what it finds with the Read tool, and remove files with `orchid archive <paths> --reason \"...\"`.";
/**
 * Whether `given` (`--dir`, the part before any `=`) may be GNU getopt's abbreviation of `name`:
 * getopt takes any prefix of at least `--x` that is unambiguous. Ambiguity is not judged: a prefix
 * that could mean another option too counts as a match (the program then refuses it anyway).
 */
export function gnuLong(given, name) {
    return given.length >= 3 && given.startsWith("--") && name.startsWith(given);
}
/** Whether `given` may be GNU argmatch's abbreviation of one of `values` (`rec` for `recurse`): any non-empty prefix. */
export function gnuValue(given, values) {
    return given !== "" && values.some((v) => v.startsWith(given));
}
/** Whether `args` make a program with `r` recurse. */
export function recurses(args, r) {
    if (r === "never")
        return false;
    if (r === "always")
        return true;
    const end = args.indexOf("--");
    const opts = end < 0 ? args : args.slice(0, end);
    const valued = r.valued ?? [];
    return opts.some((a, i) => {
        if (a.startsWith("--")) {
            const eq = a.indexOf("=");
            const name = eq < 0 ? a : a.slice(0, eq);
            if (r.long.some((l) => gnuLong(name, l)))
                return true;
            return valued.some((v) => gnuLong(name, v.long) && gnuValue(eq < 0 ? (opts[i + 1] ?? "") : a.slice(eq + 1), v.values));
        }
        if (!/^-[^-]/.test(a))
            return false;
        // A bundle of short options: flags until the first one that takes a value, which takes the rest (or the next word).
        for (let j = 1; j < a.length; j++) {
            const c = a[j];
            if (r.short.includes(c))
                return true;
            const v = valued.find((o) => o.short === c);
            if (v)
                return gnuValue(j + 1 < a.length ? a.slice(j + 1) : (opts[i + 1] ?? ""), v.values);
        }
        return false;
    });
}
/**
 * GNU's `--files0-from=F` reads the names of the files to read from F, a file Orchid does not see,
 * so the credential check cannot judge them: refused, in any prefix GNU accepts (`--files0`, `--f`).
 */
function refuseFiles0(program) {
    return (args) => {
        for (const a of args) {
            if (a === "--")
                break;
            const name = a.split("=")[0];
            if (a.startsWith("--") && name.length >= 3 && "--files0-from".startsWith(name))
                return `Run ${program} on the files themselves, not --files0-from: Orchid cannot see which files a list names.`;
        }
        return undefined;
    };
}
const GREP = { check: anyArgs, recurses: { short: "rR", long: ["--recursive", "--dereference-recursive"], valued: [{ short: "d", long: "--directories", values: ["recurse"] }] } };
/**
 * jq reads files its program names, not only its operands (#226): `import "x" as $m` and
 * `include "x"` load a module from the library path (-L, and ~/.jq by default), so `-L ~` with
 * `import ".docker/config" as $c` prints that file. `env` and `$ENV` print the environment, and
 * -f/--from-file takes the program from a file Orchid does not read. All refused, in every word,
 * since jq bundles short options (`-nL`) and takes the program from any operand.
 */
const JQ_ADVICE = "Run jq with its program written out, without -L/--library-path, -f/--from-file, import, include, env or $ENV.";
/** jq's options that take two words (`--arg name value`) or one (`--indent 2`). */
const JQ_TWO = ["--arg", "--argjson", "--slurpfile", "--rawfile"];
const JQ_ONE = ["--indent"];
const jqCheck = (args) => {
    let program;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
            program ??= args[i + 1];
            break;
        }
        if (/^-[^-]/.test(a)) {
            if (/[Lf]/.test(a.slice(1)))
                return JQ_ADVICE;
            continue;
        }
        if (a.startsWith("--")) {
            const name = a.split("=")[0];
            if (["--library-path", "--from-file"].some((n) => gnuLong(name, n)))
                return JQ_ADVICE;
            if (JQ_TWO.includes(name))
                i += 2;
            else if (JQ_ONE.includes(name))
                i += 1;
            continue;
        }
        // The first operand is the program; the rest are input files, judged as paths by the credential check.
        program ??= a;
    }
    return program !== undefined && /\b(import|include|env)\b|\$ENV\b/.test(program) ? JQ_ADVICE : undefined;
};
/**
 * Every read-only program. Each says whether it recurses (`recurses`), so a new one cannot be added
 * without that answer; test/authority/protected-paths.test.ts refuses each recursing one over the
 * home folder.
 */
export const READ_ONLY = {
    cat: { check: anyArgs, recurses: "never" },
    head: { check: anyArgs, recurses: "never" },
    tail: { check: anyArgs, recurses: "never" },
    wc: { check: refuseFiles0("wc"), recurses: "never" },
    ls: { check: anyArgs, recurses: { short: "R", long: ["--recursive"] } },
    grep: GREP,
    egrep: GREP,
    fgrep: GREP,
    // --pre runs a program on every file it searches, and --hostname-bin runs a program to
    // name the host for hyperlinks. rg does not accept abbreviated long options.
    rg: { check: refuseFlags(["--pre", "--hostname-bin"], "Run rg without --pre or --hostname-bin."), recurses: "always" },
    find: { check: refuseFlags(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"], FIND_ADVICE), recurses: "always" },
    // diff -r compares two folders file by file and prints what differs: their contents.
    diff: { check: anyArgs, recurses: { short: "r", long: ["--recursive"] } },
    cmp: { check: anyArgs, recurses: "never" },
    comm: { check: anyArgs, recurses: "never" },
    jq: { check: jqCheck, recurses: "never" },
    sort: { check: sortCheck, recurses: "never" },
    uniq: { check: uniqCheck, recurses: "never" },
    sed: { check: sedCheck, recurses: "never" },
    cut: { check: anyArgs, recurses: "never" },
    tr: { check: anyArgs, recurses: "never" },
    nl: { check: anyArgs, recurses: "never" },
    column: { check: anyArgs, recurses: "never" },
    stat: { check: anyArgs, recurses: "never" },
    du: { check: refuseFiles0("du"), recurses: "always" },
    df: { check: anyArgs, recurses: "never" },
    realpath: { check: anyArgs, recurses: "never" },
    readlink: { check: anyArgs, recurses: "never" },
    basename: { check: anyArgs, recurses: "never" },
    dirname: { check: anyArgs, recurses: "never" },
    pwd: { check: anyArgs, recurses: "never" },
    which: { check: anyArgs, recurses: "never" },
    echo: { check: anyArgs, recurses: "never" },
    printf: { check: refuseFlags(["-v"], "Run printf without -v."), recurses: "never" },
    true: { check: anyArgs, recurses: "never" },
};
export const READ_ONLY_NAMES = Object.keys(READ_ONLY);
/** Undefined when `words` is a read-only program with safe arguments; else why not, or null when it is no read-only program. */
export function readOnlyProblem(words) {
    const check = Object.hasOwn(READ_ONLY, words[0] ?? "") ? READ_ONLY[words[0]].check : undefined;
    if (!check)
        return null;
    return check(words.slice(1));
}
