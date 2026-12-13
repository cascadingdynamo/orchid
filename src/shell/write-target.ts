import { homedir } from "node:os";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";
import { argsOf } from "../authority/line-disk.js";
import { onlyNoLinkOptions, programWrites } from "../authority/writes.js";
import { commandName } from "./command-name.js";
import { globEscape, globUnescape, LIT, mayExpand, mayExpandPastTilde } from "./glob.js";
import { ANY_VARIABLE, assignedVariables, driveRelative, UNKNOWN, walkCommands, windowsPath } from "./walk.js";

/**
 * THE one reader of where a write lands (#634): a redirect's target, the target of cp or mv, a word a
 * delete, tee, `sed -i` or a cd names. Every check that asks "where does this write go" asks here, and
 * no other module reads a `$NAME/...` word, `$TMPDIR` or a mktemp folder (test/shell/write-target.test.ts).
 *
 * A word is read from its glob source (shell.ts Word.source), the way bash reads it: quoted text as
 * written, whatever mix of quotes made it (`'a'"$TMPDIR"'b'`); a quoted letter right after `$NAME` ends
 * the name. It follows what main followed before #634, and no more (#648 scope cut; the widening is #665):
 * - `$TMPDIR`, the session's own temp folder, where nothing on the line may change it (lineTargets);
 * - for "holds no work" only, a variable the line sets exactly once, by a bare assignment, to
 *   `$TMPDIR/...` or to a plain `$(mktemp)` / `$(mktemp -d)`.
 * Every other variable is unknown, and the checks fail closed on it.
 */

/** What the line makes known about the variables its write targets use (lineTargets). */
export interface LineTargets {
  /** `$TMPDIR` is the session's own temp folder on this line: nothing on it sets TMPDIR or PATH, makes or moves a link, or runs what Orchid can't read. */
  tmpdirKnown: boolean;
  /** Variables the line sets once to the session's temp folder or under it, or to what a plain `mktemp` made there: they hold no work. */
  tmpVars: ReadonlySet<string>;
  /** The worker's own temp folder (its TMPDIR) from Orchid's records, when the caller has it. */
  ownTmp?: string;
  /** Why `$TMPDIR` is not known: the command that makes it unknown (its place in walk order, `seq`), and what it does. */
  distrust?: Distrust;
}

export interface Distrust {
  /** The command as written (shortened), or "" for a part of the line Orchid can't read. */
  command: string;
  why: string;
  /** How many commands the walk visited before it. */
  seq: number;
}

/**
 * Where a write lands. `paths`: absolute (`..` kept, links not followed: the caller follows them).
 * `tmp`: `own` for a word under `$TMPDIR` by its name (its path is there when ownTmp is known; a link
 * under it may still lead out), `made` for one under a variable the line set to the temp folder or a
 * mktemp folder (main's rule: it holds no work; no path to check).
 */
export type Target = { paths: string[]; tmp?: "own" | "made" };

/** An unquoted `$NAME` or `${NAME}` at the start of a glob source. */
const VARIABLE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
/** The parts main followed after a line-set variable: plain names, nothing bash would rewrite. */
const PLAIN_REST = /^(?:\/[\w.@+-]+)*\/?$/;
/** A bare assignment's value main followed: `$TMPDIR` with plain parts after it. */
const TMP_VALUE = /^\$\{?TMPDIR\}?((?:\/[\w.@+-]+)*)\/?$/;
const MKTEMP = /^\$\(mktemp(?: -d)?\)$/;

/** `$NAME` at the start of a glob source and the literal rest: empty or a path from `/`, with no `..`. */
function headVariable(source: string): { name: string; rest: string } | undefined {
  const m = VARIABLE.exec(source);
  if (!m) return undefined;
  const rest = source.slice(m[0].length);
  if ((rest !== "" && !rest.startsWith("/")) || mayExpand(rest)) return undefined;
  const text = globUnescape(rest);
  return text.split("/").includes("..") ? undefined : { name: (m[1] ?? m[2])!, rest: text };
}

/** A glob source with each unquoted `$TMPDIR` put as a path (`/t`), where that is its only expansion: what a program sees, never an option. */
function tmpdirFilled(source: string): { text: string; source: string } | undefined {
  const filled = source.replace(/(^|[^\u0001])\$(?:\{TMPDIR\}|TMPDIR(?![A-Za-z0-9_]))/g, "$1/t");
  return filled === source || mayExpand(filled) ? undefined : { text: globUnescape(filled), source: filled };
}

