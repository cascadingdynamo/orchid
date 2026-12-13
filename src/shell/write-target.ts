import { homedir } from "node:os";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";
import { argsOf } from "../authority/line-disk.js";
import { onlyNoLinkOptions, programWrites } from "../authority/writes.js";
import { commandName } from "./command-name.js";
import { globEscape, globUnescape, LIT, mayExpand, mayExpandPastTilde, textSource } from "./glob.js";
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
  /** How many commands the walk visited before it; -1 for a bare assignment, which the walk visits as no command. */
  seq: number;
  /** The command should go from the line, not to a command of its own: it sets TMPDIR (prefix or not), or may change what commands run or where the shell is. */
  drop: boolean;
  /** It may change what commands run or where the shell is (alias, enable, source, `.`, eval, hash): nothing after it is placed, in or out of the temp folder. */
  redefines?: boolean;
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
  // A word Orchid doesn't read (`cp a.ts "$D/"`) may be, or hold, a link: the honest cause is that word, not the program.
  const made = args.find((a) => (a as { made?: boolean }).made);
  if (made && w.some((x) => x.link !== undefined)) return `writes to a name Orchid doesn't read before the line runs (\`${made.text}\`)`;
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
  const distrusts = (shown: string, why: string, more: { drop?: boolean; redefines?: boolean; seq?: number } = {}) =>
    void (distrust ??= { command: shown.slice(0, 60), why, seq: more.seq ?? seq, drop: more.drop ?? false, ...(more.redefines ? { redefines: true } : {}) });
  let redefines = /\bfunction\b|\(\s*\)|\$'/.test(command) || (command.match(/mktemp/g) ?? []).length !== (command.match(/\$\(mktemp(?: -d)?\)/g) ?? []).length;
  const note = (name: string, shown: string, value?: string, bare = false) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (value !== undefined) values.set(name, value);
    const at = bare ? { seq: -1 } : {};
    if (name === "TMPDIR" || name === "PATH") distrusts(shown, `sets ${name}`, { ...at, drop: name === "TMPDIR" });
    if (name === ANY_VARIABLE) distrusts(shown, "sets a variable whose name Orchid can't read", at);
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
        distrusts(shown, "may change what a command runs or where the shell is", { drop: true, redefines: true });
      }
      // A link made on the line (`ln -s "$PWD" "$TMPDIR/w"`) isn't there to resolve before it runs. The
      // table's answer (writes.ts): ln makes one, a move may move one, a copy with only no-link options none.
      // A word whose only expansion is $TMPDIR is a path in the temp folder, never an option (a sed script with it is read as written, #634).
      const links = mayLink(name, argsOf(words, dynamic, sources).map((a, k) => tmpdirFilled(sources[k + 1] ?? a.source) ?? a));
      if (links) distrusts(shown, links);
      for (const n of assignedVariables(words, dynamic)) note(n, shown);
      // A prefix (`PATH=./bin mktemp`) sets these for that command, or bare ones before it (noted, and blamed, where they were set).
      for (const n of ["TMPDIR", "PATH"]) if (n in at.env) distrusts(`${n}=${at.env[n]}`, `sets ${n} for \`${shown}\``, { drop: true });
      if ("TMPDIR" in at.env || "PATH" in at.env) note("PATH", shown);
      seq++;
      return undefined;
    },
    (why) => why !== "unknown",
    0,
    undefined,
    (names, at) => {
      for (const n of names) note(n, `${n}=${at.env[n] ?? ""}`, at.env[n], true);
      return undefined;
    },
  );
  if (unsure) distrusts("", "Orchid can't read every part of this line", { redefines: true });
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

/**
 * A word's glob source; given its text only (a word Orchid made, or a caller that kept no source), the
 * text read as written, its globs and variables live and a U+0001 in it (the glob mark) kept as a letter
 * (#648 review: `rm -f "n^A.md"` was judged as `n.md`).
 */
export const sourceOf = (word: { text: string; source?: string }): string => word.source ?? textSource(word.text);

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
  const source = sourceOf(word);
  const head = line?.tmpdirKnown ? headVariable(source) : undefined;
  if (line && head?.name === "TMPDIR" && head.rest !== "" && head.rest !== "/") return { paths: line.ownTmp ? [path.join(line.ownTmp, head.rest)] : [], tmp: "own" };
  if (line && head && line.tmpVars.has(head.name) && PLAIN_REST.test(head.rest)) return { paths: [], tmp: "made" };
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
  const head = line.tmpdirKnown && line.ownTmp ? headVariable(sourceOf(word)) : undefined;
  return head?.name === "TMPDIR" ? path.join(line.ownTmp!, head.rest) : undefined;
}

/** Whether a word names a path by `$TMPDIR` (the refusals that advise it read this). */
export const namesTmpdir = (word: { text: string; source?: string }): boolean => headVariable(sourceOf(word))?.name === "TMPDIR";

