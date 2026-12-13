import { lstatSync } from "node:fs";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { braceWords, globEscape, globUnescape, mayExpand, unmarked } from "../shell/glob.js";
import { lineTargets, sourceOf, writeTarget, type LineTargets } from "../shell/write-target.js";
import { expandPath, UNKNOWN, walkCommands, type Where } from "../shell/walk.js";
import { readOnlyProblem } from "../supervisor/readonly.js";
import { linkText, pathKey, real, spellings, UnresolvablePath } from "./real-path.js";
import { inPlaceEdit, programWrites, SCRIPTED, WRITERS, type Arg, type LinkMade, type Written } from "./writes.js";

/**
 * THE RULE for a line that changes the disk it is judged by (#226 round 15, #317 class 1). The
 * hook's disk rule (bash.ts landedProblem, folderNow), its glob expansion (expandWord) and real()
 * read the disk when the line is checked. A command on the same line runs before the one judged
 * and may make the file, folder or link the judgment read as absent: `cp a.md src/settings.json &&
 * cp src/* .claude` copied a settings file the check never saw, and `ln -s .claude y && cp
 * settings.json y` wrote through a link that was not there yet. That is no race; it happens every time.
 *
 * So the line is read twice. First every command's effect on the disk is collected: the names it
 * may write, by the one table of writes (writes.ts) plus mkdir and touch, a redirect's target, and
 * which of those may be links (the table's mark, writes.ts Written.link: ln; cp, mv and rsync with an
 * option off NO_LINK_OPTIONS; mv moving one; any of them under find -exec); a command whose names Orchid can't
 * tell (cd, any program it doesn't read, a shell running a file, an archive it extracts) may change
 * anything. Then each command is judged with a view of what the OTHER commands of the line may do,
 * before or after it, since a pipeline's parts and a loop's body run in any order:
 *
 * - `disturbed(p)`: another command may write p, something under it or a folder above it. Then
 *   every judgment of p that read the disk falls back to the one that doesn't: a glob is judged by
 *   its pattern, a copy's target both as its name and as `<target>/<name>`, and a path both where
 *   its links lead now and as written (links are no proof of safety).
 *   `relinked(p)` is the same less what mkdir and touch only make (round 16): they make no link and
 *   put nothing under a name, so a path is judged as written past its links only where it holds.
 * - `linked`: another command may make a link at p or a folder above it (for a whole tree,
 *   under it too). No judgment can follow a link that is not there yet, so the write is refused. A
 *   read is judged where the link leads when ln's target is written out (`through`, round 16). A cp
 *   or rsync whose every option is on the allowlist of options that make no link (writes.ts
 *   NO_LINK_OPTIONS) makes none, and a mv with only such options makes none when it moves plain files
 *   (round 17: `cp -s` links a plain file, so "plain sources" alone proves nothing).
 *
 * What a command whose names Orchid can't tell (npm, make, python, a script) does NOT count as: a
 * link maker. Its effect is `anywhere` (it disturbs every path), never `linksAnywhere`, so `python3 -c
 * 'os.symlink(".claude", "d")'; cp evil d/settings.json` is not refused here. That is no worse than
 * the same program writing .claude/settings.json itself, which no line rule can see either; the OS
 * sandbox is the control for both (#337, round 16 F-1). Only a line Orchid can't read at all is read
 * as making links anywhere.
 *
 * Every one of these is asked of every spelling of p (round 19): as written, and after each link on
 * disk is followed (real-path.ts spellings), and each command's own names are recorded under every
 * spelling too. Asked of the text alone, a link already on disk led around them: with `rr -> r`
 * there, `ln -s .claude r && cp evil rr/settings.json` asked about rr, and real() then followed rr to
 * the r not yet made. DiskView.at is the only way to ask (its raw questions are private).
 *
 * Both checkers use this: the hook (bash.ts) for every write and the callback
 * (src/supervisor/permissions.ts) for its redirects and its reads.
 */

/** A path a command may write: its absolute segments, as written (`..` kept) and normalised. */
interface Name {
  raw: string[];
  norm: string[];
  /** A glob, cut at its first pattern part: anything under it too. */
  broad: boolean;
}