/** Why a program with these words may change links on the way to the temp folder, or undefined (writes.ts: ln makes one, a move may move one, a copy with only no-link options none). */
function mayLink(name: string, args: { text: string; source: string }[]): string | undefined {
  const w = programWrites(name, args);
  if (typeof w === "string") return "may write files Orchid can't name";
  return w.some((x) => x.link !== undefined && (x.link.how === "link" || x.link.ifMoved !== undefined || !onlyNoLinkOptions(name, args))) ? "may make or move a link" : undefined;
}

/**
 * Whether this command, its target named `"$TMPDIR/<name>"`, keeps the temp folder known: a refusal
 * advises the temp folder to a command only then (mv, `cp -r` and ln may move or make a link there,
 * which makes `$TMPDIR` unknown to Orchid on main's rule).
 */
export function writesIntoTmp(words: readonly string[]): boolean {
  return !mayLink(commandName(words[0] ?? ""), words.slice(1).map((text) => (text.includes("$") ? { text: "/t/x", source: "/t/x" } : { text, source: globEscape(text) })));
}

/**
 * The line read once for what its write targets may use (#617, #634), from the parsed line, never its
 * raw text: whether `$TMPDIR` is the session's own folder here (and if not, which command stops it),
 * and which variables the line sets exactly once to the temp folder or a mktemp folder there.
 */
export function lineTargets(command: string, start: string, ownTmp?: string): LineTargets {
  const counts = new Map<string, number>();
  const values = new Map<string, string>();
  let distrust: Distrust | undefined;
  let seq = 0;
  const distrusts = (shown: string, why: string) => void (distrust ??= { command: shown.slice(0, 60), why, seq });
  let redefines = /\bfunction\b|\(\s*\)|\$'/.test(command) || (command.match(/mktemp/g) ?? []).length !== (command.match(/\$\(mktemp(?: -d)?\)/g) ?? []).length;
  const note = (name: string, shown: string, value?: string) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (value !== undefined) values.set(name, value);
    if (name === "TMPDIR" || name === "PATH") distrusts(shown, `sets ${name}`);
    if (name === ANY_VARIABLE) distrusts(shown, "sets a variable whose name Orchid can't read");
  };
  // A wrapper's or shell's words the walk can't follow run in a child process, which sets nothing here; a line it can't read may.
  const unsure = walkCommands<boolean>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      const shown = words.join(" ");
      if (["alias", "hash", "enable", "source", ".", "eval"].includes(name)) {
        redefines = true;
        distrusts(shown, "may change what a command runs");
      }
      // A link made on the line (`ln -s "$PWD" "$TMPDIR/w"`) isn't there to resolve before it runs. The
      // table's answer (writes.ts): ln makes one, a move may move one, a copy with only no-link options none.
      // A word whose only expansion is $TMPDIR is a path in the temp folder, never an option (a sed script with it is read as written, #634).
      const links = mayLink(name, argsOf(words, dynamic, sources).map((a, k) => tmpdirFilled(sources[k + 1] ?? a.source) ?? a));
      if (links) distrusts(shown, links);
      for (const n of assignedVariables(words, dynamic)) note(n, shown);
      // A prefix (`PATH=./bin mktemp`) sets these for that command, or bare ones before it.
      if ("TMPDIR" in at.env || "PATH" in at.env) note("PATH", shown);
      seq++;
      return undefined;
    },
    (why) => why !== "unknown",
    0,
    undefined,
    (names, at) => {
      for (const n of names) note(n, `${n}=…`, at.env[n]);
      return undefined;
    },
  );
  if (unsure) distrusts("", "Orchid can't read every part of this line");
  const tmpdirKnown = distrust === undefined;
  const tmpVars = new Set<string>();
  if (tmpdirKnown)
    for (const [name, value] of values) {
      if (counts.get(name) !== 1) continue;
      const m = TMP_VALUE.exec(value);
      if ((m && m[1] !== "" && !m[1]!.split("/").includes("..")) || (!redefines && MKTEMP.test(value))) tmpVars.add(name);
    }
  return { tmpdirKnown, tmpVars, ...(ownTmp ? { ownTmp } : {}), ...(distrust ? { distrust } : {}) };
}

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
  const source = word.source ?? word.text;
  const head = line?.tmpdirKnown ? headVariable(source) : undefined;
  if (line && head?.name === "TMPDIR" && head.rest !== "" && head.rest !== "/") return { paths: line.ownTmp ? [path.join(line.ownTmp, head.rest)] : [], tmp: "own" };
  if (line && head && line.tmpVars.has(head.name) && PLAIN_REST.test(head.rest)) return { paths: [], tmp: "made" };
  // An unquoted leading `~` is the home folder; `~name`, `~+` and `~-` are folders Orchid doesn't read here.
  if (mayExpandPastTilde(source) || /^~[^/]/.test(source)) return undefined;
  const p = placeText(source.startsWith("~") ? homedir() + globUnescape(source.slice(1)) : globUnescape(source), dir);
  return p === undefined ? undefined : { paths: [p] };
}