/** A refused line split around the write's target, for building the line an advice means (the property test writes each). */
export interface AdvisedLine {
  /** What comes before the writing command. */
  prefix: string;
  /** What comes after it. */
  suffix: string;
  /** The target as the refused line writes it. */
  target: string;
  /** The command the advice moves or drops, as written in `prefix` (default: the prefix's first command). */
  cause?: string;
}
type How = (target: string) => string;
/** The line before the write without the command the advice moves or drops. */
const without = (l: AdvisedLine) => (l.cause !== undefined ? l.prefix.replace(l.cause, "") : l.prefix.replace(/^[^;\n]*(?:;|\n)\s*/, ""));

/**
 * The write places a refusal may advise, each as its words and as the line it means (#634): a refusal
 * never rejects its own advice (test/authority/refusal-advice.test.ts writes each line the way the
 * advice says, the rest of the refused line kept, and runs it through every checker of that mode).
 */
export const ADVICE = {
  /** `"$TMPDIR/<name>"`: the session's own temp folder. */
  tmpName: { say: 'as `"$TMPDIR/<name>"`', write: (how: How, name: string, l: AdvisedLine) => l.prefix + how(`"$TMPDIR/${name}"`) + l.suffix },
  /** A name relative to the worktree. */
  worktreeName: { say: "from your worktree (`sub/<name>`)", write: (how: How, name: string, l: AdvisedLine) => l.prefix + how(`"sub/${name}"`) + l.suffix },
  /** The write joined to the cd before it with &&. */
  joinCd: { say: "join it to that `cd` with &&", write: (how: How, name: string, l: AdvisedLine) => l.prefix.replace(/\s*(?:;|\n)\s*$/, " && ") + how(`"${name}"`) + l.suffix },
  /** A cd whose folder bash works out, its folder written out instead and the write joined to it with &&. */
  cdOut: { say: "write its folder out and join the write to it with && (`cd sub && …`)", write: (how: How, name: string, l: AdvisedLine) => l.prefix.replace(/\bcd (?:"[^"]*\$[^"]*"|[^\s;&|]*\$[^\s;&|]*)/, "cd sub").replace(/\s*(?:;|\n)\s*$/, " && ") + how(`"${name}"`) + l.suffix },
  /** The write alone, its name from the worktree: what else the line did there can't be placed. */
  worktreeAlone: { say: "as a command of its own, from your worktree's top (`sub/<name>`)", write: (how: How, name: string) => how(`"sub/${name}"`) },
  /** The command that makes `$TMPDIR` unknown, run as a command of its own: the write is then left as written. */
  ownCommand: { say: "as its own command; this line's write then runs as written", write: (how: How, _name: string, l: AdvisedLine) => without(l) + how(l.target) + l.suffix },
  /** That command dropped, and the writer (which may itself move or make a link in the temp folder) named from the worktree. */
  dropToWorktree: { say: "from this line, and write to `sub/<name>` instead", write: (how: How, name: string, l: AdvisedLine) => without(l) + how(`"sub/${name}"`) + l.suffix },
  /** The command that makes `$TMPDIR` unknown, dropped from the line: the write is then left as written. */
  dropCommand: { say: "from this line; its write then runs as written", write: (how: How, _name: string, l: AdvisedLine) => without(l) + how(l.target) + l.suffix },
} as const;

export type AdviceKey = keyof typeof ADVICE;