/** A link a command may make: its name, and where it leads when Orchid can tell (ln with a target written out). */
interface Link {
  name: Name;
  /** The link's path, absolute, and the path it leads to (linkTarget): a read through it is judged there too (round 16). */
  at?: string;
  to?: string;
  /** The folder a relative target is read from, as written (round 20): where the line may change it, `to` is unknown. */
  from?: string;
  /** A hard link's source, whose text a relocated link carries (round 20): where the line may change it, `to` is unknown. */
  of?: string;
}

/** What one command (or redirect) may do to the disk. */
interface Effect {
  /** Names Orchid can't tell: it may change anything. */
  anywhere: boolean;
  names: Name[];
  /** A link maker whose names Orchid can't tell: a link may be anywhere. */
  linksAnywhere: boolean;
  links: Link[];
  /** Names it only makes (mkdir, touch): never a link, and nothing under them changes. */
  makes?: boolean;
  /**
   * A mv whose options are all on NO_LINK_OPTIONS makes a link only by moving one (rounds 16, 17): when
   * every source is a plain file now, these are the sources, and `links` count only where another
   * command of the line may change one.
   */
  linksIfChanged?: Name[];
  /** Every link it may make is an in-place edit's backup (writes.ts backups): only a command BEFORE it can make a source a link (cut review 2). */
  backupOnly?: boolean;
}

/** Where a read through a link another command of the line makes leads; undefined: one Orchid can't follow. */
export type Way = { path: string; whole: boolean } | undefined;

/** The raw questions, each about ONE spelling of a path. Private to this module: only DiskView.at asks them. */
interface Raw {
  /** Another command may write `abs`, something under it or a folder above it. */
  disturbed(abs: string): boolean;
  /**
   * Another command may change where `abs` leads, or what is under it (round 16): `disturbed`, less a
   * folder or empty file mkdir or touch only makes, which is no link and holds nothing new.
   */
  relinked(abs: string): boolean;
  /**
   * For a read (round 16): where `abs` leads through each link another command may make at it or
   * above it (`tree`: or under it), or undefined for a link Orchid can't follow. Empty: none.
   * `whole`: the link lies under `abs`, so everything at its target is read.
   */
  through(abs: string, tree: boolean): Way[];
}

/** What the line may do to one path, on every route the OS may take to it (DiskView.at). */
export interface PathOnLine {
  /** The path's spellings: as written first, then after each link on disk (real-path.ts spellings). */
  spellings: string[];
  /** Another command may write it, something under it or a folder above it, on any spelling. */
  disturbed: boolean;
  /**
   * Another command may change where it leads or what is under it, on any spelling (round 16): less
   * what mkdir and touch only make. Where this holds, every spelling is judged as written too.
   */
  relinked: boolean;
  /** Another command may make a link at it or a folder above it (`tree`: or under it), on any spelling. A write there is refused. */
  linked: boolean;
  /** For a read: where each such link leads (round 16), or undefined for one Orchid can't follow. */
  through: Way[];
}

const CALM: PathOnLine = { spellings: [], disturbed: false, relinked: false, linked: false, through: [] };

/**
 * What the other commands of the line may do, for judging one command. THE one entry point for every
 * link question about a path (#317 class 1, round 19): `at(path)`. It asks each question of every
 * spelling of the path, as written and after each link on disk, so a link already there that leads
 * to a name the line makes (`rr -> r`, then `ln -s .claude r && cp evil rr/settings.json`) is on the
 * route. The raw per-spelling questions are a private field: no code outside this module can ask one
 * of a path as written alone (test/authority/line-disk-entry.test.ts guards the names too).
 */
export class DiskView {
  readonly #raw: Raw | undefined;
  /** The other commands of the line that may change the disk, as written, for a refusal to name. */
  readonly changers: string[];

  constructor(raw: Raw | undefined, changers: string[]) {
    this.#raw = raw;
    this.changers = changers;
  }

  /** Every link question for `abs` (an absolute path, `..` kept, or UNKNOWN), on every route to it. `tree`: a folder taken whole. */
  at(abs: string, tree = false): PathOnLine {
    const raw = this.#raw;
    if (raw === undefined) return { ...CALM, spellings: [abs] };
    const all = abs === UNKNOWN ? [abs] : spellings(abs);
    const through = all.flatMap((s) => raw.through(s, tree));
    return {
      spellings: all,
      disturbed: all.some((s) => raw.disturbed(s)),
      relinked: all.some((s) => raw.relinked(s)),
      linked: through.length > 0,
      through,
    };
  }
}

