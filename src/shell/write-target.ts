import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { tryReal, within } from "../authority/real-path.js";
import { argsOf } from "../authority/line-disk.js";
import { onlyNoLinkOptions, PERL_UNSURE, programWrites } from "../authority/writes.js";
import { commandName } from "./command-name.js";
import { globEscape, globUnescape, LIT, mayExpand, mayExpandPastTilde, textSource } from "./glob.js";
import { afterAssignment, type List } from "./shell.js";
import { ANY_VARIABLE, assignedVariables, builtinArgs, driveRelative, namesText, UNKNOWN, walkCommands, windowsPath, type Arg } from "./walk.js";

/**
 * THE one reader of where a write lands (#634): a redirect's target, the target of cp or mv, a word a
 * delete, tee, `sed -i` or a cd names. Every check that asks "where does this write go" asks here, and
 * no other module reads a `$NAME/...` word, `$TMPDIR` or a mktemp folder (test/shell/write-target.test.ts).
 *
 * A word is read from its glob source (shell.ts Word.source), the way bash reads it: quoted text as
 * written, whatever mix of quotes made it (`'a'"$TMPDIR"'b'`); a quoted letter right after `$NAME` ends
 * the name. It follows:
 * - `$TMPDIR`, the session's own temp folder, where nothing on the line may change it (lineTargets);
 * - a variable the line sets once, before use, to `$TMPDIR/...` or a plain `$(mktemp)` / `$(mktemp -d)`.
 * Every other variable is unknown, and the checks fail closed on it.
 */

/** A path from TMPDIR, or a name mktemp has yet to choose. Only an unbroken && chain proves success. */
type TempVariable = { kind: "own"; rest: string } | { kind: "made"; directory: boolean; succeeded: boolean };

/** What the line makes known about the variables its write targets use (lineTargets). */
export interface LineTargets {
  /** `$TMPDIR` is the session's own temp folder on this line: nothing on it sets TMPDIR or PATH, makes or moves a link, or runs what Orchid can't read. */
  tmpdirKnown: boolean;
  tmpVars: ReadonlyMap<string, TempVariable>;
  /** The worker's own temp folder (its TMPDIR) from Orchid's records, when the caller has it. */
  ownTmp?: string;
  /** Why `$TMPDIR` is not known: every command that makes it unknown, in walk order (a refusal names them all, advice.ts). */
  distrusts: Distrust[];
}

export interface Distrust {
  /** The command as written (shortened), or "" for a part of the line Orchid can't read. */
  command: string;
  why: string;
  /**
   * What it does, for the instruction a refusal gives (advice.ts): `state` sets shell state a separate
   * command wouldn't keep (source, `.`, alias, enable, eval, PATH or TMPDIR); `files` changes files
   * (mv, `cp -r`, hash -r: running it first keeps the job); `fromTmp` is an mv out of the temp folder;
   * `intoTmp` is an mv into it (not trusted even alone); `link` makes a link; `path` is a plain copy
   * once its destination is written out; `unread` is a part Orchid can't read.
   */
  kind: "state" | "files" | "fromTmp" | "intoTmp" | "link" | "path" | "unread";
  /** The instruction itself, where the command gives its own (a perl Orchid reads as in place, writes.ts PERL_UNSURE). */
  say?: string;
}

/**
 * Where a write lands. `paths`: absolute (`..` kept, links not followed: the caller follows them).
 * `tmp`: `own` for a word under `$TMPDIR` by its name (its path is there when ownTmp is known; a link
 * under it may still lead out), `made` for one under a fresh mktemp name (no path to check).
 */
export type Target = { paths: string[]; tmp?: "own" | "made" };

/** An unquoted `$NAME` or `${NAME}` at the start of a glob source. */
const VARIABLE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
/** Plain names after a variable, nothing bash would rewrite. */
const PLAIN_REST = /^(?:\/[\w.@+-]+)*\/?$/;
const MKTEMP = /^\$\(mktemp(?: -d)?\)$/;
/** For checking copy options only, never a name on disk. */
const NON_OPTION = { text: "/t", source: "/t" };