/** The first thing in a glob source bash works out when the line runs (a variable, a substitution, a glob), as written. */
export function firstExpansion(source: string): string {
  const m = /(?:^|[^\u0001])(\$\{[^}]*\}|\$\([^)]*\)?|\$\w+|\$.|`[^`]*`?|[*?[{])/.exec(source);
  return m?.[1] ?? source;
}

/** Where the shell is before a write, as far as a refusal needs it: the last cd and the word of it bash works out, if any. */
export interface CdBefore {
  shown: string;
  expands?: string;
  /** It goes into `$TMPDIR`, or into a folder under where an earlier one did. */
  viaTmp?: boolean;
}

/**
 * Why Orchid can't place a write's target, and what runs instead (#634: a refusal names the real cause
 * and advises only what runs when followed). `writer`: the target is the writing program's own word (cp,
 * mv, rm), and `tmpOk`, that program can write into the temp folder (writesIntoTmp); `self`: the command
 * that makes `$TMPDIR` unknown is the writer. `dirKnown`: the folder the shell is in is known; `cd`: the
 * last cd before the write. The text starts with a space.
 */
export function unknownTarget(word: { text: string; source?: string }, line: LineTargets, o: { seq: number; dirKnown: boolean; self: boolean; writer?: boolean; tmpOk?: boolean; cd?: CdBefore }): string {
  const source = sourceOf(word);
  const m = VARIABLE.exec(source);
  const tmpdir = m !== null && (m[1] ?? m[2]) === "TMPDIR";
  // A command after the write is its cause only for a word naming `$TMPDIR` (main's rule reads the whole line); otherwise only for the temp-folder advice.
  const d = line.distrust && (tmpdir || line.distrust.seq <= o.seq) ? line.distrust : undefined;
  const noTmp = line.distrust !== undefined;
  const shown = `\`${word.text}\``;
  const cause = d && (d.command ? `\`${d.command}\` ${d.why}` : d.why);
  const tmpOk = o.tmpOk ?? true;
  // Where nothing after a command is placed, only dropping it helps.
  if (d?.redefines) return d.command ? ` On this line ${cause}, so Orchid can't place what it writes. Drop \`${d.command}\` ${tmpdir && !tmpOk ? ADVICE.dropToWorktree.say : ADVICE.dropCommand.say}.` : ` ${cause}, so Orchid can't place what it writes. Write each part out plainly.`;
  // The temp folder is advised where nothing stops Orchid trusting it, or where only this writer's own word does.
  const tmp = tmpOk && (!noTmp || (o.self && Boolean(o.writer)));
  // After a cd Orchid can't place, a writer's other words (its sources) are as unplaced as its target: only a redirect is advised the temp folder there.
  const tmpAfterCd = tmp && !o.writer;
  const orTmp = tmpAfterCd ? `, or name it ${ADVICE.tmpName.say}` : "";
  if (tmpdir) {
    if (d) {
      // The writer itself may make or move a link in the temp folder (mv, cp -r, ln): only a name from the worktree runs.
      const fix = !tmpOk ? `Name the file ${ADVICE.worktreeName.say}.` : d.drop && d.command ? `Drop \`${d.command}\` ${ADVICE.dropCommand.say}.` : o.self || !d.command ? (o.writer ? `Name the file ${ADVICE.tmpName.say}, or ` : "Name the file ") + `${ADVICE.worktreeName.say}.` : `Run \`${d.command}\` ${ADVICE.ownCommand.say}, or name the file ${ADVICE.worktreeName.say}.`;
      return ` On this line Orchid can't trust \`$TMPDIR\`: ${cause}. ${fix}`;
    }
    const rest = source.slice(m[0].length);
    if (mayExpand(rest)) return ` \`${firstExpansion(rest)}\` in ${shown} is known only when the line runs. Write the name out, ${ADVICE.tmpName.say.replace(/^as /, "as ")}.`;
    if (globUnescape(rest).split("/").includes("..")) return ` \`..\` in ${shown} leaves your temp folder. Write the name out without it, ${ADVICE.tmpName.say}.`;
    if (globUnescape(rest) === "" || globUnescape(rest) === "/") return ` ${shown} is your temp folder itself. Name a file in it, ${ADVICE.tmpName.say}.`;
    if (!tmpOk) return ` ${shown} is in your temp folder, where this command may move or make a link. Name it ${ADVICE.worktreeName.say}.`;
    return ` ${shown} leads out of your temp folder through a link (or Orchid can't find that folder). Name a file no link leads out of, ${ADVICE.tmpName.say}.`;
  }
  if (!o.dirKnown && o.cd?.viaTmp && line.distrust) {
    const fix = line.distrust.drop ? `Drop \`${line.distrust.command}\` ${ADVICE.dropCommand.say}.` : o.self || !line.distrust.command ? `Name it ${ADVICE.worktreeAlone.say}.` : `Run \`${line.distrust.command}\` ${ADVICE.ownCommand.say}, or name it ${ADVICE.worktreeAlone.say}.`;
    return ` On this line Orchid can't trust \`$TMPDIR\`: ${line.distrust.command ? `\`${line.distrust.command}\` ${line.distrust.why}` : line.distrust.why}, so it can't tell where \`${o.cd.shown}\` goes. ${fix}`;
  }
  if (mayExpand(source)) {
    const places = [...(o.dirKnown ? [ADVICE.worktreeName.say] : []), ...(tmp ? [ADVICE.tmpName.say] : [])];
    return ` \`${firstExpansion(source)}\` in ${shown} is known only when the line runs. ${places.length ? `Write the name out: ${places.join(", or ")}.` : `Name it ${ADVICE.worktreeAlone.say}.`}`;
  }
  if (!o.dirKnown) {
    if (o.cd?.expands) return ` Orchid can't tell where \`${o.cd.shown}\` goes: \`${o.cd.expands}\` is known only when the line runs. To run it, ${ADVICE.cdOut.say}${orTmp}.`;
    if (o.cd) return ` A \`cd\` before it (\`${o.cd.shown}\`) may fail, and the shell then stays where it was. To run it, ${ADVICE.joinCd.say}${orTmp}.`;
    return ` Orchid can't tell which folder the shell is in here. Name it ${tmpAfterCd ? `${ADVICE.tmpName.say}, or ` : ""}${ADVICE.worktreeAlone.say}.`;
  }
  return ` Name it ${ADVICE.worktreeName.say}${orTmp}.`;
}
