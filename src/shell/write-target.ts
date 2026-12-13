import { lstatSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";
import { argsOf } from "../authority/line-disk.js";
import { onlyNoLinkOptions, programWrites } from "../authority/writes.js";
import { commandName } from "./command-name.js";
import { globEscape, globUnescape, LIT, mayExpand, mayExpandPastTilde } from "./glob.js";
import { ANY_VARIABLE, assignedVariables, driveRelative, UNKNOWN, walkCommands, windowsPath, type Where } from "./walk.js";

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
 * a line that sets IFS, stays unknown: the checks fail closed on it.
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

/**
 * The line read once for the variables its words may use (#617, #634), from the parsed line, never its
 * raw text: whether `$TMPDIR` is the session's own folder here, and which variables are set exactly
 * once to a place the reader follows.
 */
export function lineTargets(command: string, start: string, ownTmp?: string): LineTargets {
  const counts = new Map<string, number>();
  const assignments = new Map<string, string>();
  let evals = false;
  let makesLinks = false;
  const links: LinkMade[] = [];
  const own = ownTmp === undefined ? undefined : (tryReal(ownTmp) ?? ownTmp);
  let redefinesMktemp = (command.match(/mktemp/g) ?? []).length !== (command.match(/\$\(mktemp(?: -d)?\)/g) ?? []).length;
  const relied = new Set<string>();
  const note = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
  // While reading, every variable is taken at the value the line gave it before; the end checks that held.
  const assumed: LineTargets = { tmpdirKnown: true, vars: assignments, ...(ownTmp ? { ownTmp } : {}) };
  // A wrapper's or shell's words the walk can't follow run in a child process, which sets nothing here; a line it can't read may.
  const unsure = walkCommands<boolean>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      if (["alias", "hash", "enable", "source", ".", "eval"].includes(name)) evals = true;
      if (name === "function" || /\(\)$/.test(words[0] ?? "")) redefinesMktemp = true;
      // A link made on the line (`ln -s "$PWD" "$TMPDIR/w"`) isn't there to resolve before it runs. The
      // table's answer (writes.ts): ln makes one, a move may move one, a copy with only no-link options none.
      // A word whose variables the line made known is read as bash will see it: a path is never an option.
      const args = argsOf(words, dynamic, sources).map((a, k) => {
        if (!dynamic[k + 1]) return a;
        const known = knownSource(sources[k + 1] ?? a.source, at, assumed, relied)?.find((r) => !r.fresh && r.text !== "")?.text;
        if (known !== undefined) return { text: globUnescape(known), source: known };
        const head = headVariable(sources[k + 1] ?? "");
        return head && (head.name === "TMPDIR" || (assignments.has(head.name) && assignments.get(head.name) === at.assigned?.[head.name])) && (relied.add(head.name), true) ? { text: "/t", source: "/t" } : a;
      });
      const w = programWrites(name, args);
      if (typeof w === "string") makesLinks = true;
      else for (const x of w) if (x.link !== undefined && (x.link.how === "link" || x.link.ifMoved !== undefined || !onlyNoLinkOptions(name, args))) linkAt(x, x.link.how === "link" ? [] : x.lands ? [x.lands.source] : (x.link.ifMoved ?? w.flatMap((y) => (y.lands ? [y.lands.source] : []))), at);
      for (const n of assignedVariables(words, dynamic)) note(n);
      // A prefix (`PATH=./bin mktemp`) sets these for that command, or bare ones before it.
      if ("TMPDIR" in at.env || "PATH" in at.env) note("PATH");
      if ("IFS" in at.env) note("IFS");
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
  // A line that sets IFS splits an unquoted word where Orchid doesn't read it (`IFS=:; rm $F`).
  const steady = !unsure && !evals && !counts.has(ANY_VARIABLE) && !counts.has("IFS");
  const tmpdirKnown = steady && !makesLinks && !sets("TMPDIR") && !sets("PATH");
  const vars = new Map<string, string>();
  for (const [name, assignment] of assignments) {
    const v = valueOf(assignment);
    if (!v || counts.get(name) !== 1 || !steady || special(name)) continue;
    if (v.kind === "literal" || (tmpdirKnown && (v.kind === "tmp" || !redefinesMktemp))) vars.set(name, assignment);
  }
  // Read as a path above, so no option: only right if it is one of the variables the line made known.
  const held = [...relied].every((n) => n === "TMPDIR" || vars.has(n));
  return {
    tmpdirKnown: tmpdirKnown && held,
    vars: held ? vars : new Map([...vars].filter(([n]) => valueOf(vars.get(n)!)?.kind === "literal")),
    ...(ownTmp ? { ownTmp } : {}),
    ...(links.length ? { links } : {}),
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
  return at.filled?.includes(name) ? [set] : [set, { text: "", empty: true }];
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

/** Whether `$name` at the head of a word puts it in the session's own temp folder: under $TMPDIR, or under a folder mktemp made. */
function inTmpByName(name: string, at: Pick<Where, "assigned">, line: LineTargets): "own" | "fresh" | undefined {
  if (!line.tmpdirKnown) return undefined;
  if (name === "TMPDIR") return "own";
  const assignment = line.vars.get(name);
  if (assignment === undefined || at.assigned?.[name] !== assignment) return undefined;
  const v = valueOf(assignment);
  return v?.kind === "tmp" ? "own" : v?.kind === "fresh" ? "fresh" : undefined;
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
export const ADVICE = {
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
} as const;

export type AdviceKey = keyof typeof ADVICE;