/** Variables bash updates or interprets itself. An assignment need not leave their value as written. */
const SPECIAL = new Set(["_", "RANDOM", "SRANDOM", "SECONDS", "LINENO", "EPOCHSECONDS", "EPOCHREALTIME", "GROUPS", "DIRSTACK", "UID", "EUID", "PPID", "HOSTNAME", "HOSTTYPE", "MACHTYPE", "OSTYPE", "OLDPWD", "PWD", "HOME", "IFS", "PATH", "CDPATH", "SHELLOPTS", "OPTIND", "OPTARG", "REPLY", "PIPESTATUS", "HISTCMD", "FUNCNAME", "COLUMNS", "LINES", "SHLVL", "MAPFILE", "COPROC", "GLOBIGNORE", "TMPDIR"]);

/** `$NAME` at the start of a glob source and the literal rest: empty or a path from `/`, with no `..`. */
function headVariable(source: string): { name: string; rest: string } | undefined {
  const m = VARIABLE.exec(source);
  if (!m) return undefined;
  const rest = source.slice(m[0].length);
  if ((rest !== "" && !rest.startsWith("/")) || mayExpand(rest)) return undefined;
  const text = globUnescape(rest);
  return text.split("/").includes("..") ? undefined : { name: (m[1] ?? m[2])!, rest: text };
}

/**
 * Start with single top-level assignments. A conditional assignment counts only if the rest of
 * the line is joined with &&. No variable is used to judge a write before its assignment. The walk
 * below discards a name assigned a second time anywhere, including inside other commands.
 */
function candidates(command: string, list: List): Map<string, TempVariable> {
  const vars = new Map<string, TempVariable>();
  const pipes = list.pipelines;
  let lastBreak = -1;
  for (let i = 0; i < pipes.length - 1; i++) if (pipes[i]!.then !== "&&") lastBreak = i;
  for (const [i, pl] of pipes.entries()) {
    const item = pl.items[0];
    if (item?.kind !== "command" || pl.items.length !== 1 || pl.background) continue;
    const w = item.words[0];
    if (!w) continue;
    // The shell reader keeps control words in the commands they introduce.
    if (/^(?:if|then|else|elif|for|select|while|until|do|function|coproc)$/.test(w.text)) break;
    if (w.assignmentAt === undefined || item.words.length !== 1 || item.redirects.length) continue;
    const prev = pipes[i - 1]?.then;
    if (prev === "||" || (prev === "&&" && i <= lastBreak)) continue;
    const name = w.text.slice(0, w.text.indexOf("="));
    if (SPECIAL.has(name) || /^(BASH|COMP_|READLINE_|HIST|PS)/.test(name)) continue;
    const value = w.source.slice(name.length + 1);
    const head = headVariable(value);
    const fresh = w.substitutions.length === 1 && MKTEMP.test(value);
    if (!fresh && !(head?.name === "TMPDIR" && PLAIN_REST.test(head.rest))) continue;
    if (new RegExp(`\\$\\{?${name}\\b`).test(namesText(command.slice(0, w.assignmentAt)))) continue;
    vars.set(name, fresh ? { kind: "made", directory: value === "$(mktemp -d)", succeeded: i > lastBreak && pl.then === "&&" } : { kind: "own", rest: head!.rest });
  }
  return vars;
}

/** Literal arithmetic and literal subscripts are safe. Bash may evaluate a variable's value again
 * as arithmetic, including assignments. The parser also reports expansions inside substitutions
 * and unquoted heredocs. A brace operator's word may contain another expansion. */
const variableArithmetic = (expr: string) => /[^\d\s()+*/%&|^~!<>=?:.,[\]\-]/.test(expr.replace(/\b0[xX][\da-fA-F]+\b/g, "0"));

