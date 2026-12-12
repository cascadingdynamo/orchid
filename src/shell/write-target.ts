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
 * - a variable the line sets exactly once, by a bare `NAME=value` before the word, to a path under
 *   `$TMPDIR`, to `$(mktemp)` or `$(mktemp -d)`, or to a plain literal path.
 * Any other variable, or one set later on the line, more than once, or by `read`/`declare`/a loop,
 * stays unknown: the checks fail closed on it. Where a `cd` that may fail leaves the shell in one of a
 * few known folders (walk.ts PlaceRule), a relative word is read from each of them.
 */

/** What this line makes known about the variables in its words (lineTargets). */
export interface LineTargets {
  /** `$TMPDIR` is the session's own temp folder on this line: nothing on it sets TMPDIR or PATH, makes a link, or runs what Orchid can't read. */
  tmpdirKnown: boolean;
  /** The variables the line sets exactly once to a place the reader can follow, by the source of their assignment word. */
  vars: ReadonlyMap<string, string>;
  /** The worker's own temp folder (its TMPDIR) from Orchid's records, when the caller has it. */
  ownTmp?: string;
}

/**
 * Where a write lands: `paths`, absolute (`..` kept, links not followed: the caller follows them),
 * one for each folder the shell may be in. `tmp`: `own` for a word under `$TMPDIR` by its name (its
 * paths are there when ownTmp is known; a link under it may still lead out), `fresh` for one under a
 * folder `mktemp` made on this line (no name to check: nothing was there before).
 */
export type Target = { paths: string[]; tmp?: "own" | "fresh" };

const MKTEMP = /^\$\(mktemp(?: -d)?\)$/;
/** A literal value a variable may hold and still be one word wherever it is used: no space, glob, `~` or quote. */
const PLAIN_VALUE = /^[\w./@+,:%=-]+$/;
/** An unquoted `$NAME` or `${NAME}` at the start of `s`. */
const VARIABLE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;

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
        const known = knownSource(sources[k + 1] ?? a.source, at, assumed, relied);
        if (known !== undefined) return { text: globUnescape(known), source: known };
        const head = headVariable(sources[k + 1] ?? "");
        return head && (head.name === "TMPDIR" || (assignments.has(head.name) && assignments.get(head.name) === at.assigned?.[head.name])) && (relied.add(head.name), true) ? { text: "/t", source: "/t" } : a;
      });
      const w = programWrites(name, args);
      if (typeof w === "string" || w.some((x) => x.link !== undefined && (x.link.how === "link" || x.link.ifMoved !== undefined || !onlyNoLinkOptions(name, args)))) makesLinks = true;
      for (const n of assignedVariables(words, dynamic)) note(n);
      // A prefix (`PATH=./bin mktemp`) sets these for that command, or bare ones before it.
      if ("TMPDIR" in at.env || "PATH" in at.env) note("PATH");
      return undefined;
    },
    (why) => why !== "unknown",
    0,
    undefined,
    (names, at) => {
      for (const n of names) {
        note(n);
        const a = at.assigned?.[n];
        if (a !== undefined) assignments.set(n, a);
      }
      return undefined;
    },
  );
  const sets = (n: string) => counts.has(n) || counts.has(ANY_VARIABLE);
  const steady = !unsure && !evals && !counts.has(ANY_VARIABLE);
  const tmpdirKnown = steady && !makesLinks && !sets("TMPDIR") && !sets("PATH");
  const vars = new Map<string, string>();
  for (const [name, assignment] of assignments) {
    const v = valueOf(assignment);
    if (!v || counts.get(name) !== 1 || !steady) continue;
    if (v.kind === "literal" || (tmpdirKnown && (v.kind === "tmp" || !redefinesMktemp))) vars.set(name, assignment);
  }
  // Read as a path above, so no option: only right if it is one of the variables the line made known.
  const held = [...relied].every((n) => n === "TMPDIR" || vars.has(n));
  return { tmpdirKnown: tmpdirKnown && held, vars: held ? vars : new Map([...vars].filter(([n]) => valueOf(vars.get(n)!)?.kind === "literal")), ...(ownTmp ? { ownTmp } : {}) };
}

