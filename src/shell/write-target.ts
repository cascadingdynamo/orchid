import { lstatSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";
import { argsOf } from "../authority/line-disk.js";
import { onlyNoLinkOptions, programWrites } from "../authority/writes.js";
import { commandName } from "./command-name.js";
import { globEscape, globUnescape, LIT, mayExpand, mayExpandPastTilde } from "./glob.js";
import { parseShell, type List, type Word } from "./shell.js";
import { ANY_VARIABLE, assignedVariables, assignmentWord, builtinArgs, driveRelative, namesText, UNKNOWN, walkCommands, windowsPath, type Where } from "./walk.js";

/**
 * THE one reader of where a write lands (#634): a redirect's target, the target of cp or mv, a word
 * a delete or a cd names. Every check that asks "where does this write go" asks here, so they can't
 * disagree (guarded by test/shell/write-target.test.ts, which also fails if another module reads a
 * `$NAME/...` path word on its own).
 *
 * A word is read from its glob source (shell.ts Word.source), the way bash reads it: quoted text as
 * written, whatever mix of quotes made it (`'a'"$TMPDIR"'b'`), and each unquoted `$NAME` or
 * `${NAME}` expanded where this line makes its value known:
 * - `$TMPDIR`, the session's own temp folder, where nothing on the line may change what it is;
 * - a variable the line sets exactly once, by a bare `NAME=value` certain to have run before the word
 *   (walk.ts PlaceRule: the same rule as for a cd), to a path under `$TMPDIR`, to `$(mktemp)` or
 *   `$(mktemp -d)`, or to a plain literal path.
 * Any other variable, or one set later on the line, more than once, by `read`/`declare`/a loop, on
 * some paths only (`false && D=x`, an if or loop body), a bash special (`_`, `RANDOM`, `PWD`...), or on
 * a line that isn't steady (steadyLine: a trap, a function, a lasting IFS...), stays unknown: the checks
 * fail closed on it, and the refusal names the cause (notFollowed).
 *
 * A word has one READING per value it may have, and every check judges all of them (Target.paths):
 * - a value from a command substitution may be empty (`D=$(mktemp -d)` where mktemp fails), so it also
 *   reads as empty, `$D/x` as `/x`, unless the word is reached only through `&&` after the assignment
 *   (`d=$(mktemp -d) && ...`: a bare assignment's status is its substitution's). "Fresh" (a folder
 *   mktemp made) means nothing was there before for the set reading only; it never skips a check.
 * - where a `cd` that may fail leaves the shell in one of a few known folders (walk.ts PlaceRule), a
 *   relative word is read from each of them.
 */

/** What this line makes known about the variables in its words (lineTargets). */
export interface LineTargets {
  /** `$TMPDIR` is the session's own temp folder on this line: nothing on it sets TMPDIR or PATH, makes a link, or runs what Orchid can't read. */
  tmpdirKnown: boolean;
  /** The variables the line sets exactly once to a place the reader can follow, by the source of their assignment word. */
  vars: ReadonlyMap<string, string>;
  /** The worker's own temp folder (its TMPDIR) from Orchid's records, when the caller has it. */
  ownTmp?: string;
  /** Where a link, copy or move on the line may make a link at or above a path in the temp folder (real paths): a reading at or under one is unknown. */
  links?: readonly LinkMade[];
  /** Why the line isn't steady (steadyLine): then no variable it sets is followed. */
  unsteady?: Unsteady;
  /** Variables used as a whole unquoted word (steadyLine): one that may read empty is never followed. */
  bare?: ReadonlySet<string>;
  /** Every variable the line sets, by any means. */
  setHere?: ReadonlySet<string>;
  /** Why a variable the line sets isn't followed, where it isn't (for the refusal: notFollowed). */
  why?: ReadonlyMap<string, string>;
}

/**
 * Where a write lands: `paths`, absolute (`..` kept, links not followed: the caller follows them),
 * one for each reading of the word (each folder the shell may be in, each value a variable may hold).
 * `tmp`: `own` for a word under `$TMPDIR` by its name (its paths are there when ownTmp is known; a link
 * under it may still lead out), `fresh` for one under a folder `mktemp` made on this line (that
 * reading names a folder that was not there before; without ownTmp it has no path). `emptied`: the
 * paths read with a variable empty (mktemp failed). `vanishes`: one reading is the empty word, which
 * names nothing (`rm "$d"` removes nothing; `cd $d` goes home).
 */
export type Target = { paths: string[]; tmp?: "own" | "fresh"; emptied?: string[]; vanishes?: true };

/**
 * A name a link or move on the line may put a link at (`self`) or under (lineTargets), real paths.
 * `from`: what lands there is a copy or move of these, so a link lands under it only where one of them
 * holds a link on the way; absent (ln, or a source Orchid can't place): anywhere under it.
 */
type LinkMade = { path: string; self: boolean; from?: string[]; seq?: number };

const MKTEMP = /^\$\(mktemp(?: -d)?\)$/;
/** A literal value a variable may hold and still be one word wherever it is used: no space, glob, `~` or quote. */
const PLAIN_VALUE = /^[\w./@+,:%=-]+$/;
/** An unquoted `$NAME` or `${NAME}` at the start of `s`. */
const VARIABLE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
/**
 * Variables bash gives a meaning of its own, never followed whatever the line assigns: `_` is the last
 * word of the command before, the rest bash sets, ignores an assignment to or makes read-only.
 */
const SPECIAL = new Set(["_", "RANDOM", "SRANDOM", "SECONDS", "LINENO", "EPOCHSECONDS", "EPOCHREALTIME", "GROUPS", "DIRSTACK", "UID", "EUID", "PPID", "HOSTNAME", "HOSTTYPE", "MACHTYPE", "OSTYPE", "OLDPWD", "PWD", "HOME", "IFS", "PATH", "CDPATH", "SHELLOPTS", "OPTIND", "OPTARG", "REPLY", "PIPESTATUS", "HISTCMD", "FUNCNAME", "COLUMNS", "LINES", "SHLVL", "MAPFILE", "COPROC", "GLOBIGNORE", "TMPDIR"]);
const special = (name: string) => SPECIAL.has(name) || /^(BASH|COMP_|READLINE_|HIST)/.test(name);
/** Most readings one word is judged by; past it the word is unknown. */
const MAX_READINGS = 8;

/** `$TMPDIR` or `$NAME` at the start of a glob source, and the rest: plain names with no `..`, nothing bash would rewrite. */
function headVariable(source: string): { name: string; rest: string } | undefined {
  const m = VARIABLE.exec(source);
  if (!m) return undefined;
  const rest = source.slice(m[0].length);
  if (rest !== "" && !rest.startsWith("/")) return undefined;
  if (mayExpand(rest) || globUnescape(rest).split("/").includes("..")) return undefined;
  return { name: (m[1] ?? m[2])!, rest: globUnescape(rest) };
}

/** What a variable's assignment word (`R=$TMPDIR/fx`) makes it: under the temp folder, a fresh mktemp folder, or a literal path. */
function valueOf(assignment: string): { kind: "tmp"; rest: string } | { kind: "fresh" } | { kind: "literal"; text: string } | undefined {
  const m = /^[A-Za-z_]\w*=([\s\S]*)$/.exec(assignment);
  if (!m) return undefined;
  const value = m[1]!;
  if (MKTEMP.test(value)) return { kind: "fresh" };
  const head = headVariable(value);
  if (head) return head.name === "TMPDIR" && head.rest !== "" && head.rest !== "/" ? { kind: "tmp", rest: head.rest } : undefined;
  const text = globUnescape(value);
  return !mayExpand(value) && PLAIN_VALUE.test(text) && !text.startsWith("-") ? { kind: "literal", text } : undefined;
}

/** The set reading of a folder `$(mktemp -d)` made for `name`, under the worker's temp folder: a name mktemp never makes (its X's are random). */
const freshFolder = (ownTmp: string, name: string) => path.join(ownTmp, `tmp.${name}.XXXXXXXXXX`);

/** What lstat says of `p`, or undefined where nothing is there (a file on the way included). */
function lstatOf(p: string): Stats | undefined {
  try {
    return lstatSync(p, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Whether `inner` lies at or under `outer` (`self`: at counts), as paths. */
function under(inner: string, outer: string, self: boolean): boolean {
  const rel = path.relative(outer, inner);
  return rel === "" ? self : !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Why a line isn't steady (steadyLine): `cause` names the construct for the refusal; `code`: it runs code Orchid doesn't see, so no variable or `cd` is followed past it. */
export type Unsteady = { cause: string; code: boolean };

/** A rule over a builtin's arguments (their text): `true` any, `false` never. */
type Rule = boolean | ((args: readonly string[]) => boolean);

/** A name a builtin may assign on a line where `$TMPDIR` is followed: a plain name (a subscript is arithmetic, which may assign anything), never TMPDIR or PATH. Names are read after quote removal (Word.text), as bash assigns them. */
const tmpdirSafeName = (n: string | undefined) => n !== undefined && /^[A-Za-z_]\w*$/.test(n) && n !== "TMPDIR" && n !== "PATH";
/** A name a builtin may assign on a steady line: also none bash reads itself (HOME, IFS, BASH_*, PS*...). The walk counts it (assignedVariables), so it is never followed after. */
const steadyName = (n: string | undefined) => tmpdirSafeName(n) && !special(n!) && !SHELL_READS.test(n!) && !/^PS/.test(n!);
type Name = (n: string | undefined) => boolean;
/** `[[`'s operators that read their operands as arithmetic (`[[ x -eq 0 ]]` runs what x holds) or a name with a subscript (`-v e[x]`). `test` and `[` compare integers only, but take `-v` too. */
const ARITH_TEST = /^-(eq|ne|lt|le|gt|ge)$/;
const NAME_TEST = /^-[vR]$/;
/** `set` with only these letters, and `-o` with only these names (the `set -euo pipefail` header). */
const setOnly = (letters: string, names: string) => (args: readonly string[]) =>
  args.length > 0 && args.every((a, i) => new RegExp(`^[-+](?:[${letters}]+o?|o)$`).test(a) || (new RegExp(`^[-+][${letters}]*o$`).test(args[i - 1] ?? "") && new RegExp(`^(${names})$`).test(a)));
/** Whether `set`'s words turn on tracing (`-x`, `-o xtrace`), which expands PS4 before every traced command. */
const traces = (args: readonly string[]) => args.some((a, i) => /^-[a-z]*x/.test(a) || (a === "xtrace" && /^[-][a-z]*o$/.test(args[i - 1] ?? "")));
/**
 * The steady rule of an assigning builtin (#648 review 4, the controller's decision): options only from
 * `allowed` (read: -r; declare, typeset, local, export, readonly, unset: none), no `--`, and every
 * operand a plain name (steadyName) with or without a value. Read by builtinArgs (walk.ts), the one
 * option reader assignedVariables uses too. steadyLine checks first that every word is literal.
 */
const assignsSteady = (allowed: string) => (name: string) => (args: readonly string[]) => {
  const r = builtinArgs(name, args);
  if (!r || ![...r.letters].every((l) => allowed.includes(l))) return false;
  const names = name === "getopts" ? [args[r.operands + 1]] : [...r.values.filter(([l]) => l === "a" || l === "v").map(([, v]) => v), ...(name === "printf" ? [] : args.slice(r.operands).map((a) => a.split("=")[0]))];
  return names.every((n) => n === undefined || steadyName(n));
};
/** The `$TMPDIR` gate's rule of an assigning builtin: options only from `letters`, every name it assigns (operands, `-a`/`-v` values) tmpdirSafeName; print-only forms (declare -p) assign nothing. */
const assignsTmpdir = (letters: string) => (name: string) => (args: readonly string[]) => {
  const r = builtinArgs(name, args);
  if (!r) return false;
  if (r.printOnly) return true;
  if (![...r.letters].every((l) => letters.includes(l))) return false;
  const names = name === "getopts" ? [args[r.operands + 1]] : [...r.values.filter(([l]) => l === "a" || l === "v").map(([, v]) => v), ...(name === "printf" ? [] : args.slice(r.operands).map((a) => a.split("=")[0]))];
  return names.every((n) => n === undefined || tmpdirSafeName(n));
};
/** printf on a steady line: no -v (it assigns), so its first word, read literally, isn't an option. */
const printfSteady = (a: readonly string[]) => a.length === 0 || !a[0]!.startsWith("-");
/** Builtins that assign the names they are given: on a steady line every word of theirs must be literal (printf: its first). */
const ASSIGNING = new Set(["declare", "typeset", "local", "export", "readonly", "unset", "read", "getopts", "printf", "mapfile", "readarray"]);
/** Whether a trap's words set only an EXIT trap (`trap 'rm -rf "$d"' EXIT`), which runs after the shell's last command. */
function exitOnly(args: readonly string[]): boolean {
  const ops = args[0] === "--" ? args.slice(1) : args;
  return ops.length >= 2 && !ops[0]!.startsWith("-") && ops.slice(1).every((w) => /^(EXIT|SIGEXIT|0)$/i.test(w));
}

/**
 * THE classification of bash's own commands (#648 review 3), written once: every bash 5 builtin
 * (`compgen -b`) and reserved word (`compgen -k`), guarded by test/shell/write-target.test.ts, which
 * checks this list against bash's. The principle: only the shell itself can change shell variables,
 * the current folder or what a command name runs; an external program can't. So a command name
 * not here is a program, and is steady whatever it does to files; a name here is allowed only by its rule:
 * - `steady`: on a line that follows a variable it sets (steadyLine). A small set: cd (the walk follows
 *   it), echo, printf, true, false, `:`, pwd, exit (nothing after it runs), test and `[` without -v,
 *   `[[ ]]` without arithmetic or -v, set with only -e, -u, -o pipefail|errexit|nounset (-x is out:
 *   PS4 runs code before every traced command), the builtins that assign only the plain names they
 *   are given (read, export, declare, local, readonly, unset, getopts, `printf -v`: never a subscript,
 *   `-i`, `-n` or a name bash reads itself; the walk counts each, so it is never followed after), and
 *   the reserved words of if, while, until, for, case and `{ }`;
 * - `tmpdir`: on a line where `$TMPDIR` is followed (the lighter gate): every command that can't assign
 *   TMPDIR, change what a name runs or run code Orchid doesn't see: the steady set, set -x/-v, and the
 *   builtins that assign only the plain names they are given (read, export, declare...: never TMPDIR,
 *   PATH or a subscript), an EXIT trap, pushd/popd, and harmless ones (wait without -p, kill, jobs...).
 *   `time`, `command` and `builtin` are read through: the command after their options is judged.
 * `code`: it may run commands Orchid doesn't see (the refusal names it so).
 */
export const BASH_COMMANDS: ReadonlyMap<string, { steady: Rule; tmpdir: Rule | "wrapper"; code?: true; say?: string }> = new Map(
  Object.entries({
    // Builtins (`compgen -b`, bash 5.3).
    ".": { steady: false, tmpdir: false, code: true, say: "`source` (`.`)" },
    ":": { steady: true, tmpdir: true },
    "[": { steady: (a) => !a.some((x) => NAME_TEST.test(x)), tmpdir: (a) => !a.some((x) => NAME_TEST.test(x)) },
    alias: { steady: false, tmpdir: false, code: true, say: "an alias" },
    bg: { steady: false, tmpdir: false },
    bind: { steady: false, tmpdir: false },
    break: { steady: false, tmpdir: true },
    builtin: { steady: false, tmpdir: "wrapper" },
    caller: { steady: false, tmpdir: true },
    cd: { steady: true, tmpdir: true },
    command: { steady: false, tmpdir: "wrapper" },
    compgen: { steady: false, tmpdir: false },
    complete: { steady: false, tmpdir: false },
    compopt: { steady: false, tmpdir: false },
    continue: { steady: false, tmpdir: true },
    declare: { steady: assignsSteady("fFgprtxlu")("declare"), tmpdir: assignsTmpdir("fFgprtxlu")("declare") },
    dirs: { steady: false, tmpdir: true },
    disown: { steady: false, tmpdir: true },
    echo: { steady: true, tmpdir: true },
    enable: { steady: false, tmpdir: false, code: true, say: "`enable`" },
    eval: { steady: false, tmpdir: false, code: true, say: "`eval`" },
    exec: { steady: false, tmpdir: true },
    exit: { steady: true, tmpdir: true },
    export: { steady: assignsSteady("fnp")("export"), tmpdir: assignsTmpdir("fnp")("export") },
    false: { steady: true, tmpdir: true },
    fc: { steady: false, tmpdir: false },
    fg: { steady: false, tmpdir: false },
    getopts: { steady: assignsSteady("")("getopts"), tmpdir: assignsTmpdir("")("getopts") },
    hash: { steady: false, tmpdir: false, code: true, say: "`hash`" },
    help: { steady: false, tmpdir: true },
    history: { steady: false, tmpdir: false },
    jobs: { steady: false, tmpdir: true },
    kill: { steady: false, tmpdir: true },
    let: { steady: false, tmpdir: false, say: "arithmetic (`let`)" },
    local: { steady: assignsSteady("fFgprtxlu")("local"), tmpdir: assignsTmpdir("fFgprtxlu")("local") },
    logout: { steady: false, tmpdir: false },
    mapfile: { steady: false, tmpdir: false },
    popd: { steady: false, tmpdir: true },
    printf: { steady: (a) => printfSteady(a) || assignsSteady("v")("printf")(a), tmpdir: assignsTmpdir("v")("printf") },
    pushd: { steady: false, tmpdir: true },
    pwd: { steady: true, tmpdir: true },
    read: { steady: assignsSteady("adinNptuEers")("read"), tmpdir: assignsTmpdir("adinNptuEers")("read") },
    readarray: { steady: false, tmpdir: false },
    readonly: { steady: assignsSteady("fp")("readonly"), tmpdir: assignsTmpdir("fp")("readonly") },
    return: { steady: false, tmpdir: (a) => a.every((x) => /^\d+$/.test(x)) },
    set: { steady: setOnly("eu", "pipefail|errexit|nounset"), tmpdir: setOnly("euxv", "pipefail|errexit|nounset|xtrace|verbose") },
    shift: { steady: false, tmpdir: (a) => a.every((x) => /^\d+$/.test(x)) },
    shopt: { steady: false, tmpdir: false },
    source: { steady: false, tmpdir: false, code: true, say: "`source`" },
    suspend: { steady: false, tmpdir: false },
    test: { steady: (a) => !a.some((x) => NAME_TEST.test(x)), tmpdir: (a) => !a.some((x) => NAME_TEST.test(x)) },
    times: { steady: false, tmpdir: true },
    trap: { steady: false, tmpdir: exitOnly, code: true, say: "a trap (`trap`)" },
    true: { steady: true, tmpdir: true },
    type: { steady: false, tmpdir: true },
    typeset: { steady: assignsSteady("fFgprtxlu")("typeset"), tmpdir: assignsTmpdir("fFgprtxlu")("typeset") },
    ulimit: { steady: false, tmpdir: false },
    umask: { steady: false, tmpdir: true },
    unalias: { steady: false, tmpdir: false, code: true, say: "`unalias`" },
    unset: { steady: assignsSteady("fv")("unset"), tmpdir: assignsTmpdir("fvn")("unset") },
    wait: { steady: false, tmpdir: (a) => !a.some((x) => /^-[a-zA-Z]*p/.test(x)) },
    // Reserved words (`compgen -k`): a compound command's parts are judged as any command; steadyLine refuses a bare assignment inside one or a redirect on one.
    "!": { steady: true, tmpdir: true },
    "[[": { steady: (a) => !a.some((x) => ARITH_TEST.test(x) || NAME_TEST.test(x)), tmpdir: (a) => !a.some((x) => ARITH_TEST.test(x) || NAME_TEST.test(x)) },
    "]]": { steady: false, tmpdir: false },
    case: { steady: true, tmpdir: true, say: "a `case`" },
    coproc: { steady: false, tmpdir: false, code: true, say: "`coproc`" },
    do: { steady: true, tmpdir: true, say: "a loop (`do`)" },
    done: { steady: true, tmpdir: true, say: "a loop (`done`)" },
    elif: { steady: true, tmpdir: true, say: "an if (`elif`)" },
    else: { steady: true, tmpdir: true, say: "an if (`else`)" },
    esac: { steady: true, tmpdir: true, say: "a `case`" },
    fi: { steady: true, tmpdir: true, say: "an if (`fi`)" },
    for: { steady: (a) => steadyName(a[0]), tmpdir: (a) => tmpdirSafeName(a[0]), say: "a loop (`for`)" },
    function: { steady: false, tmpdir: false, code: true, say: "a function" },
    if: { steady: true, tmpdir: true, say: "an if (`if`)" },
    in: { steady: true, tmpdir: true },
    select: { steady: false, tmpdir: false, say: "a loop (`select`)" },
    then: { steady: true, tmpdir: true, say: "an if (`then`)" },
    time: { steady: false, tmpdir: "wrapper" },
    until: { steady: true, tmpdir: true, say: "a loop (`until`)" },
    while: { steady: true, tmpdir: true, say: "a loop (`while`)" },
    "{": { steady: true, tmpdir: true, say: "a `{ }` group" },
    "}": { steady: true, tmpdir: true, say: "a `{ }` group" },
  }),
);
/** Reserved words that start a pipeline (shell.ts reads `if`, `while`... as words): read past, the command after them judged. */
const LEADS = new Set(["!", "if", "then", "elif", "else", "fi", "while", "until", "do", "done", "for", "select", "time", "{", "}", "function", "coproc", "case", "esac", "in"]);
/** Reserved words that open a compound command written flat, and those that close one. */
const OPENS = new Set(["if", "while", "until", "for", "select"]);
const CLOSES = new Set(["fi", "done", "}"]);
/** POSIX special builtins: in POSIX mode an assignment before one lasts (`IFS=: export X`). */
const SPECIAL_BUILTINS = new Set([":", "break", "continue", ".", "eval", "exec", "exit", "export", "readonly", "return", "set", "shift", "times", "trap", "unset", "source"]);
/** A word that is only unquoted variables (`$d`, `${a}$b`): it may read empty and drop out of the command's words. */
const ONLY_VARIABLES = /^(?:\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*)+$/;
/** An expansion a steady line may hold: `$NAME`, `${NAME}`, a special parameter (`$?`, `$1`), or a command substitution (judged as a line of its own). */
const PLAIN_EXPANSION = /^\$(?:[A-Za-z_]\w*|[0-9@*#?$!-]|\{(?:[A-Za-z_]\w*|[0-9@*#?$!-])\})$/;
/** What may follow `${` where `$TMPDIR` is followed: a name or special parameter, a literal subscript, and an operator that evaluates no arithmetic and reads no other name (`${!x}`, `${x:1}`, `${x@P}`, `${a[x]}` are out). */
const TMPDIR_SAFE_BRACE = /^#?(?:[A-Za-z_]\w*|[0-9@*#?$!-])(?:\[(?:\d+|[@*])\])?(?:\}|:?[-+?]|##?|%%?|\/\/?|\^\^?|,,?)/;
/** Variables bash itself reads to decide what runs, where a word goes or how the shell behaves: a bare assignment to one isn't steady. */
const SHELL_READS = /^(PS[0-4]|ENV|POSIXLY_CORRECT|PROMPT_COMMAND|FUNCNEST|EXECIGNORE|GLOBIGNORE|GLOBSORT|INPUTRC|BASH_XTRACEFD)$/;

/**
 * THE steady-line grammar (#648 review 3), the one place it is written (guarded by
 * test/shell/write-target.test.ts): the reader follows a variable the line sets (and a `cd` to one)
 * only on a line made of what the grammar names. Rounds 1 and 2 excluded constructs that break
 * following (a trap, a function body, `time -p`, `${!n:=x}`, arithmetic on a variable's value...)
 * and kept missing some, so this names what is allowed, by the principle above (BASH_COMMANDS):
 * - command names: a literal word, a program or a steady builtin (BASH_COMMANDS `steady`);
 * - words: literal text, `$NAME`, `${NAME}`, special parameters, and `$(...)` whose line is itself
 *   steady and assigns nothing (no `${...}` operator, `$((...))`, `$[...]`, subscript, `{name}` word);
 * - redirects: plain ones and heredocs (their expansions are words too);
 * - a bare `NAME=word` only as a top-level command of its own with no redirect (not in a pipeline of
 *   several, a background job or `$(...)`), NAME not one bash reads itself (special, PATH, IFS, PS4...);
 *   counted only where certain to have run (walk.ts PlaceRule);
 * - an assignment before a command lasts for that command only (not before a POSIX special builtin,
 *   where POSIX mode keeps it);
 * - joined by `&&`, `||`, `;`, newlines and `|`; `!` before a pipeline; compound commands (if, while,
 *   until, for, case, `{ }`, `( )`) with no bare assignment inside and no redirect on them, so what
 *   they run is judged as any command and changes no variable; not `(( ))`, `select`, `time`.
 * Anything else makes the line unsteady, and every variable it sets unknown, as before #634.
 * `unseen` is the lighter `$TMPDIR` gate: something on the line (anywhere: a loop body, `$(...)` too)
 * isn't in BASH_COMMANDS `tmpdir`, or a word may assign TMPDIR or evaluate arithmetic on a variable.
 * `bare`: the variables used as a whole unquoted word (`cp a b $d`), outside a cd: one that may read
 * empty drops out and shifts the words after it, so it is never followed there.
 */
export function steadyLine(command: string): Steadiness {
  const bare = new Set<string>();
  const unquoted = new Set<string>();
  let unsteady: Unsteady | undefined;
  let lastingIfs = false;
  let unseen = false;
  const flag = (cause: string, code = false) => {
    if (!unsteady || (code && !unsteady.code)) unsteady = { cause, code };
  };
  const shut = () => void (unseen = true);
  if (namesText(command).includes("CDPATH")) flag("CDPATH named on it");
  // `set -x` on the line, and a printf whose first word bash works out when it runs (it may be `-vPS4`): PS4 then may run code (end of this function).
  let tracing = false;
  let printfUnknown = false;
  // How many cds the grammar has met: a redirect that fails skips a compound's body, which matters only where the body moves the shell.
  let cds = 0;
  const parsed = parseShell(command);
  if (!parsed.ok) return { unsteady: { cause: "shell Orchid can't read", code: true }, bare, unquoted, lastingIfs: true, unseen: true };
  // Every expansion on the line, heredoc bodies and substitutions' insides included.
  for (const e of parsed.script.expansions) {
    if ((e.startsWith("$(") && !e.startsWith("$((")) || e === "a backtick") continue;
    if (e.startsWith("$'") || e === '$"..."') continue;
    if (!PLAIN_EXPANSION.test(e)) flag(e.startsWith("$((") || e.startsWith("$[") ? "arithmetic (`$((...))`)" : `\`${e.slice(0, 24)}\``);
    for (const m of e.matchAll(/\$(\(\(|\[|\{)/g)) {
      const rest = e.slice(m.index + m[0].length);
      const assigns = /^([A-Za-z_]\w*)(?:\[(?:\d+|[@*])\])?:?=/.exec(rest);
      if (m[1] === "{" ? !(TMPDIR_SAFE_BRACE.test(rest) || (assigns && tmpdirSafeName(assigns[1]))) : /[A-Za-z_]/.test(rest)) shut();
    }
  }
  const words = (ws: Word[]) => {
    for (const w of ws) {
      if (w.expands && !w.single) for (const m of w.source.matchAll(/\$\{?([A-Za-z_]\w*)/g)) unquoted.add(m[1]!);
      // `{name}>x` assigns name a descriptor number, on any command.
      const fd = /^\{([A-Za-z_]\w*)\}$/.exec(w.source);
      if (fd) flag(`a \`{${fd[1]}}\` redirect`), tmpdirSafeName(fd[1]) || shut();
      if (w.opaque) flag("backticks Orchid can't read", true), shut();
      for (const sub of w.substitutions) list(sub, true);
    }
  };
  // One command by its rule (BASH_COMMANDS). `words` are the words after the name.
  const judge = (name: string, words: readonly Word[]): void => {
    const c = BASH_COMMANDS.get(name);
    if (c === undefined) return;
    const args = words.map((w) => w.text);
    const say = name === "set" ? `\`set ${args.join(" ").slice(0, 24)}\`` : (c.say ?? `\`${name}\``);
    if (c.tmpdir === "wrapper") {
      // `time -p`, `command -p --`, `builtin --` are read through (#648 review 4): the command after their options is judged by the same rule; `command -v x` runs nothing.
      const i = wrappedAt(name, words);
      if (name === "command" && args.slice(0, i).some((a) => /[vV]/.test(a))) return;
      if (i < args.length) {
        if (words[i]!.expands || mayExpandWord(args[i]!)) return void (flag("a command name bash works out when it runs", true), shut());
        judge(args[i]!, words.slice(i + 1));
      }
      return;
    }
    // A rule reads words as written: one bash works out when it runs (`printf "$(echo -v)"`, `wait -?`) may be any option or name.
    // An assigning builtin is steady only with every word literal (printf: its first, the only one that may be an option).
    const read = name === "printf" ? words.slice(0, 1) : words;
    const nameish = (w: Word) => (w.expands || w.braces || mayExpand(w.source)) && (!w.source.includes("=") || /[$`*?[{]/.test(w.source.slice(0, w.source.indexOf("="))) || w.source.startsWith("-"));
    const steadyOk = c.steady === true || (typeof c.steady === "function" && c.steady(args) && !(ASSIGNING.has(name) && (name === "printf" ? read.some((w) => w.expands || mayExpand(w.source)) : words.some(nameish))));
    if (!steadyOk) flag(ASSIGNING.has(name) && typeof c.steady === "function" && c.steady(args) ? `\`${name}\` with a word bash works out when it runs` : say, c.code);
    if (name === "printf" && read.some((w) => w.expands)) printfUnknown = true;
    if (name === "set" && traces(args)) tracing = true;
    // A glob (`[ -f *.ts ]`) is a word bash works out when it runs: for test and `[` it matters only where it may become -v or -R, which a glob with any other literal letter can't (#648 review 4).
    if (name === "cd") cds++;
    const globbed = name === "[[" || name === "for" || name === "select" ? [] : read.filter((w) => mayExpand(w.source) && !w.expands);
    const globHarm = name === "[" || name === "test" ? globbed.some((w) => !/[^-vR]/.test(w.source.replace(/\[[^\]]*\]|[*?]/g, ""))) : globbed.length > 0;
    if (globHarm && typeof c.tmpdir === "function") flag(`\`${name}\` with a word bash works out when it runs`), shut();
    else if (c.tmpdir !== true && !(typeof c.tmpdir === "function" && c.tmpdir(args))) shut();
  };
  const list = (l: List, nested: boolean): void => {
    let depth = 0;
    const opened: number[] = [];
    for (const pl of l.pipelines) {
      const shared = nested || pl.items.length > 1 || pl.background;
      for (const item of pl.items) {
        words(item.redirects.map((r) => r.target));
        if (item.kind !== "command") {
          if (item.kind === "subshell" && item.arith !== undefined) {
            flag("arithmetic (`(( ))`)");
            if (/[A-Za-z_]/.test(item.arith)) shut();
          }
          const before = cds;
          if (item.kind === "case") {
            words([item.subject, ...item.patterns]);
            for (const arm of item.arms) list(arm, true);
          } else list(item.body, true);
          // A redirect that fails skips the whole body (`{ D=x; } < /nonexistent`): a bare assignment inside is refused anyway (below), so
          // what matters is a cd in it (#648 review 4). A `( )` body runs in a child shell and changes nothing here either way.
          if (item.redirects.length && item.kind !== "subshell" && cds > before) flag(`a redirect on a \`${item.kind === "case" ? "case" : "{ }"}\` group with a \`cd\` in it`);
          continue;
        }
        words(item.words);
        let ws = item.words;
        if (CLOSES.has(ws[0]?.text ?? "")) {
          depth = Math.max(0, depth - 1);
          const before = opened.pop();
          if (item.redirects.length && (before === undefined || cds > before)) flag(`a redirect on a \`${ws[0]!.text}\` that ends a loop or if with a \`cd\` in it`);
        }
        let inside = shared || depth > 0;
        let loop: Word | undefined;
        while (ws.length && LEADS.has(ws[0]!.text)) {
          const kw = ws[0]!.text;
          if (OPENS.has(kw)) depth++, opened.push(cds);
          if (kw !== "!") inside = true;
          ws = ws.slice(1);
          if (kw === "for" || kw === "select") {
            loop = ws[0];
            judge(kw, ws);
            ws = [];
          } else if (kw === "time") {
            // `time -p --`: the pipeline after it is judged as any other (#648 review 4).
            while (/^-p$/.test(ws[0]?.text ?? "")) ws = ws.slice(1);
            if (ws[0]?.text === "--") ws = ws.slice(1);
          } else judge(kw, []);
        }
        const assigns = ws.findIndex((w) => assignmentWord(w.text) === undefined);
        const prefix = assigns < 0 ? ws : ws.slice(0, assigns);
        const rest = assigns < 0 ? [] : ws.slice(assigns);
        for (const w of prefix) {
          const name = /^([A-Za-z_]\w*)\+?=/.exec(w.text)?.[1];
          // A subscript (`e[x]=1`, `BASH_CMDS[k]=...`) is arithmetic, or changes what a name runs.
          if (name === undefined) flag(`\`${w.text.slice(0, 24)}\``), shut();
          else if (!rest.length && (special(name) || SHELL_READS.test(name))) flag(`an assignment to ${name}`), name === "POSIXLY_CORRECT" && shut();
        }
        if (!rest.length) {
          if (!prefix.length) continue;
          if (inside) flag("an assignment inside a loop, if, group, pipeline or background job");
          if (item.redirects.length) flag("an assignment with a redirect");
          if (prefix.some((w) => assignmentWord(w.text)!.includes("IFS"))) (lastingIfs = true), flag("IFS set for the rest of the line");
          continue;
        }
        // A command name or an option bash works out when it runs (`tr?p`, `wait -?`) may be any command.
        if (rest[0]!.expands || mayExpand(rest[0]!.source)) flag("a command name bash works out when it runs", true), shut();
        else {
          const name = rest[0]!.text;
          judge(name, rest.slice(1));
          // Through a wrapper too (`IFS=/ time -p export Z`): the command it runs is the one the assignment may outlast.
          let runs = name;
          for (let ws2 = rest.slice(1), n = name; BASH_COMMANDS.get(n)?.tmpdir === "wrapper" && ws2.length; ) {
            const i = wrappedAt(n, ws2);
            n = ws2[i]?.text ?? "";
            ws2 = ws2.slice(i + 1);
            runs = n;
          }
          if (prefix.length && (SPECIAL_BUILTINS.has(name) || SPECIAL_BUILTINS.has(runs))) flag(`an assignment before \`${runs}\``);
        }
        if (assignedVariables([...(loop ? [loop] : []), ...rest].map((w) => w.text)).includes("IFS")) (lastingIfs = true), flag("IFS set for the rest of the line");
        if (rest[0]!.text !== "cd" && rest[0]!.text !== "pushd") for (const w of rest.slice(1)) if (!w.single && ONLY_VARIABLES.test(w.source)) for (const m of w.source.matchAll(/[A-Za-z_]\w*/g)) bare.add(m[0]);
      }
    }
  };
  list(parsed.script.list, false);
  // `set -x` expands PS4 before every traced command, and PS4 may run code: the gate stays open only where PS4 is surely not assigned
  // on the line. The walk refuses PS4 named anywhere after quote removal (walk.ts remaps), every assigning builtin's names are read
  // literally above, and the one left is a printf whose first word may be `-vPS4` (#648 review 4).
  if (tracing && printfUnknown) shut();
  return { ...(unsteady ? { unsteady } : {}), bare, unquoted, lastingIfs, unseen };
}

/** Where the command `time`, `command` or `builtin` runs starts in its words (after `time -p`, `command -p -v -V`, `builtin`, and one `--`). */
function wrappedAt(name: string, words: readonly Word[]): number {
  const opts = name === "time" ? /^-p$/ : name === "command" ? /^-[pvV]+$/ : /^$/;
  let i = 0;
  while (i < words.length && !words[i]!.expands && (opts.test(words[i]!.text) || words[i]!.text === "--")) if (words[i++]!.text === "--") break;
  return i;
}

/** A word's text that bash may still rewrite (a glob, braces): the command it names is unknown. */
const mayExpandWord = (text: string) => /[$`*?[{]/.test(text);

/** What steadyLine says of a line. `unquoted`: variables used in a word not wholly double-quoted (IFS splits those); `lastingIfs`: IFS is set for the rest of it; `unseen`: the `$TMPDIR` gate is shut (something on it may change TMPDIR or what a name runs). */
export type Steadiness = { unsteady?: Unsteady; bare: Set<string>; unquoted: Set<string>; lastingIfs: boolean; unseen: boolean };

/**
 * The line read once for the variables its words may use (#617, #634), from the parsed line, never its
 * raw text: whether `$TMPDIR` is the session's own folder here, and which variables are set exactly
 * once to a place the reader follows.
 */
export function lineTargets(command: string, start: string, ownTmp?: string): LineTargets {
  const counts = new Map<string, number>();
  const assignments = new Map<string, string>();
  const shape = steadyLine(command);
  let makesLinks = false;
  const links: LinkMade[] = [];
  const own = ownTmp === undefined ? undefined : (tryReal(ownTmp) ?? ownTmp);
  let redefinesMktemp = (command.match(/mktemp/g) ?? []).length !== (command.match(/\$\(mktemp(?: -d)?\)/g) ?? []).length;
  const relied = new Set<string>();
  const note = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
  const why = new Map<string, string>();
  // While reading, every variable is taken at the value the line gave it before; the end checks that held.
  // On an unsteady line no line-set variable is followed, so none is assumed.
  const assumed: LineTargets = { tmpdirKnown: true, vars: shape.unsteady ? new Map() : assignments, ...(ownTmp ? { ownTmp } : {}) };
  // A wrapper's or shell's words the walk can't follow run in a child process, which sets nothing here; a line it can't read may.
  const unsure = walkCommands<boolean>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      if (name === "function" || /\(\)$/.test(words[0] ?? "")) redefinesMktemp = true;
      // A link made on the line (`ln -s "$PWD" "$TMPDIR/w"`) isn't there to resolve before it runs. The
      // table's answer (writes.ts): ln makes one, a move may move one, a copy with only no-link options none.
      // A word whose variables the line made known is read as bash will see it: a path is never an option.
      const args = argsOf(words, dynamic, sources).map((a, k) => {
        if (!dynamic[k + 1]) return a;
        const known = knownWord(sources[k + 1] ?? a.source, at, assumed, relied);
        if (known !== undefined) return known;
        const head = headVariable(sources[k + 1] ?? "");
        // Only a variable the reader may follow (valueOf): one holding anything else (`v=$(node -v)`) is left as it is, and never costs the line its `$TMPDIR` (#648 review 4).
        const followable = head !== undefined && assumed.vars.has(head.name) && assumed.vars.get(head.name) === at.assigned?.[head.name] && valueOf(assumed.vars.get(head.name)!) !== undefined;
        return head && (head.name === "TMPDIR" || followable) && (relied.add(head.name), true) ? { text: "/t", source: "/t" } : a;
      });
      const w = programWrites(name, args);
      if (typeof w === "string") makesLinks = true;
      else for (const x of w) if (x.link !== undefined && (x.link.how === "link" || x.link.ifMoved !== undefined || !onlyNoLinkOptions(name, args))) linkAt(x, x.link.how === "link" ? [] : x.lands ? [x.lands.source] : (x.link.ifMoved ?? w.flatMap((y) => (y.lands ? [y.lands.source] : []))), at);
      for (const n of assignedVariables(words, dynamic)) {
        note(n);
        if (!why.has(n)) why.set(n, name === "for" || name === "select" ? `a loop (\`${name}\`) sets it` : `\`${name}\` sets it`);
      }
      // A prefix (`TMPDIR=x cmd`) or a bare TMPDIR before it. A PATH prefix (`PATH=./node_modules/.bin:$PATH npx vitest`) lasts for its
      // one command, which runs as a program and can't change this shell's TMPDIR (#648 review 4); a bare or exported PATH is counted
      // as set (the assign visitor, assignedVariables) and still makes `$TMPDIR` and a `$(mktemp)` folder unknown.
      if ("TMPDIR" in at.env) note("TMPDIR");
      return undefined;
    },
    (why) => why !== "unknown",
    0,
    undefined,
    (names, at) => {
      for (const n of names) {
        note(n);
        const a = at.assigned?.[n];
        if (a !== undefined && !special(n)) assignments.set(n, a);
      }
      return undefined;
    },
    // Walked with the same assumption, so a cd to a variable lands where the checks' walks put it.
    { targets: assumed },
  );
  const sets = (n: string) => counts.has(n) || counts.has(ANY_VARIABLE);
  // The allowlist (steadyLine) decides whether line-set variables are followed at all. $TMPDIR, which the
  // line doesn't set, needs less: every command on it one that cannot assign TMPDIR or change what a name runs (steadyLine `unseen`, the gate), and no lasting IFS to split it where it is unquoted (`IFS=/; rm $TMPDIR/x`).
  const steady = !unsure && !shape.unsteady && !counts.has(ANY_VARIABLE);
  const tmpdirKnown = !unsure && !shape.unseen && !(shape.lastingIfs && shape.unquoted.has("TMPDIR")) && !counts.has(ANY_VARIABLE) && !makesLinks && !sets("TMPDIR") && !sets("PATH");
  const vars = new Map<string, string>();
  for (const [name, assignment] of assignments) {
    const v = valueOf(assignment);
    if (!v || counts.get(name) !== 1 || !steady || special(name)) continue;
    if (v.kind === "literal" || (tmpdirKnown && (v.kind === "tmp" || !redefinesMktemp))) vars.set(name, assignment);
  }
  // Read as a path above, so no option: only right if it is one of the variables the line made known.
  const held = [...relied].every((n) => n === "TMPDIR" || vars.has(n));
  for (const [name, assignment] of assignments)
    if (!vars.has(name)) why.set(name, shape.unsteady ? `the line has ${shape.unsteady.cause}` : (counts.get(name) ?? 0) > 1 ? "the line sets it more than once" : valueOf(assignment)?.kind !== "literal" && valueOf(assignment) && !tmpdirKnown ? "Orchid can't tell what `$TMPDIR` is on this line" : valueOf(assignment) ? "the line may not have set it by then" : "Orchid follows only a variable set to a path under `$TMPDIR`, to plain `$(mktemp)` / `$(mktemp -d)` with no options, or to a plain path");
  return {
    tmpdirKnown: tmpdirKnown && held,
    vars: held ? vars : new Map([...vars].filter(([n]) => valueOf(vars.get(n)!)?.kind === "literal")),
    ...(ownTmp ? { ownTmp } : {}),
    ...(links.length ? { links } : {}),
    ...(shape.unsteady ? { unsteady: shape.unsteady } : {}),
    ...(shape.bare.size ? { bare: shape.bare } : {}),
    setHere: new Set(counts.keys()),
    why,
  };

  /**
   * A name a link may be made at (ln), or a copy or move may put one (writes.ts LinkMade): `$TMPDIR`
   * stays the session's own folder unless it lands at or above a path in it, which is then unknown
   * (`ln -s "$PWD" "$TMPDIR/w"`; `cp -r src "$TMPDIR/s"` may copy links under s). The name itself is
   * one only where what lands there may be a link: ln's, or a source that is a link now, isn't there
   * yet, or can't be placed. Without the worker's folder, or where the name can't be placed, any link
   * on the line makes `$TMPDIR` unknown, as before.
   */
  function linkAt(x: { text: string; source: string }, sources: readonly { text: string; source: string }[], at: Where): void {
    const t = own === undefined ? undefined : writeTarget(x, at, assumed);
    if (!t?.paths.length || (t.tmp === "fresh" && !t.paths.length)) return void (makesLinks = true);
    const placed = sources.map((s) => writeTarget(s, at, assumed));
    const from = sources.length && placed.every((f) => f?.paths.length) ? placed.flatMap((f) => f!.paths) : undefined;
    const self = !from || from.some((p) => {
      const st = lstatOf(p);
      return st === undefined || st.isSymbolicLink();
    });
    for (const p of t.paths) {
      const real = tryReal(p);
      if (real === undefined) return void (makesLinks = true);
      if (under(real, own!, true) || under(own!, real, true)) links.push({ path: real, self, ...(from ? { from } : {}), ...(at.seq !== undefined ? { seq: at.seq } : {}) });
    }
  }
}

/** One value a variable may hold: `empty` where a substitution may have given nothing, `fresh` for a mktemp folder with no path to name it by (no ownTmp). */
type Value = { text: string; empty?: true; fresh?: true };
/** One reading of a word: its glob source with the variables put in, and whether one of them read empty or as a nameless fresh folder. */
type Reading = { text: string; empty?: true; fresh?: true };

/** Every value `$name` may have at `at`, as literal text, where the line makes it known; undefined otherwise. */
function variableValues(name: string, at: Pick<Where, "assigned" | "filled">, line: LineTargets, relied?: Set<string>): Value[] | undefined {
  if (name === "TMPDIR") return line.tmpdirKnown && line.ownTmp ? (relied?.add(name), [{ text: line.ownTmp }]) : undefined;
  const assignment = line.vars.get(name);
  // Set before this word, by that very assignment, certain to have run (walk.ts PlaceRule): one set later, or only on some paths, is unknown.
  if (assignment === undefined || at.assigned?.[name] !== assignment) return undefined;
  const v = valueOf(assignment);
  if (!v) return undefined;
  relied?.add(name);
  if (v.kind === "literal") return [{ text: v.text }];
  if (v.kind === "tmp") return line.tmpdirKnown && line.ownTmp ? [{ text: path.join(line.ownTmp, v.rest) }] : undefined;
  // A mktemp folder; and, unless only `&&` after the assignment reaches here, the empty value of a mktemp that failed.
  const set: Value = line.ownTmp ? { text: freshFolder(line.ownTmp, name) } : { text: "", fresh: true };
  if (at.filled?.includes(name)) return [set];
  // Empty and unquoted as a whole word, it drops out and shifts the words after it (`cp x a.ts $d` is `cp x a.ts`).
  return line.bare?.has(name) ? undefined : [set, { text: "", empty: true }];
}

/** Every reading of a glob source, each unquoted variable the line makes known put in (marked literal); undefined where one isn't known or there are too many. */
function knownSource(source: string, at: Pick<Where, "assigned" | "filled">, line: LineTargets, relied?: Set<string>): Reading[] | undefined {
  let out: Reading[] = [{ text: "" }];
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === LIT) {
      const lit = c + (source[++i] ?? "");
      for (const r of out) r.text += lit;
      continue;
    }
    if (c === "`") return undefined;
    if (c !== "$") {
      for (const r of out) r.text += c;
      continue;
    }
    const m = VARIABLE.exec(source.slice(i));
    const values = m ? variableValues((m[1] ?? m[2])!, at, line, relied) : undefined;
    if (values === undefined) return undefined;
    out = out.flatMap((r) => values.map((v) => ({ text: r.text + globEscape(v.text), ...(r.empty || v.empty ? { empty: true as const } : {}), ...(r.fresh || v.fresh ? { fresh: true as const } : {}) })));
    if (out.length > MAX_READINGS) return undefined;
    i += m![0].length - 1;
  }
  return out;
}

/**
 * A word holding variables the line makes known, as the program will get it (its first set reading): a
 * path, never an option. For a check that asks a program's own table what a word is (writes.ts
 * programWrites), so `f=ROOT/a.ts; sed -i s/a/b/ "$f"` is read as `sed -i s/a/b/ ROOT/a.ts`, the same
 * answer as the path written out. Undefined where a variable isn't known.
 */
export function knownWord(source: string, at: Pick<Where, "assigned" | "filled">, line: LineTargets, relied?: Set<string>): { text: string; source: string } | undefined {
  const known = knownSource(source, at, line, relied)?.find((r) => !r.fresh && r.text !== "")?.text;
  return known === undefined ? undefined : { text: globUnescape(known), source: known };
}

/** A literal word (no `$` left in it, `~` already read) placed from `dir`: absolute, `..` kept, or undefined where Orchid can't tell. */
function placeText(text: string, dir: string): string | undefined {
  if (/[*?[\]{}$`]/.test(text) || driveRelative(text)) return undefined;
  const t = windowsPath(text);
  if (path.isAbsolute(t)) return t;
  return dir === UNKNOWN ? undefined : dir + path.sep + t;
}

/**
 * Where the word written as `source` (its glob source; plain text for a word Orchid made) lands, read
 * from `at`: undefined where Orchid can't tell before it runs.
 */
export function writeTarget(word: { text: string; source?: string }, at: Pick<Where, "dir" | "assigned" | "maybe" | "filled" | "seq">, line?: LineTargets): Target | undefined {
  // A word Orchid made is read as written, its globs and variables live (walk.ts sourceOf).
  const source = word.source ?? word.text;
  const head = headVariable(source);
  const tmp = line && head ? inTmpByName(head.name, at, line) : undefined;
  const readings = line ? knownSource(source, at, line) : [{ text: source }];
  if (readings === undefined) return tmp ? { paths: [], tmp } : undefined;
  const paths: string[] = [];
  const emptied: string[] = [];
  let vanishes = false;
  for (const r of readings) {
    // A folder mktemp made, with no path to name it by: nothing was there before, so nothing to judge in it.
    if (r.fresh) continue;
    const known = r.text;
    // An unquoted leading `~` is the home folder; `~name`, `~+` and `~-` are folders Orchid doesn't read here.
    if (mayExpandPastTilde(known) || /^~[^/]/.test(known)) return tmp ? { paths: [], tmp } : undefined;
    const text = known.startsWith("~") ? homedir() + globUnescape(known.slice(1)) : globUnescape(known);
    // The empty word names no file (`rm "$d"` with d empty removes nothing).
    if (text === "") {
      vanishes = true;
      continue;
    }
    // A `..` after a variable (`"$TMPDIR/../a.ts"`) leaves the place the variable names: not followed (#617 review).
    if (known !== source && text.split(/[\\/]/).includes("..")) return undefined;
    const dirs = !path.isAbsolute(windowsPath(text)) && at.dir === UNKNOWN && at.maybe ? at.maybe : [at.dir];
    for (const d of dirs) {
      const p = placeText(text, d);
      if (p === undefined) return undefined;
      if (!paths.includes(p)) paths.push(p);
      if (r.empty) emptied.push(p);
    }
  }
  // A link the line may make at or above it (lineTargets): where it leads isn't there to follow yet.
  // Every OTHER command of the line, before or after (a pipeline's parts and a loop's body run in any order, as line-disk.ts reads them): the command that makes it writes the name itself.
  if (line?.links && paths.some((p) => line.links!.some((l) => (l.seq === undefined || l.seq !== at.seq) && throughLink(tryReal(p) ?? p, l)))) return undefined;
  const fresh = tmp ?? (readings.some((r) => r.fresh) ? "fresh" : undefined);
  return { paths, ...(fresh ? { tmp: fresh } : {}), ...(emptied.length ? { emptied } : {}), ...(vanishes ? { vanishes: true as const } : {}) };
}

/** Whether a reading of the word is a relative name, which CDPATH may send elsewhere for a cd (`./` and `../` it leaves alone). */
export function readsRelative(word: { text: string; source?: string }, at: Pick<Where, "assigned" | "filled">, line: LineTargets): boolean {
  return (knownSource(word.source ?? word.text, at, line) ?? []).some((r) => {
    const t = globUnescape(r.text);
    return t !== "" && !path.isAbsolute(windowsPath(t)) && !/^\.\.?([\\/]|$)/.test(t);
  });
}

/** Whether `$name` at the head of a word puts it in the session's own temp folder: under $TMPDIR, or under a folder mktemp made. */
function inTmpByName(name: string, at: Pick<Where, "assigned" | "filled">, line: LineTargets): "own" | "fresh" | undefined {
  if (!line.tmpdirKnown) return undefined;
  if (name === "TMPDIR") return "own";
  const assignment = line.vars.get(name);
  if (assignment === undefined || at.assigned?.[name] !== assignment) return undefined;
  const v = valueOf(assignment);
  // A mktemp folder that may be empty, used as a whole unquoted word, may name nothing at all (variableValues).
  return v?.kind === "tmp" ? "own" : v?.kind === "fresh" && !(line.bare?.has(name) && !at.filled?.includes(name)) ? "fresh" : undefined;
}

/** Whether `p` may lead through link `l` the line makes: at it (`self`), or under it where what lands there may hold a link on the way. */
function throughLink(p: string, l: LinkMade): boolean {
  if (!under(p, l.path, true)) return false;
  const rel = path.relative(l.path, p);
  if (rel === "") return l.self;
  if (!l.from) return true;
  // A copy or move lands the source's own tree: a link only where the source holds one (nothing lands where it holds nothing).
  return l.from.some((src) => {
    let q = src;
    for (const part of rel.split(path.sep)) {
      q = path.join(q, part);
      const st = lstatOf(q);
      if (st === undefined) return false;
      if (st.isSymbolicLink()) return true;
    }
    return false;
  });
}

/**
 * Whether a word read without its place (a script a shell runs, `bash "$TMPDIR/run.sh"`) names the
 * session's own temp folder or a path under it by its variable: `$TMPDIR/...` or a variable the
 * line set once to one. For a write, use writeTarget, which also knows where the line stands.
 */
export function inSessionTmp(word: string, line: LineTargets): boolean {
  const head = headVariable(globEscape(word).replace(new RegExp(`${LIT}\\$`, "g"), "$"));
  if (!head || !line.tmpdirKnown) return false;
  if (head.name === "TMPDIR") return head.rest !== "" && head.rest !== "/";
  const v = line.vars.has(head.name) ? valueOf(line.vars.get(head.name)!) : undefined;
  return v?.kind === "tmp" || v?.kind === "fresh";
}

/**
 * Whether a target's every path is in the worker's own temp folder, links followed as the OS walks
 * them (`$TMPDIR/w` may be a link into the worktree, #617 review); the folder itself only with `self`.
 */
export function inOwnTmp(target: Target, ownTmp: string | undefined, self = false): boolean {
  // Only a nameless fresh folder (no ownTmp) has no path: every other reading, an empty one too, is judged where it lands.
  if (!target.paths.length) return target.tmp === "fresh";
  const own = ownTmp === undefined ? undefined : tryReal(ownTmp);
  if (own === undefined) return false;
  return target.paths.every((p) => {
    const to = tryReal(p);
    if (to === undefined) return false;
    const rel = path.relative(own, to);
    return (rel === "" ? self : !rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

/**
 * The write places a refusal may advise, each as its words and as the line it means (#634): a refusal
 * never rejects its own advice (guarded by test/authority/refusal-advice.test.ts, which writes each
 * line the way the advice says and runs it through every checker). `write` makes the advised line
 * from the command that writes (`how`, given the target word) and the file's name.
 */
/** One write place a refusal may advise: its words, and the advised line for a writer (`how`), a file name and the refused line. */
export type Advice = { readonly say: string; readonly write: (how: (target: string) => string, name: string, line?: string) => string };

export const ADVICE: { readonly [K in "tmpName" | "tmpUnder" | "mktemp" | "worktreeName" | "joinCd" | "script"]: Advice } = {
  /** `"$TMPDIR/<name>"`: the session's own temp folder. */
  tmpName: { say: '`"$TMPDIR/<name>"`', write: (how: (target: string) => string, name: string) => how(`"$TMPDIR/${name}"`) },
  /** A folder under it, any depth. */
  tmpUnder: { say: 'under `"$TMPDIR/"`', write: (how: (target: string) => string, name: string) => how(`"$TMPDIR/fx/sub/${name}"`) },
  /** A fresh folder mktemp makes on the same line. */
  mktemp: { say: "a folder `d=$(mktemp -d)` made on this line", write: (how: (target: string) => string, name: string) => `d=$(mktemp -d); ${how(`"$d/${name}"`)}` },
  /** A name relative to the worktree, with no cd before it. */
  worktreeName: { say: "from your worktree (`<folder>/<name>`)", write: (how: (target: string) => string, name: string) => how(`"sub/${name}"`) },
  /** The write joined to its cd with &&. */
  joinCd: { say: "join it to its `cd` with &&", write: (how: (target: string) => string, name: string) => `cd sub && ${how(`"${name}"`)}` },
  /** The refused line itself, run as a script file in the temp folder (#617: Orchid runs that as `bash ./run.sh`, under the OS sandbox). */
  script: { say: 'a script: put the line in `"$TMPDIR/run.sh"` and run `bash "$TMPDIR/run.sh"`', write: (_how: (target: string) => string, _name: string, line = "") => `cat > "$TMPDIR/run.sh" <<'SCRIPT'\n${line}\nSCRIPT\nbash "$TMPDIR/run.sh"` },
};

/**
 * The real cause of a refusal over `text` (a command or a word), where it is a construct Orchid
 * doesn't follow (#648 review 2), with advice that works there: the refusal says it instead of its
 * usual advice, which the line may already follow (`d=$(mktemp -d); trap ... EXIT; cp a "$d/"`).
 * Undefined where the cause is elsewhere (a variable the line doesn't set, a glob).
 */
export function notFollowed(text: string, line: LineTargets | undefined): { say: string } | undefined {
  if (!line) return undefined;
  const names = [...text.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1]!);
  const unfollowed = names.find((n) => line.setHere?.has(n) && !line.vars.has(n));
  const u = line.unsteady;
  // Code Orchid doesn't see may run before any later command, a cd included: the cause wherever the word holds nothing else unknown.
  if (u?.code && unfollowed !== undefined)
    return { say: `Orchid doesn't follow \`$${unfollowed}\` on a line with ${u.cause}, which may run commands it doesn't see. Run the line without it, or as ${ADVICE.script.say}.` };
  // No variable it doesn't follow: the construct makes the folder unknown (walk.ts redefines), so the files the line writes can't be placed.
  if (u?.code && names.every((n) => n === "TMPDIR") && !/[*?[]/.test(text))
    return { say: `Orchid can't place the files this line writes on a line with ${u.cause}, which may run commands it doesn't see. Run the line without it, or as ${ADVICE.script.say}.` };
  if (unfollowed === undefined) return undefined;
  return { say: `Orchid doesn't follow \`$${unfollowed}\`: ${line.why?.get(unfollowed) ?? "the line may not have set it by then"}. Write the path out${line.tmpdirKnown ? `, as ${ADVICE.tmpName.say},` : ""} or run the line as ${ADVICE.script.say}.` };
}

export type AdviceKey = keyof typeof ADVICE;