function changesState(expansion: string): boolean {
  if (expansion.startsWith("$((") || expansion.startsWith("$[")) return variableArithmetic(expansion.slice(1));
  if (!expansion.startsWith("${")) return expansion === "a $ before a line continuation";
  // Defaults, patterns and replacements can read $name too. Keep other nested expansions unknown.
  return !/^\$\{#?(?:[A-Za-z_]\w*|[0-9@*#?$!-])(?:\[(?:\d+|[@*])\])?(?:\}|(?::?[-+?]|##?|%%?|\/\/?|\^\^?|,,?)(?:[^$`]|\$[A-Za-z_])*\})$/.test(expansion);
}

/** A builtin can assign names that aren't among its plain operands. Keep the option reader shared
 * with assignedVariables, and check a declaration's NAME= before quote removal. With a quoted or
 * escaped name, a splitting value can become another operand (#665). */
function uncertainAssignment(name: string, args: readonly Arg[], names: string): boolean {
  const literal = (a: Arg) => !a.dynamic && !mayExpand(sourceOf(a));
  const plain = (a: Arg | undefined) => a !== undefined && !a.dynamic && !mayExpand(sourceOf(a)) && /^[A-Za-z_]\w*$/.test(a.text);
  const text = args.map((a) => a.text);
  if (name === "set") return names.includes("PS4") && args.some((a) => a.dynamic || mayExpand(sourceOf(a)) || /^-[a-zA-Z]*x|^xtrace$/.test(a.text));
  if (name === "let") return text.some(variableArithmetic);
  if (name === "[[" || name === "[" || name === "test")
    return text.some((op, i) => {
      if (name === "[[" && /^-(eq|ne|lt|le|gt|ge)$/.test(op)) return ![text[i - 1], text[i + 1]].every((x) => x && /^-?\d+$/.test(x));
      return /^-[vR]$/.test(op) && i + 1 < text.length - (name === "test" ? 0 : 1) && !plain(args[i + 1]);
    });
  if (name === "trap") {
    // walk.ts reads a literal trap action as a script (#682). Only an EXIT trap runs after the
    // line's other writes. Signals and DEBUG can change the shell between any two commands.
    const [action, ...signals] = args[0]?.text === "--" && !mayExpand(sourceOf(args[0])) ? args.slice(1) : args;
    return !!action && (!literal(action) || (!["-", "", "-l", "-p"].includes(action.text) && signals.some((s) => !literal(s) || !["EXIT", "0"].includes(s.text))));
  }
  if (["fc", "compgen", "shopt"].includes(name)) return true;
  const options = builtinArgs(name, text);
  if (!options || name === "exec") return false;
  const { operands, letters, values, dashdash } = options;
  if (args.slice(0, operands).some((a) => !literal(a))) return true;
  const rest = args.slice(operands);
  if (name === "wait") return letters.includes("p");
  if (name === "jobs") return letters.includes("x") || (!dashdash && rest.some((a) => !literal(a)));
  if (name === "getopts") return !plain(rest[1]) || !rest[0] || !literal(rest[0]);
  if (name === "printf") return (!dashdash && !!rest[0] && !literal(rest[0])) || values.some(([, v]) => !/^[A-Za-z_]\w*$/.test(v));
  if (name === "read" || name === "unset" || name === "mapfile" || name === "readarray")
    return letters.includes("C") || !rest.every(plain) || values.some(([l, v]) => l === "a" && !/^[A-Za-z_]\w*$/.test(v));
  return /[niaAI]/.test(letters) || rest.some((a) => !a.assignment && !plain(a));
}

/** A glob source with each unquoted `$TMPDIR` put as a path (the worker's own temp folder, or `/t`), where that is its only expansion: what a program sees, never an option. */
function tmpdirFilled(source: string, tmp = "/t"): { text: string; source: string } | undefined {
  const filled = source.replace(/(^|[^\u0001])\$(?:\{TMPDIR\}|TMPDIR(?![A-Za-z0-9_]))/g, (_, pre: string) => pre + globEscape(tmp));
  return filled === source || mayExpand(filled) ? undefined : { text: globUnescape(filled), source: filled };
}

/**
 * Whether a word names a path that is no link now (missing, or not a symbolic link): an in-place edit
 * of it keeps no link at its backup's name. A command before it that makes or moves a link there makes
 * `$TMPDIR` unknown on its own (mayLink), and a plain copy makes no link.
 */
/** Whether `p` is at or under the temp folder `tmp`, as written or with links followed (its folder may not be there yet). */
function inTmp(tmp: string, p: string): boolean {
  return within(p, tmp) || within(path.join(tryReal(path.dirname(p)) ?? path.dirname(p), path.basename(p)), tryReal(tmp) ?? tmp);
}

function noLinkNow(word: { text: string; source: string; made?: boolean }, dir: string, tmp: string | undefined): boolean {
  const t = word.made ? undefined : writeTarget(word, dir);
  // `/t` stands for `$TMPDIR` where the caller doesn't know the worker's temp folder: no disk to look at.
  if (t?.paths.length !== 1 || (tmp === undefined && inTmp("/t", t.paths[0]!))) return false;
  try {
    return !lstatSync(t.paths[0]!).isSymbolicLink();
  } catch {
    return true;
  }
}

/** Why a program with these words may change links on the way to the temp folder, or undefined (writes.ts: ln makes one, a move may move one, a copy with only no-link options none). */
function mayLink(name: string, args: { text: string; source: string }[], dir = UNKNOWN, tmp?: string): string | undefined {
  const w = programWrites(name, args);
  // An in-place edit's backups move a link only where a file edited is one now or one Orchid can't place, the
  // backup's own place can't be read, or it may land in the temp folder from outside it (cut review 2, item 4).
  // A plain file renamed within the temp folder Orchid knows (`sed -i.bak "$TMPDIR/p.py"`) makes no link: main runs it.
  const marked = typeof w === "string" ? [] : w.filter((x) => x.link);
  const placed = (x: { text: string; source: string }, from: readonly { text: string; source: string }[]) => {
    const t = writeTarget(x, dir);
    const within = () => tmp !== undefined && from.every((f) => writeTarget(f, dir)?.paths.every((q) => inTmp(tmp, q)));
    return t !== undefined && t.paths.length > 0 && t.paths.every((p) => !inTmp(tmp ?? "/t", p) || within());
  };
  if (marked.length && marked.every((x) => x.link!.backup && placed(x, x.link!.ifMoved!) && x.link!.ifMoved!.every((f) => noLinkNow(f, dir, tmp)))) return undefined;
  if (typeof w === "string") return "may write files Orchid can't name";
  // A word Orchid doesn't read (`cp a.ts "$D/"`) may be, or hold, a link: the honest cause is that word, not the program.
  const made = args.find((a) => (a as { made?: boolean }).made);
  if (made && w.some((x) => x.link !== undefined)) return `writes to a name Orchid doesn't read before the line runs (\`${made.text}\`)`;
  return w.some((x) => x.link !== undefined && (x.link.how === "link" || x.link.ifMoved !== undefined || !onlyNoLinkOptions(name, args))) ? "may make or move a link" : undefined;
}

/**
 * The line read once for what its write targets may use (#617, #634), from the parsed line, never its
 * raw text: whether `$TMPDIR` is the session's own folder here (and if not, which command stops it),
 * and which variables the line sets exactly once to the temp folder or a mktemp folder there.
 */
export function lineTargets(command: string, start: string, ownTmp?: string): LineTargets {
  const counts = new Map<string, number>();
  let tmpVars = new Map<string, TempVariable>();
  const names = namesText(command);
  const relied = new Map<string, string>();
  let split = false;
  let ifs: string | undefined;
  const unquoted = (a: Arg) => {
    const head = !a.single && a.dynamic ? headVariable(sourceOf(a)) : undefined;
    if (head && (head.name === "TMPDIR" || tmpVars.has(head.name))) split = true;
  };
  const found: Distrust[] = [];
  const bare = new Map<string, string | undefined>();
  const distrusts = (shown: string, why: string, kind: Distrust["kind"], say?: string) => void (found.some((d) => d.command === shown && d.why === why) || found.push({ command: shown, why, kind, ...(say ? { say } : {}) }));
  let redefines = /\bfunction\b|\(\s*\)|\$'/.test(command) || (names.match(/mktemp/g) ?? []).length !== (command.match(/\$\(mktemp(?: -d)?\)/g) ?? []).length;
  const note = (name: string, shown: string) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (name === "IFS") ifs = shown;
    if (["TMPDIR", "PATH", "BASH_ALIASES", "BASH_CMDS"].includes(name)) distrusts(shown, `sets ${name}`, "state");
    if (name === ANY_VARIABLE) distrusts(shown, "sets a variable whose name Orchid can't read", "state");
  };
  // A wrapper's or shell's words the walk can't follow run in a child process, which sets nothing here; a line it can't read may.
  const unsure = walkCommands<boolean>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources, singles, args) => {
      const name = commandName(words[0] ?? "");
      const shown = words.join(" ");
      args?.forEach(unquoted);
      if ("IFS" in at.env && name !== "read") ifs ??= `IFS=${at.env.IFS}`;
      for (const key of tmpVars.keys()) if (key in at.env && at.env[key] !== bare.get(key)) counts.set(key, 2);
      if (dynamic[0] || mayExpand(sources[0]!)) distrusts(shown, "runs a command whose name the shell works out", "state");
      else if (args ? uncertainAssignment(name, args.slice(1), names) : variableArithmetic(words[1]!)) distrusts(shown, "may assign a variable Orchid can't predict", "state");
      if (["alias", "hash", "enable", "source", ".", "eval"].includes(name)) {
        redefines = true;
        distrusts(shown, "may change what a command runs or where the shell is", name === "hash" ? "files" : "state");
      }
      // A link made on the line (`ln -s "$PWD" "$TMPDIR/w"`) isn't there to resolve before it runs. The
      // table's answer (writes.ts): ln makes one, a move may move one, a copy with only no-link options none.
      // In a plain copy, a known absolute path can't turn into a link option. A fresh name stands
      // only for a non-option here, never a path to inspect on disk. An empty unquoted word can
      // disappear if mktemp failed. Recheck each assumption after counting every assignment below.
      const operands = argsOf(words, dynamic, sources, singles).map((a, k) => {
        const source = sources[k + 1] ?? a.source;
        const head = name === "cp" && ownTmp ? headVariable(source) : undefined;
        const base = head && tmpVars.get(head.name);
        if (!head || !base || !PLAIN_REST.test(head.rest)) return tmpdirFilled(source, ownTmp) ?? a;
        if (base.kind === "made" && (head.rest ? !base.directory : !base.succeeded && !a.single)) return a;
        relied.set(head.name, shown);
        return NON_OPTION;
      });
      const links = mayLink(name, operands, at.dir, ownTmp);
      if (links) {
        const written = programWrites(name, argsOf(words, dynamic, sources, singles));
        // ln, and cp's -s/-l (which the table marks as copies that may relocate a link), make a link.
        const makes = name === "ln" || (name === "cp" && words.slice(1).some((w) => /^-[a-zA-Z]*[sl]|^--(?:symbolic-)?link$/.test(w))) || (typeof written !== "string" && written.some((x) => x.link?.how === "link"));
        const fromTmp = name === "mv" && sources.slice(1, -1).some((s, k) => !words[k + 1]!.startsWith("-") && namesTmpdir({ text: words[k + 1]!, source: s }));
        const last = sources.length - 1;
        const intoTmp = name === "mv" && last > 1 && namesTmpdir({ text: words[last]!, source: sources[last]! });
        // A perl Orchid reads as in place only because a word may be a switch: that cause, and its own instruction.
        const why = typeof written === "string" ? undefined : written.find((x) => x.why)?.why;
        const [cause, fix] = why?.split(PERL_UNSURE) ?? [];
        // xargs' files (walk.ts FROM_STDIN, last) aren't on the line: the cause names them.
        if (cause && fix) distrusts(dynamic.at(-1) && words.at(-1) === "<stdin>" ? words.slice(0, -1).join(" ") : shown, `may edit every later word in place (${cause})`, "files", fix[0]!.toLowerCase() + fix.slice(1).replace(/\.$/, ""));
        else if (name === "cp" && onlyNoLinkOptions(name, [...operands.slice(0, -1), NON_OPTION])) distrusts(shown, links, "path");
        else distrusts(shown, links, makes ? "link" : fromTmp ? "fromTmp" : intoTmp ? "intoTmp" : "files");
      }
      for (const n of assignedVariables(words, dynamic)) note(n, shown);
      // A prefix (`PATH=./bin mktemp`) sets these for that command, or bare ones before it (noted, and blamed, where they were set).
      // A value set bare before (`TMPDIR=src; cmd`) is in the walk's env too: blamed where it was set.
      for (const n of ["TMPDIR", "PATH"]) if (n in at.env && bare.get(n) !== at.env[n]) distrusts(`${n}=${at.env[n]}`, `sets ${n} for \`${shown}\``, "state");
      if ("TMPDIR" in at.env || "PATH" in at.env) counts.set("PATH", (counts.get("PATH") ?? 0) + 1);
      return undefined;
    },
    (why) => why !== "unknown",
    0,
    (r) => {
      unquoted(r.target);
      return undefined;
    },
    (names, at) => {
      for (const n of names) {
        bare.set(n, at.env[n]);
        note(n, `${n}=${at.env[n] ?? ""}`);
      }
      return undefined;
    },
    {
      inspect(script, depth) {
        if (depth === 0) tmpVars = candidates(command, script.list);
        for (const expansion of script.expansions)
          if (changesState(expansion)) distrusts(expansion, "may assign through an expansion", "state");
      },
    },
  );
  if (unsure) distrusts("", "Orchid can't read every part of this line", "unread");
  if (split && ifs) distrusts(ifs, "sets IFS, which may split an unquoted path", "state");
  if (split && ownTmp && /\s/.test(ownTmp)) distrusts("", "the shell may split an unquoted temp path on spaces", "state");
  for (const [name, value] of tmpVars) {
    if (counts.get(name) === 1 && !(redefines && value.kind === "made")) continue;
    tmpVars.delete(name);
    if (relied.has(name)) distrusts(relied.get(name)!, `uses \`$${name}\` whose value Orchid can't tell`, "state");
  }
  const tmpdirKnown = found.length === 0;
  if (!tmpdirKnown) tmpVars.clear();
  return { tmpdirKnown, tmpVars, ...(ownTmp ? { ownTmp } : {}), distrusts: found };
}

