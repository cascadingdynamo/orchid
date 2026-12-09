import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { braceWords, globUnescape, mayExpand, unmarked } from "../shell/glob.js";
import { mayHave } from "../shell/options.js";
import { expandPath, UNKNOWN, walkCommands, type Where } from "../shell/walk.js";
import { readOnlyProblem } from "../supervisor/readonly.js";
import { pathKey } from "./real-path.js";
import { programWrites, WRITERS, type Arg } from "./writes.js";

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
 * which of those may be links (ln, mv, rsync, cp copying links); a command whose names Orchid can't
 * tell (cd, any program it doesn't read, a shell running a file, an archive it extracts) may change
 * anything. Then each command is judged with a view of what the OTHER commands of the line may do,
 * before or after it, since a pipeline's parts and a loop's body run in any order:
 *
 * - `disturbed(p)`: another command may write p, something under it or a folder above it. Then
 *   every judgment of p that read the disk falls back to the one that doesn't: a glob is judged by
 *   its pattern, a copy's target both as its name and as `<target>/<name>`, and a path both where
 *   its links lead now and as written (links are no proof of safety).
 * - `linkedAt(p)`: another command may make a link at p or a folder above it (for a whole tree,
 *   under it too). No judgment can follow a link that is not there yet, so the write is refused.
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

/** What one command (or redirect) may do to the disk. */
interface Effect {
  /** Names Orchid can't tell: it may change anything. */
  anywhere: boolean;
  names: Name[];
  /** A link maker whose names Orchid can't tell: a link may be anywhere. */
  linksAnywhere: boolean;
  links: Name[];
}

/** What the other commands of the line may do, for judging one command. */
export interface DiskView {
  /** Another command may write `abs`, something under it or a folder above it. */
  disturbed(abs: string): boolean;
  /** Another command may make a link at `abs` or a folder above it (`tree`: or under it). */
  linkedAt(abs: string, tree?: boolean): boolean;
}

/** Nothing else on the line changes the disk. */
export const STEADY: DiskView = { disturbed: () => false, linkedAt: () => false };

const NONE: Effect = { anywhere: false, names: [], linksAnywhere: false, links: [] };
const ANYWHERE: Effect = { anywhere: true, names: [], linksAnywhere: false, links: [] };

/** Wrappers: the walk visits the command they run on its own; the wrapper itself writes nothing. */
const WRAPPERS = new Set(["env", "xargs", "flock", "watch", "command", "builtin", "exec", "nohup", "noglob", "stdbuf", "ionice", "sudo", "doas", "nice", "timeout", "time", "eval", "orchid"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su"]);
/** Builtins and words that write no file. cd is not one: where it leads is read from the disk (the brief of round 15). */
const QUIET = new Set(["test", "[", "[[", ":", "((", "true", "false", "exit", "return", "break", "continue", "shift", "wait", "sleep", "read", "export", "unset", "declare", "typeset", "local", "readonly", "set", "shopt", "let", "printf", "echo", "pwd", "type", "hash", "date", "whoami", "id", "uname"]);
/** Programs whose written names the table gives, but which may extract or make other names too. */
const NAMES_UNKNOWN = new Set(["tar", "gtar", "bsdtar", "patch"]);
/** cp options that copy a link as a link (or make one). */
const CP_LINKS = ["-s", "--symbolic-link", "-d", "-P", "--no-dereference", "-a", "--archive", "-r", "-R", "--recursive", "--preserve"];
const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
const DEVICES = /^\/dev\/(null|stdout|stderr)$/;

/** A path's segments, compared as the file system compares names. */
const segs = (p: string) => p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".").map(pathKey);

/** The Name for a word written from `dir`, or undefined when Orchid can't place it. */
function nameOf(word: Arg, dir: string): Name[] | undefined {
  if (word.made || dir === UNKNOWN) return undefined;
  if (!mayExpand(word.source)) {
    const p = expandPath(dir, word.text);
    return p === UNKNOWN ? undefined : [{ raw: segs(p), norm: segs(path.resolve(p)), broad: false }];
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
      out.push({ raw: segs(dir), norm: segs(path.resolve(dir)), broad: true });
      continue;
    }
    const prefix = globUnescape(parts.slice(0, k < 0 ? parts.length : k).join("/")) || "/";
    const p = expandPath(dir, prefix);
    if (p === UNKNOWN) return undefined;
    out.push({ raw: segs(p), norm: segs(path.resolve(p)), broad: k >= 0 });
  }
  return out;
}

/** The words of a command as the table reads them: a word Orchid made (xargs' input) may be any name. */
function argsOf(words: string[], dynamic: boolean[], sources: string[]): Arg[] {
  return words.slice(1).map((text, k) => {
    const source = sources[k + 1] ?? text;
    return dynamic[k + 1] && !mayExpand(source) ? { text, source: "*", made: true } : { text, source };
  });
}

/** Whether a command may change the disk, and where: THE one answer both checkers use. */
export function diskEffect(words: string[], dir: string, dynamic: boolean[] = [], sources: string[] = words): Effect {
  const name = commandName(words[0] ?? "");
  if (name === "" || WRAPPERS.has(name) || QUIET.has(name)) return NONE;
  // `sh -c '...'`: the walk visits the script's commands. A shell running a file runs what Orchid can't see.
  if (SHELLS.has(name)) return !sources.slice(1).some((x) => mayExpand(x)) && words.slice(1).some((w) => /^-[a-z]*c[a-z]*$/.test(w)) ? NONE : ANYWHERE;
  if (readOnlyProblem([name, ...words.slice(1)], sources) === undefined) return NONE;
  const args = argsOf(words, dynamic, sources);
  let written: Arg[];
  // Every word that may be a name: one bash may turn into an option counts as a name too.
  if (name === "mkdir" || name === "touch") written = args.filter((a) => a.made || mayExpand(a.source) || !a.text.startsWith("-"));
  else if (Object.hasOwn(WRITERS, name) && !NAMES_UNKNOWN.has(name)) {
    const w = programWrites(name, args);
    if (typeof w === "string") return ANYWHERE;
    written = w;
  } else return ANYWHERE;
  const names: Name[] = [];
  for (const a of written) {
    const n = nameOf(a, dir);
    if (n === undefined) return ANYWHERE;
    names.push(...n);
  }
  const linker = name === "ln" || name === "mv" || name === "rsync" || (name === "cp" && mayHave("cp", args, CP_LINKS));
  return { anywhere: false, names, linksAnywhere: false, links: linker ? names : [] };
}

/** A redirect's effect: the file it writes (never a link: bash writes through one that is there). */
function redirectEffect(op: string, target: { text: string; source?: string }, dir: string): Effect {
  if (!WRITE_OPS.has(op) || DEVICES.test(target.text)) return NONE;
  const n = nameOf({ text: target.text, source: target.source ?? target.text }, dir);
  return n === undefined ? ANYWHERE : { ...NONE, names: n };
}

/** Whether one name is the other or lies under it (segment by segment); `either`: in both directions. */
function under(inner: string[], outer: string[]): boolean {
  return outer.length <= inner.length && outer.every((s, i) => s === inner[i]);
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
  private readonly events: { group: number; effect: Effect }[] = [];

  constructor(command: string, cwd: string, options: { cdpath?: boolean } = {}) {
    let group = -1;
    let last: Where | undefined;
    const add = (effect: Effect, at: Where | undefined) => {
      // Every view of one command (`env cp ...` and `cp ...`) shares its Where: one command.
      if (at === undefined || at !== last) group++;
      last = at;
      this.events.push({ group, effect });
    };
    try {
      walkCommands<true>(
        command,
        cwd,
        (words, at, _depth, dynamic, _patterns, sources) => {
          add(diskEffect(words, at.dir, dynamic, sources), at);
          return undefined;
        },
        () => undefined as unknown as true,
        0,
        (r, at) => {
          add(redirectEffect(r.op, { text: r.target.text, source: r.target.source }, at.dir), undefined);
          return undefined;
        },
        undefined,
        options,
      );
    } catch {
      // A line the walk can't read: everything may change (the checkers refuse it anyway).
      this.events.push({ group: -2, effect: { ...ANYWHERE, linksAnywhere: true } });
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
    return {
      disturbed: (abs) => {
        const n = name(abs);
        return n === undefined || effects.some((e) => e.anywhere || e.names.some((m) => related(n, m, true)));
      },
      linkedAt: (abs, tree = false) => {
        const n = name(abs);
        return effects.some((e) => e.linksAnywhere || (n !== undefined && e.links.some((m) => related(n, m, tree || m.broad))));
      },
    };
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