/** Nothing else on the line changes the disk. */
export const STEADY = new DiskView(undefined, []);

const NONE: Effect = { anywhere: false, names: [], linksAnywhere: false, links: [] };
const ANYWHERE: Effect = { anywhere: true, names: [], linksAnywhere: false, links: [] };

/** Wrappers: the walk visits the command they run on its own; the wrapper itself writes nothing. */
const WRAPPERS = new Set(["env", "xargs", "flock", "watch", "command", "builtin", "exec", "nohup", "noglob", "stdbuf", "ionice", "sudo", "doas", "nice", "timeout", "time", "eval", "orchid"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su"]);
/** Builtins and words that write no file. cd is not one: where it leads is read from the disk (the brief of round 15). */
const QUIET = new Set(["test", "[", "[[", ":", "((", "true", "false", "exit", "return", "break", "continue", "shift", "wait", "sleep", "read", "export", "unset", "declare", "typeset", "local", "readonly", "set", "shopt", "let", "printf", "echo", "pwd", "type", "hash", "date", "whoami", "id", "uname"]);
/** Programs whose written names the table gives, but which may extract or make other names too (a script's, writes.ts SCRIPTED). */
const NAMES_UNKNOWN = new Set(["tar", "gtar", "bsdtar", "patch", ...SCRIPTED]);
const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
const DEVICES = /^\/dev\/(null|stdout|stderr)$/;

/** A path's segments, compared as the file system compares names. */
const segs = (p: string) => p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".").map((s) => pathKey(s));

/**
 * The Names of one absolute path: one per spelling (round 19), as written and after each link on disk,
 * so a write to `rr/x` with `rr -> r` there counts as one to `r/x` for every other command of the line.
 * `spelled` false: as written only (a link with its target, whose spellings madeLinks adds with where each leads).
 */
function namesAt(p: string, broad: boolean, spelled = true): Name[] {
  return (spelled ? spellings(p) : [p]).map((s) => ({ raw: segs(s), norm: segs(path.resolve(s)), broad }));
}

/** The Names for a word written from `dir`, or undefined when Orchid can't place it. */
function nameOf(word: Arg, dir: string, spelled = true): Name[] | undefined {
  if (word.made || dir === UNKNOWN) return undefined;
  if (!mayExpand(word.source)) {
    const p = expandPath(dir, word.text);
    return p === UNKNOWN ? undefined : namesAt(p, false, spelled);
  }
  if (unmarked(word.source, "$`") >= 0) return undefined;
  const alts = braceWords(word.source);
  if (alts === undefined) return undefined;
  const out: Name[] = [];
  for (const alt of alts) {
    // Cut at the first part bash may rewrite: the name is that folder, and anything under it.
    const parts = alt.split("/");
    const k = parts.findIndex((p) => mayExpand(p));
    if (k === 0 && !alt.startsWith("/")) {
      if (/^~/.test(alt)) return undefined;
      out.push(...namesAt(dir, true, spelled));
      continue;
    }
    const prefix = globUnescape(parts.slice(0, k < 0 ? parts.length : k).join("/")) || "/";
    const p = expandPath(dir, prefix);
    if (p === UNKNOWN) return undefined;
    out.push(...namesAt(p, k >= 0, spelled));
  }
  return out;
}

/** The words of a command as the table reads them: a word Orchid made (xargs' input) may be any name. */
export function argsOf(words: string[], dynamic: boolean[], sources: string[], singles: boolean[] = [], at?: Where): Arg[] {
  return words.slice(1).map((text, k) => {
    const source = sources[k + 1] ?? sourceOf({ text });
    return dynamic[k + 1] && !mayExpand(source) ? { text, source: "*", made: true } : { text, source, ...(singles[k + 1] ? { single: true } : {}), ...(at && !at.ran && source.startsWith("~") ? { homeSure: true } : {}) };
  });
}

/** Whether a command may change the disk, and where: THE one answer both checkers use. */
export function diskEffect(words: string[], dir: string, dynamic: boolean[] = [], sources: string[] = words, singles: boolean[] = [], at?: Where): Effect {
  const name = commandName(words[0] ?? "");
  if (name === "" || WRAPPERS.has(name) || QUIET.has(name)) return NONE;
  // `sh -c '...'`: the walk visits the script's commands. A shell running a file runs what Orchid can't see.
  if (SHELLS.has(name)) return !sources.slice(1).some((x) => mayExpand(x)) && words.slice(1).some((w) => /^-[a-z]*c[a-z]*$/.test(w)) ? NONE : ANYWHERE;
  if (readOnlyProblem([name, ...words.slice(1)], sources) === undefined) return NONE;
  const args = argsOf(words, dynamic, sources, singles, at);
  let written: Written[];
  // Every word that may be a name: one bash may turn into an option counts as a name too.
  const makes = name === "mkdir" || name === "touch";
  if (makes) written = args.filter((a) => a.made || mayExpand(a.source) || !a.text.startsWith("-"));
  else if (Object.hasOwn(WRITERS, name) && !NAMES_UNKNOWN.has(name)) {
    const w = programWrites(name, args);
    // An in-place edit whose writes Orchid can't read may move a link to a backup name it can't read either (cut review 2: `sed -i'sub/*'`, `-f`).
    if (typeof w === "string") return inPlaceEdit(name, args) ? { ...ANYWHERE, linksAnywhere: true } : ANYWHERE;
    written = w;
  } else {
    // A program the table reads only in part (perl -i.bak): its script may write anywhere; a backup moves a link only where the file edited is one.
    const w = Object.hasOwn(WRITERS, name) ? programWrites(name, args) : [];
    if (typeof w === "string") return inPlaceEdit(name, args) ? { ...ANYWHERE, linksAnywhere: true } : ANYWHERE;
    const marked = w.filter((x) => x.link);
    if (!marked.length) return ANYWHERE;
    const moved = [...new Set(marked.flatMap((x) => x.link!.ifMoved ?? []))];
    const plain = marked.every((x) => x.link!.backup) && moved.every((src) => plainFile(src, dir));
    return plain ? { ...ANYWHERE, linksAnywhere: true, linksIfChanged: moved.flatMap((src) => nameOf(src, dir) ?? []), backupOnly: true } : { ...ANYWHERE, linksAnywhere: true };
  }
  // Written from a folder Orchid can't place (find -execdir): any name, and a link anywhere if it makes one.
  if (written.some((w) => w.unplaced)) return { ...ANYWHERE, linksAnywhere: written.some((w) => w.link !== undefined) };
  const names: Name[] = [];
  const links: Link[] = [];
  for (const a of written) {
    const found = nameOf(a, dir);
    if (found === undefined) return a.link ? { ...ANYWHERE, linksAnywhere: true } : ANYWHERE;
    // A folder another's contents land in (`cp -R dist/. out/`) changes under it: anything there, as a glob's names.
    const n = a.contents ? found.map((x) => ({ ...x, broad: true })) : found;
    names.push(...n);
    // Whether a link may be made here is the table's answer (writes.ts Written.link, round 20), never the program's name.
    if (a.link) links.push(...(a.link.target ? madeLinks(a, a.link.target, dir) : n.map((name) => ({ name }))));
  }
  // A mv with only options that make no link makes one only by moving one (round 16: `mv a.md b.md && cp b.md
  // c.md` reads no link). A source that is a plain file now is no link unless another command of the
  // line may change it, which the line decides (LineDisk).
  const marked = written.filter((w) => w.link);
  const moved = marked.every((w) => w.link!.ifMoved) ? [...new Set(marked.flatMap((w) => w.link!.ifMoved!))] : [];
  const plain = moved.length > 0 && moved.every((src) => plainFile(src, dir));
  const sourceNames = plain ? moved.flatMap((src) => nameOf(src, dir) ?? []) : [];
  return { anywhere: false, names, linksAnywhere: false, links, ...(makes ? { makes } : {}), ...(plain ? { linksIfChanged: sourceNames } : {}), ...(plain && marked.every((w) => w.link!.backup) ? { backupOnly: true } : {}) };
}

/**
 * The links made at a name whose target the table read (ln, round 16: `ln -s dist d && ls d` reads
 * dist): one under every spelling of the name (round 19), each leading where linkTarget places it.
 * Only names Orchid can place one by one: a glob or brace name is a link that leads where it can't tell.
 */
function madeLinks(w: Written, target: NonNullable<LinkMade["target"]>, dir: string): Link[] {
  const one = nameOf(w, dir, false) ?? [];
  const at = w.made || mayExpand(w.source) ? UNKNOWN : expandPath(dir, w.text);
  // A hard link to a symbolic link is that link again, here (round 20): its text is read from THIS folder.
  const moved = target.from === "relocate" && at !== UNKNOWN ? relocated(target.source, dir) : undefined;
  const source = moved ?? target.source;
  const from = at === UNKNOWN ? UNKNOWN : target.from === "link" || moved !== undefined ? path.dirname(at) : dir;
  const to = one.length === 1 && moved !== null ? linkTarget(from, source) : UNKNOWN;
  if (to === UNKNOWN) return (nameOf(w, dir) ?? []).map((name) => ({ name }));
  // `of`: the source a relocated link's text was read from, which the line may change too (LineDisk).
  const of = target.from === "relocate" ? expandPath(dir, target.source.text) : undefined;
  return spellings(at).map((s) => ({ name: namesAt(s, false, false)[0]!, at: s, to, from, ...(of !== undefined && of !== UNKNOWN ? { of } : {}) }));
}

/**
 * For a hard link without -L: the text of the source when it is a symbolic link on disk now (as a word
 * written out, for linkTarget to place from the new folder), undefined when it is no link, null when
 * Orchid can't tell.
 */
function relocated(source: Arg, dir: string): Arg | undefined | null {
  const p = source.made || mayExpand(source.source) ? UNKNOWN : expandPath(dir, source.text);
  if (p === UNKNOWN) return null;
  const text = linkText(p);
  if (text === undefined) return undefined;
  // The link's text is what the OS reads, letter for letter: no `~` or `$` in it is expanded, so one Orchid would read otherwise is unknown.
  // On Windows `\` is a separator; elsewhere a letter of the name, which bash would read as an escape.
  return (process.platform === "win32" ? /[~$*?[{]/ : /[~$*?[{\\]/).test(text) ? null : { text, source: text };
}

/**
 * THE one place a link the line makes is given a target (#317 class 1, round 20). The OS reads a
 * relative target from the REAL folder (`from`: the link's own folder for a symbolic link, where ln runs
 * for -r and a hard link), after every link above it on disk, not from the folder as written: with `o
 * -> sub/deeper` there, `ln -s ../../fh o/k` leads to sub/deeper/../../fh, not o/../../fh. So `from` is
 * placed by real() and the target joined to it as written, `..` kept for real() to walk. UNKNOWN where
 * Orchid can't tell; where the line itself may change `from`, LineDisk makes it unknown too.
 */
function linkTarget(from: string, source: Arg): string {
  if (source.made || mayExpand(source.source) || from === UNKNOWN) return UNKNOWN;
  let base: string;
  try {
    base = real(from);
  } catch (e) {
    if (e instanceof UnresolvablePath) return UNKNOWN;
    throw e;
  }
  const to = expandPath(base, source.text);
  // Absolute, or `~`: the target as it is.
  if (to === UNKNOWN || /^~/.test(source.text) || path.isAbsolute(source.text)) return to;
  // `base` is real, no link in it, so its own `..` are text: `sub/deeper` + `../../fh` is fh. Past the first
  // name the target gives, a `..` is kept: that name may be a link on disk. Split at this host's separators
  // only: on Linux and macOS `..\\x` is one name, on Windows two (round 20, #317 class 4).
  const parts = source.text.split(process.platform === "win32" ? /[\\/]+/ : /\/+/);
  let k = 0;
  let folder = base;
  for (; k < parts.length && (parts[k] === ".." || parts[k] === "." || parts[k] === ""); k++) if (parts[k] === "..") folder = path.dirname(folder);
  return k === parts.length ? folder : (folder.endsWith(path.sep) ? folder : folder + path.sep) + parts.slice(k).join(path.sep);
}

/** Whether a source word names a plain file now, no link and no folder: one bash leaves as written, placed. */
export function plainFile(word: Arg, dir: string): boolean {
  if (word.made || mayExpand(word.source) || dir === UNKNOWN) return false;
  const p = expandPath(dir, word.text);
  if (p === UNKNOWN) return false;
  try {
    const st = lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * A redirect's effect: the file it writes (never a link: bash writes through one that is there). A word
 * holding a variable is read by the one write-target reader (#634): where it says one path, that path.
 */
function redirectEffect(op: string, target: { text: string; source?: string }, dir: string, line: LineTargets): Effect {
  if (!WRITE_OPS.has(op) || DEVICES.test(target.text)) return NONE;
  const source = sourceOf(target);
  const t = mayExpand(source) ? writeTarget(target, dir, line) : undefined;
  const n = nameOf(t?.paths.length === 1 ? { text: t.paths[0]!, source: globEscape(t.paths[0]!) } : { text: target.text, source }, dir);
  return n === undefined ? ANYWHERE : { ...NONE, names: n };
}

/** Whether one name is the other or lies under it (segment by segment); `either`: in both directions. */
function under(inner: string[], outer: string[]): boolean {
  return outer.length <= inner.length && outer.every((s, i) => s === inner[i]);
}

function sameName(a: Name, b: Name): boolean {
  const eq = (x: string[], y: string[]) => x.length === y.length && x.every((s, i) => s === y[i]);
  return eq(a.raw, b.raw) || eq(a.norm, b.norm);
}

function related(a: Name, b: Name, either: boolean): boolean {
  const forms = (n: Name) => [n.raw, n.norm];
  return forms(a).some((x) => forms(b).some((y) => under(x, y) || (either && under(y, x))));
}

/**
 * The line read once for what each command may do to the disk. `view()` gives a tracker: call it
 * for each visit and redirect of a walk of the same line, in order, to get the view for that command.
 */
export class LineDisk {
  /** Per event of the walk (a visit or a redirect): its command's number and effect. */
  private readonly events: { group: number; effect: Effect; text: string }[] = [];

  constructor(command: string, cwd: string, options: { cdpath?: boolean } = {}) {
    let group = -1;
    let last: Where | undefined;
    const add = (effect: Effect, at: Where | undefined, text: string) => {
      // Every view of one command (`env cp ...` and `cp ...`) shares its Where: one command.
      if (at === undefined || at !== last) group++;
      last = at;
      this.events.push({ group, effect, text });
    };
    try {
      const line = lineTargets(command, cwd);
      walkCommands<true>(
        command,
        cwd,
        (words, at, _depth, dynamic, _patterns, sources, singles) => {
          add(diskEffect(words, at.dir, dynamic, sources, singles, at), at, words.join(" ").slice(0, 80));
          return undefined;
        },
        () => undefined as unknown as true,
        0,
        (r, at) => {
          add(redirectEffect(r.op, { text: r.target.text, source: r.target.source }, at.dir, line), undefined, `${r.op} ${r.target.text}`);
          return undefined;
        },
        undefined,
        options,
      );
    } catch {
      // A line the walk can't read: everything may change (the checkers refuse it anyway).
      this.events.push({ group: -2, effect: { ...ANYWHERE, linksAnywhere: true }, text: "" });
    }
    // A link's relative target is read from a folder (linkTarget) the line itself may change (round 20):
    // another link made at or above it, or a write there, on any spelling. Then where it leads is unknown.
    for (const e of this.events) {
      if (!e.effect.links.some((l) => l.from !== undefined)) continue;
      const links = e.effect.links.map((l): Link => {
        if (l.from === undefined || l.to === undefined) return l;
        const from = [l.from, ...(l.of === undefined ? [] : [l.of])].flatMap(spellings).map((s): Name => ({ raw: segs(s), norm: segs(path.resolve(s)), broad: false }));
        const moved = this.events.some(
          (o) => o !== e && (o.effect.linksAnywhere || o.effect.links.some((m) => from.some((f) => related(f, m.name, false))) || (o.group !== e.group && !o.effect.makes && o.effect.names.some((m) => from.some((f) => related(f, m, false))))),
        );
        return moved ? { name: l.name } : l;
      });
      e.effect = { ...e.effect, links };
    }
    // A copy of plain files makes links only where another command may change a source first.
    // A backup is made when its edit runs: only a command before it counts, unless the line may run commands again (a loop, a function).
    const repeats = /\b(?:for|while|until|select|function)\b|\(\s*\)/.test(command);
    for (const [k, e] of this.events.entries()) {
      const sources = e.effect.linksIfChanged;
      if (!sources) continue;
      const changed = this.events.some((o, j) => o.group !== e.group && (!e.effect.backupOnly || repeats || j < k) && (o.effect.anywhere || o.effect.names.some((m) => sources.some((n) => related(n, m, true)))));
      if (!changed) e.effect = { ...e.effect, links: [], linksAnywhere: false };
    }
  }

  /** Whether any command on the line may change the disk. */
  get changes(): boolean {
    return this.events.some((e) => e.effect.anywhere || e.effect.names.length > 0);
  }

  /** The view of the line from one command: what the others may do. */
  private others(group: number): DiskView {
    const effects = this.events.filter((e) => e.group !== group).map((e) => e.effect);
    if (!effects.some((e) => e.anywhere || e.names.length || e.linksAnywhere)) return STEADY;
    const name = (abs: string): Name | undefined => (abs === UNKNOWN ? undefined : { raw: segs(abs), norm: segs(path.resolve(abs)), broad: false });
    const through = (abs: string, tree: boolean) => {
      const n = name(abs);
      const out: Way[] = [];
      for (const e of effects) {
        if (e.linksAnywhere) out.push(undefined);
        for (const l of e.links) {
          if (n !== undefined && !related(n, l.name, tree || l.name.broad)) continue;
          // A glob's or a folder's contents are under the folder, never the folder itself: read alone, it is no link.
          if (n !== undefined && l.name.broad && !tree && sameName(n, l.name)) continue;
          if (n === undefined || l.at === undefined || l.to === undefined) {
            out.push(undefined);
            continue;
          }
          // Through it (`d/x` with d a link to dist is dist/x), or, for a link under a folder read whole, all of its target.
          const rel = path.relative(path.resolve(l.at), path.resolve(abs));
          // Joined as written (round 20): path.join would read a `..` in the target as text, where the OS follows the links on its way.
          if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) out.push({ path: rel === "" ? l.to : l.to + path.sep + rel, whole: false });
          else if (tree || l.name.broad) out.push({ path: l.to, whole: true });
          else out.push(undefined);
        }
      }
      return out;
    };
    const raw: Raw = {
      disturbed: (abs) => {
        const n = name(abs);
        return n === undefined || effects.some((e) => e.anywhere || e.names.some((m) => related(n, m, true)));
      },
      relinked: (abs) => {
        const n = name(abs);
        // mkdir and touch make a folder or an empty file, or leave one there as it is: no link, nothing new under it.
        return n === undefined || effects.some((e) => e.anywhere || (!e.makes && e.names.some((m) => related(n, m, true))));
      },
      through,
    };
    return new DiskView(raw, [...new Set(this.events.filter((e) => e.group !== group && (e.effect.anywhere || e.effect.names.length > 0)).map((e) => e.text).filter((t) => t !== ""))]);
  }

  /** The view from every command at once (a checker that does not walk the line event by event). */
  any(): DiskView {
    return this.others(Number.NaN);
  }

  /** A tracker for a walk of the same line: `visit(at)` and `redirect()` in walk order. */
  tracker(): { visit: (at: Where) => DiskView; redirect: () => DiskView } {
    let k = 0;
    const next = () => {
      const e = this.events[k++];
      // Past the events read (which a walk of the same line never is): the conservative view.
      return e === undefined ? this.any() : this.others(e.group);
    };
    return { visit: () => next(), redirect: () => next() };
  }
}

/** A glob source's folder before its first part bash may rewrite, as plain text (`/r/src/*.ts` is /r/src). */
export function globBase(source: string): string {
  const parts = source.split("/");
  const k = parts.findIndex((p) => mayExpand(p));
  return k < 0 ? globUnescape(source) : globUnescape(parts.slice(0, k).join("/")) || "/";
}