/**
 * A word's glob source; given its text only (a word Orchid made, or a caller that kept no source), the
 * text read as written, its globs and variables live and a U+0001 in it (the glob mark) kept as a letter
 * (#648 review: `rm -f "n^A.md"` was judged as `n.md`).
 */
export const sourceOf = (word: { text: string; source?: string }): string => word.source ?? textSource(word.text);

/** A glob source with every `~` but a leading one marked literal: bash expands `~` only at a word's start (cut review 2: `a.ts~`). */
function innerTildesLiteral(source: string): string {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === LIT) out += c + (source[++i] ?? "");
    else out += c === "~" && i > 0 && !afterAssignment(globUnescape(source.slice(0, i))) ? LIT + c : c;
  }
  return out;
}

/** Whether a word names a path by `$TMPDIR` at its head (advice.ts reads this). */
export const namesTmpdir = (word: { text: string; source?: string }): boolean => /^\$(?:\{TMPDIR\}|TMPDIR(?!\w))/.test(sourceOf(word));

/** A literal word (no `$` left in it, `~` already read) placed from `dir`: absolute, `..` kept, or undefined where Orchid can't tell. */
function placeText(text: string, dir: string): string | undefined {
  if (/[*?[\]{}$`]/.test(text) || driveRelative(text)) return undefined;
  const t = windowsPath(text);
  if (path.isAbsolute(t)) return t;
  return dir === UNKNOWN ? undefined : dir + path.sep + t;
}

/**
 * Where the word written as `source` (its glob source; plain text for a word Orchid made) lands from
 * `dir`, or undefined where Orchid can't tell before it runs. Without `line`, no variable is read.
 */
export function writeTarget(word: { text: string; source?: string }, dir: string, line?: LineTargets): Target | undefined {
  const source = innerTildesLiteral(sourceOf(word));
  const head = line?.tmpdirKnown ? headVariable(source) : undefined;
  if (line && head?.name === "TMPDIR" && head.rest !== "" && head.rest !== "/") return { paths: line.ownTmp ? [path.join(line.ownTmp, head.rest)] : [], tmp: "own" };
  if (line && head && PLAIN_REST.test(head.rest)) {
    const base = line.tmpVars.get(head.name);
    if (base?.kind === "made") return { paths: [], tmp: "made" };
    if (base && /[^/]/.test(base.rest + head.rest)) return { paths: line.ownTmp ? [path.join(line.ownTmp, base.rest, head.rest)] : [], tmp: "own" };
  }
  // An unquoted leading `~` is the home folder; `~name`, `~+` and `~-` ($PWD and $OLDPWD, which the line may set) are folders Orchid doesn't read here.
  if (mayExpandPastTilde(source) || /^~[^/]/.test(source)) return undefined;
  const p = placeText(source.startsWith("~") ? homedir() + globUnescape(source.slice(1)) : globUnescape(source), dir);
  return p === undefined ? undefined : { paths: [p] };
}

/**
 * Whether a word read without its place (a script a shell runs, `bash "$TMPDIR/run.sh"`) names a path
 * in the session's own temp folder by its variable. Given text only, it is read as written.
 */
export function inSessionTmp(word: string | { text: string; source?: string }, line: LineTargets): boolean {
  // Text only: whether a glob or `~` in it was quoted is lost, so one there may be bash's (`bash $TMPDIR/*`, #648 review): not read as a name.
  if (typeof word === "string" && /[*?[\]{}~]/.test(word)) return false;
  const w = typeof word === "string" ? { text: word, source: globEscape(word).replace(new RegExp(`${LIT}\\$`, "g"), "$") } : word;
  return writeTarget(w, UNKNOWN, line)?.tmp !== undefined;
}

/**
 * Whether what a word names may be lost freely, being in the worker's own temp folder: a `made`
 * variable's folder, or a `$TMPDIR` path that leads there, links followed as the OS walks them
 * (`$TMPDIR/w` may be a link into the worktree, #617 review). Without that folder from Orchid's
 * records, nothing under `$TMPDIR` is.
 */
export function holdsNoWork(word: { text: string; source?: string }, line: LineTargets, copied: readonly string[] = []): boolean {
  const t = writeTarget(word, UNKNOWN, line);
  if (t?.tmp === "made") return true;
  const own = line.ownTmp === undefined ? undefined : tryReal(line.ownTmp);
  const to = t?.tmp === "own" && t.paths.length === 1 ? tryReal(t.paths[0]!) : undefined;
  if (own === undefined || to === undefined) return false;
  const rel = path.relative(own, to);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  // A copy into a folder writes under each source's name. The folder can be inside the worker's
  // temp folder while the file there is a link out of it.
  if (!copied.length || !lstatSync(to, { throwIfNoEntry: false })?.isDirectory()) return true;
  return copied.every((source) => {
    const base = path.basename(source);
    const child = base && !mayExpand(textSource(base)) && tryReal(path.join(to, base));
    return !!child && child !== own && within(child, own);
  });
}

/** Where `cd <word>` lands when the word is `$TMPDIR` or a path under it, and this line makes it the worker's own folder; undefined otherwise. */
export function tmpdirPlace(word: { text: string; source?: string }, line: LineTargets): string | undefined {
  const head = line.tmpdirKnown && line.ownTmp ? headVariable(sourceOf(word)) : undefined;
  if (!head || !line.ownTmp) return undefined;
  if (head.name === "TMPDIR") return path.join(line.ownTmp, head.rest);
  const base = line.tmpVars.get(head.name);
  if (base?.kind !== "own" || !PLAIN_REST.test(head.rest)) return undefined;
  const to = path.join(line.ownTmp, base.rest, head.rest);
  const place = tryReal(to);
  const own = tryReal(line.ownTmp);
  return place && own && within(place, own) ? to : undefined;
}

/** `d=$(mktemp -d) && cd "$d" && ...`. No actual folder exists to inspect or give to the walker. */
export function entersFreshFolder(word: { text: string; source?: string }, line: LineTargets): boolean {
  const head = headVariable(sourceOf(word));
  const base = head?.rest === "" && line.tmpVars.get(head.name);
  return !!base && base.kind === "made" && base.directory && base.succeeded;
}

/** A plain relative child of a folder the line just made. No absolute names or parent traversal. */
export function freshChild(word: { text: string; source?: string }): boolean {
  const source = sourceOf(word);
  return PLAIN_REST.test("/" + source) && !source.split("/").includes("..");
}