/** The value `$name` has at `at`, as a literal path, where the line makes it known; undefined otherwise. */
function variableValue(name: string, at: Pick<Where, "assigned">, line: LineTargets, relied?: Set<string>): string | undefined {
  if (name === "TMPDIR") return line.tmpdirKnown && line.ownTmp ? (relied?.add(name), line.ownTmp) : undefined;
  const assignment = line.vars.get(name);
  // Set before this word, by that very assignment: one set later on the line (or in a loop's next turn) is not yet there.
  if (assignment === undefined || at.assigned?.[name] !== assignment) return undefined;
  const v = valueOf(assignment);
  if (!v || v.kind === "fresh") return undefined;
  relied?.add(name);
  if (v.kind === "literal") return v.text;
  return line.tmpdirKnown && line.ownTmp ? path.join(line.ownTmp, v.rest) : undefined;
}

/** A glob source with each unquoted variable the line makes known expanded (marked literal), or undefined where one isn't known. */
function knownSource(source: string, at: Pick<Where, "assigned">, line: LineTargets, relied?: Set<string>): string | undefined {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === LIT) {
      out += c + (source[++i] ?? "");
      continue;
    }
    if (c === "`") return undefined;
    if (c !== "$") {
      out += c;
      continue;
    }
    const m = VARIABLE.exec(source.slice(i));
    const value = m ? variableValue((m[1] ?? m[2])!, at, line, relied) : undefined;
    if (value === undefined) return undefined;
    out += globEscape(value);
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
export function writeTarget(word: { text: string; source?: string }, at: Pick<Where, "dir" | "assigned" | "maybe">, line?: LineTargets): Target | undefined {
  // A word Orchid made is read as written, its globs and variables live (walk.ts sourceOf).
  const source = word.source ?? word.text;
  const head = headVariable(source);
  const tmp = line && head && inTmpByName(head.name, at, line);
  if (line && head && tmp === "fresh") return { paths: [], tmp };
  const known = line ? knownSource(source, at, line) : mayExpandPastTilde(source) ? undefined : source;
  // An unquoted leading `~` is the home folder; `~name`, `~+` and `~-` are folders Orchid doesn't read here.
  if (known === undefined || mayExpandPastTilde(known) || /^~[^/]/.test(known)) return tmp ? { paths: [], tmp } : undefined;
  const text = known.startsWith("~") ? homedir() + globUnescape(known.slice(1)) : globUnescape(known);
  // A `..` after a variable (`"$TMPDIR/../a.ts"`) leaves the place the variable names: not followed (#617 review).
  if (known !== source && text.split(/[\\/]/).includes("..")) return undefined;
  const dirs = !path.isAbsolute(windowsPath(text)) && at.dir === UNKNOWN && at.maybe ? at.maybe : [at.dir];
  const paths = dirs.map((d) => placeText(text, d));
  if (paths.some((p) => p === undefined)) return undefined;
  return { paths: paths as string[], ...(tmp ? { tmp } : {}) };
}

/** Whether `$name` at the head of a word puts it in the session's own temp folder: under $TMPDIR, or under a folder mktemp made. */
function inTmpByName(name: string, at: Pick<Where, "assigned">, line: LineTargets): "own" | "fresh" | undefined {
  if (!line.tmpdirKnown) return undefined;
  if (name === "TMPDIR") return "own";
  const assignment = line.vars.get(name);
  if (assignment === undefined || at.assigned?.[name] !== assignment) return undefined;
  const v = valueOf(assignment)!;
  return v.kind === "tmp" ? "own" : v.kind === "fresh" ? "fresh" : undefined;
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
  if (target.tmp === "fresh") return true;
  const own = ownTmp === undefined ? undefined : tryReal(ownTmp);
  if (own === undefined || !target.paths.length) return false;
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
  worktreeName: { say: "from your worktree (`sub/<name>`)", write: (how: (target: string) => string, name: string) => how(`"sub/${name}"`) },
  /** The write joined to its cd with &&. */
  joinCd: { say: "join it to its `cd` with &&", write: (how: (target: string) => string, name: string) => `cd sub && ${how(`"${name}"`)}` },
} as const;

export type AdviceKey = keyof typeof ADVICE;