/**
 * Whether a word read without its place (a script a shell runs, `bash "$TMPDIR/run.sh"`) names a path
 * in the session's own temp folder by its variable. Given text only, it is read as written.
 */
export function inSessionTmp(word: string | { text: string; source?: string }, line: LineTargets): boolean {
  const w = typeof word === "string" ? { text: word, source: globEscape(word).replace(new RegExp(`${LIT}\\$`, "g"), "$") } : word;
  return writeTarget(w, UNKNOWN, line)?.tmp !== undefined;
}

/**
 * Whether what a word names may be lost freely, being in the worker's own temp folder: a `made`
 * variable's folder, or a `$TMPDIR` path that leads there, links followed as the OS walks them
 * (`$TMPDIR/w` may be a link into the worktree, #617 review). Without that folder from Orchid's
 * records, nothing under `$TMPDIR` is.
 */
export function holdsNoWork(word: { text: string; source?: string }, line: LineTargets): boolean {
  const t = writeTarget(word, UNKNOWN, line);
  if (t?.tmp === "made") return true;
  const own = line.ownTmp === undefined ? undefined : tryReal(line.ownTmp);
  const to = t?.tmp === "own" && t.paths.length === 1 ? tryReal(t.paths[0]!) : undefined;
  if (own === undefined || to === undefined) return false;
  const rel = path.relative(own, to);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Where `cd <word>` lands when the word is `$TMPDIR` or a path under it, and this line makes it the worker's own folder; undefined otherwise. */
export function tmpdirPlace(word: { text: string; source?: string }, line: LineTargets): string | undefined {
  const head = line.tmpdirKnown && line.ownTmp ? headVariable(word.source ?? word.text) : undefined;
  return head?.name === "TMPDIR" ? path.join(line.ownTmp!, head.rest) : undefined;
}

/** Whether a word names a path by `$TMPDIR` (the refusals that advise it read this). */
export const namesTmpdir = (word: { text: string; source?: string }): boolean => headVariable(word.source ?? word.text)?.name === "TMPDIR";

/**
 * The write places a refusal may advise, each as its words and as the line it means (#634): a refusal
 * never rejects its own advice (test/authority/refusal-advice.test.ts writes each line the way the
 * advice says and runs it through every checker of that mode). `write` makes the advised line from
 * the command that writes (`how`, given the target word) and the file's name.
 */
export const ADVICE = {
  /** `"$TMPDIR/<name>"`: the session's own temp folder. */
  tmpName: { say: '`"$TMPDIR/<name>"`', write: (how: (target: string) => string, name: string) => how(`"$TMPDIR/${name}"`) },
  /** A folder under it, any depth. */
  tmpUnder: { say: 'under `"$TMPDIR/"`', write: (how: (target: string) => string, name: string) => how(`"$TMPDIR/fx/sub/${name}"`) },
  /** A name relative to the worktree, with no cd before it. */
  worktreeName: { say: "from your worktree (`sub/<name>`)", write: (how: (target: string) => string, name: string) => how(`"sub/${name}"`) },
  /** The write joined to its cd with &&. */
  joinCd: { say: "join it to its `cd` with &&", write: (how: (target: string) => string, name: string) => `cd sub && ${how(`"${name}"`)}` },
  /** The command that makes `$TMPDIR` unknown moved to a command of its own: the write alone is left on this line. */
  ownCommand: { say: "as its own command, then write to `\"$TMPDIR/<name>\"`", write: (how: (target: string) => string, name: string) => how(`"$TMPDIR/${name}"`) },
} as const;

export type AdviceKey = keyof typeof ADVICE;

/**
 * The cause and advice for a refused write on a line where something stops Orchid trusting `$TMPDIR`
 * (#634, correctness review 5 MUST 2): names that command, and advises only what runs. `fix`:
 * `ownCommand`, move that command to its own command (another command than the writer); `tmp`, the
 * writer's own unknown word was the cause, so naming the target `"$TMPDIR/<name>"` clears it; `worktree`,
 * only a name from the worktree runs (the writer itself may make or move a link there).
 */
export function distrustAdvice(line: LineTargets, fix: "ownCommand" | "tmp" | "worktree"): string {
  const d = line.distrust;
  if (!d) return "";
  const cause = d.command ? `\`${d.command}\` ${d.why}` : d.why;
  const own = fix === "ownCommand" && d.command ? `Run \`${d.command}\` ${ADVICE.ownCommand.say}, or name the file ` : fix === "tmp" ? `Name the file as ${ADVICE.tmpName.say}, or ` : "Name the file ";
  return ` On this line Orchid can't trust \`$TMPDIR\`: ${cause}. ${own}${ADVICE.worktreeName.say}.`;
}
