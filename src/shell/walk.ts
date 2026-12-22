import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { LINE_BREAK } from "../text/lines.js";
import { globStart, tryReal } from "../authority/real-path.js";
import { parseGitArgs } from "../authority/git-args.js";
import { braceWords, globEscape, globMatches, globUnescape, hasGlob, LIT, mayExpand, textSource, unmarked } from "./glob.js";
import { commandName, isOrchid } from "./command-name.js";
import { programName, readings } from "./options.js";
import { parseShell, type Case, type Command, type List, type Pipeline, type Script, type Word } from "./shell.js";
import { entersFreshFolder, tmpdirPlace, type LineTargets } from "./write-target.js";

/**
 * Walks every simple command a shell command runs, for guards that look for one kind of command
 * (git calls that land on main, deletes, `orchid stream merge`). It follows where each runs:
 * `cd`, `cd -`, `pushd`/`popd`, `( )` and pipeline parts as subshells whose `cd` stays inside,
 * and looks through the usual wrappers, `sh -c`, `eval` and substitutions. Where it cannot be
 * sure it calls `unsure`, so callers fail closed.
 */

/** A directory the walker cannot know (`cd $SOMEWHERE`): treated as possibly the main checkout. */
export const UNKNOWN = "\0unknown";

/** Nesting (sh -c, eval, aliases) deeper than this is refused, not guessed at. */
export const LIMIT = 6;

export interface Where {
  dir: string;
  env: Record<string, string>;
  /** Where `cd -` goes. */
  prev?: string;
  /** pushd's stack. */
  stack: string[];
  /**
   * CDPATH may be set (round 9): a bare relative name given to `cd` or `pushd` (`cd src`, not
   * `cd ./src`) may then land in any folder CDPATH lists. Orchid starts every session, restricted
   * ones too, with CDPATH removed (src/supervisor/supervisor.ts, guarded by
   * test/supervisor/session-env-cdpath.test.ts), so this is set only where the command itself names
   * CDPATH (round 10), or a caller asks.
   */
  cdpath?: boolean;
  /** What the line makes known about its variables (write-target.ts lineTargets, #617, #634): `cd "$TMPDIR/x"` lands where the reader says. */
  targets?: LineTargets;
  /** The last cd, pushd or popd before here, as written, and its folder's word where bash works it out (a refusal names both, advice.ts). */
  lastCd?: { shown: string; folder?: { text: string; source: string }; to?: string };
}

/** One word as the visitor sees it: its text, and whether it holds an expansion (its value is unknown). */
export interface Arg {
  text: string;
  dynamic: boolean;
  /** The name and = of NAME=value are unquoted in the source (shell.ts Word.assignmentAt). */
  assignment?: boolean;
  /** An unquoted glob or `~` in it: bash rewrites the word (shell.ts Word.pattern). */
  pattern?: boolean;
  /** The word as a glob source, its quoted characters marked literal (shell.ts Word.source); absent for a word Orchid made. */
  source?: string;
  /** Every expansion in it is double-quoted (shell.ts Word.single): bash makes exactly one word of it. */
  single?: boolean;
}

/** Why the walk could not be sure: nesting past the limit, shell it cannot read, or a value it cannot know. */
export type Unsure = "deep" | "unreadable" | "unknown" | "indirect";

/**
 * The home folder `~name` names (#226): `~` and the current user's name are this user's home; on
 * Linux another user's is read from /etc/passwd (world-readable, no secrets). Undefined when it
 * cannot be known (`~+`, `~-`, a user Orchid cannot look up): a check must then refuse the word.
 */
function userHome(name: string): string | undefined {
  if (name === "") return homedir();
  let me: string | undefined;
  try {
    me = userInfo().username;
  } catch {
    me = undefined;
  }
  if (name === me) return homedir();
  if (process.platform !== "linux" || !/^[A-Za-z_][\w.-]*\$?$/.test(name)) return undefined;
  try {
    const line = readFileSync("/etc/passwd", "utf8").split(LINE_BREAK).find((l) => l.startsWith(name + ":"));
    const home = line?.split(":")[5];
    return home && path.isAbsolute(home) ? home : undefined;
  } catch {
    return undefined;
  }
}

/** A leading `~` or `~name` (up to the first separator). */
const TILDE = /^~([^/\\]*)(?=[/\\]|$)/;

/** `~`, `~name`, `~/x`, `$HOME` and `${HOME}` expanded; a `~name` whose home is unknown is left as written. */
const homeWords = (p: string) => {
  const home = homedir();
  const t = TILDE.exec(p);
  const at = t ? userHome(t[1]!) : undefined;
  const q = t && at !== undefined ? at + p.slice(t[0].length) : p;
  return q.replace(/\$\{HOME\}|\$HOME\b/g, home);
};

/**
 * Made absolute from `from`, `..` kept: for a path a program opens, the OS resolves each link
 * before the `..` after it (`link/..` is the link target's parent, which only real() can tell). Not
 * so for where `cd` lands, which bash reads logically by default: cdPlace.
 */
function placed(from: string, q: string): string {
  // A `~name` left as written names a home Orchid cannot know: never a folder under `from`.
  if (TILDE.test(q)) return UNKNOWN;
  if (driveRelative(q)) return UNKNOWN;
  const w = windowsPath(q);
  if (path.isAbsolute(w)) return w;
  return from === UNKNOWN ? UNKNOWN : windowsPath(from + path.sep + w);
}

/**
 * `~`, `~name`, `~/x`, `$HOME` and `${HOME}` expanded and made absolute (`..` kept for real()); a
 * path with any other variable, a glob (any `[` too) or braces is UNKNOWN (expandWord places those). On Windows
 * the `?` of a device prefix (`\\?\C:\x`) is no glob (#226).
 */
export function expandPath(from: string, p: string): string {
  const q = homeWords(p);
  const glob = globStart(q);
  // Any `[` counts: a bracket that closes anywhere after it is a glob (#226 round 7).
  if (q.includes("$") || (glob >= 0 && /[*?[]/.test(q.slice(glob))) || /\{[^}]*(,|\.\.)[^}]*\}/.test(q)) return UNKNOWN;
  return placed(from, q);
}

/**
 * Options that move a program to another folder before it reads its other words (#226 round 6),
 * by the names the shared option reader gives them (src/shell/options.ts: `-C dir`, `-Cdir`,
 * `--directory=dir`, a long abbreviation where the program takes one, tar's old-style `cfC`).
 * git's own are read by parseGitArgs: `-C` (each relative to the last), `--work-tree` and `--git-dir`.
 */
const FOLDER_OPTIONS: Record<string, string[]> = {
  make: ["-C", "--directory"],
  gmake: ["-C", "--directory"],
  // `tar` may be bsdtar (src/shell/options.ts TAR_READINGS): its --cd too.
  tar: ["-C", "--cd", "--directory"],
  gtar: ["-C", "--directory"],
  bsdtar: ["-C", "--cd", "--directory"],
  npm: ["-C", "--prefix"],
  pnpm: ["-C", "--dir"],
  yarn: ["--cwd"],
  go: ["-C"],
};

/**
 * Every folder a command's relative words may be read from: where it runs, then each folder an
 * option in FOLDER_OPTIONS (or git's -C, --work-tree, --git-dir) moves it to, each placed from the
 * one before, as `cd` would (`make -C a -C b` is a/b). A check judges each relative word from each
 * of them, so the order the program reads its options in does not matter (make reads -C first,
 * wherever it is). UNKNOWN among them when one cannot be placed (a variable, a glob), or when the
 * option reader is not sure the word is that option or which value it takes (a letter before it
 * in a bundle that its table does not list, an abbreviation that fits more than one option): then
 * a relative word may be anywhere.
 */
export function workingDirs(words: string[], dir: string, sources?: string[]): string[] {
  const name = programName(words[0] ?? "");
  const dirs = [dir];
  let cur = dir;
  const move = (to: string) => {
    cur = to === "" ? cur : /[*?[{$`]/.test(to) ? UNKNOWN : expandPath(cur, to);
    dirs.push(cur);
  };
  if (name === "git") {
    const head = parseGitArgs(words.slice(1));
    if (head.unknown.length) dirs.push(UNKNOWN);
    let at = dir;
    for (const o of head.options) {
      if (o.name !== "-C" && o.name !== "--work-tree" && o.name !== "--git-dir") continue;
      const to = o.value ?? "";
      const p = to === "" ? at : /[*?[{$`]/.test(to) ? UNKNOWN : expandPath(at, to);
      if (o.name === "-C") at = p;
      dirs.push(p);
    }
    return [...new Set(dirs)];
  }
  const folder = Object.hasOwn(FOLDER_OPTIONS, name) ? FOLDER_OPTIONS[name]! : undefined;
  if (!folder) return dirs;
  // Each way the program may read its options (tar: GNU tar and bsdtar), each from where it runs.
  // With each word's glob source, a word bash may turn into an option (`make *`, a file named -C..) is seen as one (round 11).
  const args = words.slice(1).map((text, k) => (sources?.[k + 1] === undefined ? text : { text, source: sources[k + 1]! }));
  for (const read of readings(name, args)) {
    cur = dir;
    for (const o of read.options) {
      if (o.expands) dirs.push(UNKNOWN);
      if (!o.could.some((c) => folder.includes(c))) continue;
      if (o.value !== undefined) move(o.value);
      if (!o.sure || o.value === undefined || o.could.some((c) => !folder.includes(c))) dirs.push(UNKNOWN);
    }
  }
  return [...new Set(dirs)];
}

// Brace expansion lives with the glob sources it reads (src/shell/glob.ts), so mayStartWith can use it.
export { BRACE_CAP, braceWords } from "./glob.js";

/**
 * `~`, `~name`, `$HOME` and `${HOME}` in a glob source (src/shell/glob.ts) expanded, the home folder
 * marked literal; a `~` or `$` marked literal (quoted) is left as it is. A `~name` whose home is
 * unknown, or whose name is partly quoted, is left as written (TILDE still matches it).
 */
function homeSource(p: string): string {
  const home = globEscape(homedir());
  const t = TILDE.exec(p);
  const at = t && !t[1]!.includes(LIT) ? userHome(t[1]!) : undefined;
  const q = t && at !== undefined ? globEscape(at) + p.slice(t[0].length) : p;
  return q.replace(/(?<!\u0001)(?:\$\{HOME\}|\$HOME\b)/g, () => home);
}

/** A glob source made absolute from the literal folder `from`, as placed() does. */
function placedSource(from: string, q: string): string {
  if (TILDE.test(q)) return UNKNOWN;
  if (driveRelative(q)) return UNKNOWN;
  const w = windowsPath(q);
  if (path.isAbsolute(globUnescape(w))) return w;
  return from === UNKNOWN ? UNKNOWN : windowsPath(globEscape(from) + path.sep + w);
}

/**
 * Every path a word may name, as bash makes them (#226), as glob sources (src/shell/glob.ts): the
 * word's own characters marked literal where it quotes or escapes them, and the folder `from`
 * marked literal all through. Braces expanded first (a marked brace is text), then `~` and
 * `~name` in each alternative, each placed from `from`. An alternative with a glob is kept as a
 * pattern, for a check that judges it by its literal part (src/authority/sandbox.ts), with every
 * path it matches on disk (src/shell/glob.ts, round 6), each a literal path judged where it really
 * leads; `names` is the Glob tool's reading of `**`. A literal alternative stays literal: its `[`
 * or `*` is part of its name. An alternative that cannot be placed because `from` is unknown is
 * left out. A quoted leading `~` is read both as the folder named `~` and as home, since some
 * programs expand it themselves. With `match: false`, the patterns are kept as they are and nothing is read from disk.
 * `why` when the word cannot be judged at all, for the caller to refuse: `over`, too many
 * alternatives or a glob past its cap or over a folder it cannot read; `home`, a `~name` whose home
 * is unknown; `stack`, `~+` or `~-`, the folder the shell is in or was in before (round 12).
 */
export function expandWord(from: string, source: string, glob: { names?: boolean; match?: boolean } = {}): { paths: string[] } | { why: "over" | "home" | "stack" } {
  const braced = braceWords(source);
  if (braced === undefined) return { why: "over" };
  // A quoted leading `~` is a folder named `~` to bash, but some programs expand it themselves
  // (git's config paths, ssh): read both ways.
  const alts = braced.flatMap((a) => (a.startsWith(LIT + "~") ? [a, a.slice(1)] : [a]));
  const out: string[] = [];
  for (const alt of alts) {
    const q = homeSource(alt);
    // `~+` and `~-` (and `~+2`, `~-1`) are the shell's current and previous folders, from its folder stack (round 12).
    if (/^[+-]\d*$/.exec(TILDE.exec(q)?.[1] ?? "x")) return { why: "stack" };
    if (TILDE.test(q)) return { why: "home" };
    const p = placedSource(from, q);
    if (p === UNKNOWN) continue;
    out.push(p);
    if (glob.match === false || !hasGlob(p)) continue;
    const matches = globMatches(p, { names: glob.names });
    if (matches === undefined) return { why: "over" };
    out.push(...matches.filter((m) => m !== p));
  }
  return { paths: out };
}

/**
 * On Windows, `C:foo` is relative to drive C's own current folder, which only the process that
 * runs it knows: such a path cannot be judged ahead. Elsewhere `C:foo` is an ordinary name.
 */
export function driveRelative(p: string): boolean {
  return process.platform === "win32" && driveRelativeWord(p);
}

/** Whether `p` is written as a drive-relative path (`C:x`, `C:`), on any OS: refused as a place to write or read (#180). */
export function driveRelativeWord(p: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(p);
}

/**
 * On Windows, a path as Git for Windows' bash writes it, in Windows' own form: `/c/Users/x` is
 * `C:\Users\x` there (it is what bash's `pwd` prints), and `/` separates like `\`. Nothing else
 * changes, `..` included. Elsewhere the path is returned as it is.
 */
export function windowsPath(p: string): string {
  if (process.platform !== "win32") return p;
  const drive = /^\/([a-zA-Z])(?=[\\/]|$)/.exec(p);
  const q = drive ? `${drive[1]!.toUpperCase()}:${p.slice(2) || "/"}` : p;
  return q.replace(/\//g, "\\");
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su"]);
const KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "time"]);
const WRAPPERS = new Set(["command", "exec", "nohup", "builtin", "noglob", "stdbuf", "ionice", "sudo", "doas", "nice", "timeout", "time", "caffeinate", "setsid"]);
const SHELL_CODE = new Set(["PROMPT_COMMAND", "PS0", "PS1", "PS2", "PS3", "PS4", "BASH_ENV", "ENV"]);

/** Arguments xargs adds from its input: unknown, so a git call under xargs is judged as one with unknown values. */
const FROM_STDIN: Arg = { text: "<stdin>", dynamic: true };

const arg = (w: Word): Arg => ({ text: w.text, dynamic: w.expands || w.braces, pattern: w.pattern, source: w.source, ...(w.assignmentAt !== undefined ? { assignment: true } : {}), ...(w.single ? { single: true } : {}) });

/** A word's glob source; a word Orchid made (xargs' input) is read as written, its globs live. */
const sourceOf = (a: Arg) => a.source ?? textSource(a.text);
const clone = (at: Where): Where => ({ dir: at.dir, env: { ...at.env }, prev: at.prev, stack: [...at.stack], ...(at.cdpath ? { cdpath: true } : {}), ...(at.targets ? { targets: at.targets } : {}), ...(at.lastCd ? { lastCd: at.lastCd } : {}) });

/**
 * `patterns`: per word, whether bash expands a glob or `~` in it (unquoted); a word from a script
 * re-read (`sh -c`) as written there. `sources`: per word, its glob source (src/shell/glob.ts), the
 * characters it quotes marked literal.
 */
/** `singles`: which words bash makes exactly one word of, whatever they expand to (shell.ts Word.single).
 * `args` keeps the parser's assignment marks. Only synthetic arithmetic commands have no words. */
type Visit<T> = (words: string[], at: Where, depth: number, dynamic: boolean[], patterns: boolean[], sources: string[], singles: boolean[], args?: readonly Arg[]) => T | undefined;

/** A redirect and its place. After a chain of cds into scratch, a caller with the worker's own
 * temp folder can check all possible places (starting folder first), even when `at.dir` is UNKNOWN.
 * "fresh" is the one place just made by a successful mktemp -d and reached by a successful cd. */
export type VisitRedirect<T> = (r: { op: string; target: Arg; fd?: string }, at: Where, places?: readonly string[] | "fresh") => T | undefined;

/** The variables a statement of bare assignments sets (`PATH=x;`): reported, never carried to later commands. */
export type VisitAssign<T> = (names: string[], at: Where) => T | undefined;

interface Walk<T> {
  visit: Visit<T>;
  unsure: (why: Unsure) => T;
  /** Before walking a script, including a literal script a command runs. */
  inspect?: (script: Script, depth: number) => void;
  redirect?: VisitRedirect<T>;
  assign?: VisitAssign<T>;
}

function ansiC(body: string): string {
  const simple: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
  return body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|.)/gs, (m, e: string) => {
    if (/^[xuU]/.test(e)) return String.fromCodePoint(Number.parseInt(e.slice(1), 16) % 0x110000);
    if (/^[0-7]/.test(e)) return String.fromCharCode(Number.parseInt(e, 8) & 0xff);
    if (e[0] === "c" && e.length === 2) return String.fromCharCode(e.charCodeAt(1) & 0x1f);
    return simple[e] ?? m;
  });
}

/**
 * A command's text after quote removal, for matching the names bash reads itself (#648 review 4):
 * line continuations dropped, `$'...'` decoded, then every quote and backslash removed, so `P"S4"`,
 * `P\S4`, `C''DPATH` and `$'PS\x34'` all read as the name bash assigns. It only over-matches (a
 * name split across words never joins), so a check that refuses on a match stays safe.
 */
export function namesText(command: string): string {
  if (!/['"\\]/.test(command)) return command;
  return command
    .replace(/\\\n/g, "")
    .replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_m, body: string) => ansiC(body))
    .replace(/['"\\]/g, "");
}

/**
 * Calls `visit` on every view of every simple command in `command`: as written, then with each
 * wrapper peeled off (`env`, `timeout 60`, `xargs`, `flock`, `orchid run ... --`), and inside
 * `sh -c`, `eval`, `watch` and substitutions. Returns the first answer `visit` gives, or
 * `unsure(why)` where it cannot be sure.
 */
export function walkCommands<T>(
  command: string,
  cwd: string,
  visit: Visit<T>,
  unsure: (why: Unsure) => T,
  depth = 0,
  redirect?: VisitRedirect<T>,
  assign?: VisitAssign<T>,
  options: { cdpath?: boolean; targets?: LineTargets; inspect?: Walk<T>["inspect"] } = {},
): T | undefined {
  // A command that names CDPATH anywhere (`CDPATH=~ cd .ssh`, `export CDPATH`) may set it.
  const cdpath = options.cdpath === true || namesText(command).includes("CDPATH");
  return walkScript(command, { dir: cwd, env: {}, stack: [], ...(cdpath ? { cdpath } : {}), ...(options.targets ? { targets: options.targets } : {}) }, { visit, unsure, redirect, assign, inspect: options.inspect }, depth);
}

function walkScript<T>(command: string, at: Where, w: Walk<T>, depth: number): T | undefined {
  if (depth >= LIMIT) return w.unsure("deep");
  const parsed = parseShell(command);
  if (!parsed.ok) return w.unsure("unreadable");
  w.inspect?.(parsed.script, depth);
  return walkList(parsed.script.list, at, w, depth);
}

/** Reserved words before which a pipeline runs only on some paths, or more than once (round 10). */
const CONDITIONAL_WORDS = new Set(["!", "if", "elif", "then", "else", "while", "until", "for", "select", "do", "time"]);
/** Reserved words that start a loop, whose body may run again from wherever the last run left it. */
const LOOP_WORDS = new Set(["while", "until", "for", "select"]);

const samePlace = (a: string, b: string) => a === b || (a !== UNKNOWN && b !== UNKNOWN && path.resolve(a) === path.resolve(b));

/**
 * THE RULE for where a list's commands run after a `cd` (#226 round 10), written once: the place is
 * known only when every path to a command ran the same cds. Every walk (walkList) and judgeBash's
 * redirect targets (src/supervisor/permissions.ts) step through it.
 *
 * - A cd that fails leaves the shell where it was, and only the commands joined to it by `&&` are
 *   skipped: after `;`, `||`, `&` or a newline, what follows runs either way, so a place that
 *   differs from where the chain started is unknown (round 9: `cd nonexist; cat ../../.netrc`).
 * - A pipeline that moves the place but runs only on some paths makes it unknown: one after `||`
 *   (`true || cd x && cat y` skips the cd), one negated by `!`, one in an if, elif, while or until
 *   condition or a then, else or do body, and anything in a loop, which may run it again from where
 *   the last run left it. `a && cd x && cmd` and `(a || b) && cd x && cmd` keep x: every path to
 *   cmd ran the cd.
 * - eval and source run unseen commands in this shell: after one, the place is unknown (walkCommand).
 */
export class PlaceRule {
  private start: string;
  private prev: Pipeline["then"];
  /** In a loop: set by a loop word in this list, or by the list this one is the body of. */
  loop: boolean;
  constructor(start: string, loop = false) {
    this.start = start;
    this.loop = loop;
  }

  /** Before `pl` runs: notes a loop it starts. */
  enter(pl: Pipeline): void {
    if (LOOP_WORDS.has(leadWord(pl) ?? "")) this.loop = true;
  }

  /** After `pl`, which moved the place from `before` to `after`: where what follows it runs. */
  leave(pl: Pipeline, before: string, after: string): string {
    const lead = leadWord(pl);
    let place = after;
    if (!samePlace(before, after) && (this.prev === "||" || this.loop || CONDITIONAL_WORDS.has(lead ?? ""))) place = UNKNOWN;
    if (pl.then !== "&&") {
      if (!samePlace(place, this.start)) place = UNKNOWN;
      this.start = place;
    }
    this.prev = pl.then;
    return place;
  }
}

/** The word a pipeline starts with, as written (a reserved word such as `!` or `if` included). */
function leadWord(pl: Pipeline): string | undefined {
  const first = pl.items[0];
  return first?.kind === "command" ? first.words[0]?.text : undefined;
}

function walkList<T>(list: List, at: Where, w: Walk<T>, depth: number, loop = false): T | undefined {
  const rule = new PlaceRule(at.dir, loop);
  // A failed cd stays put. Remember each place a simple && chain can leave us in. This is only
  // evidence for checking a redirect at *all* those places, never a known cwd for later commands.
  let places: string[] | "fresh" | undefined = at.targets?.tmpdirKnown && at.targets.ownTmp && at.dir !== UNKNOWN ? [at.dir] : undefined;
  for (const pl of list.pipelines) {
    rule.enter(pl);
    const before = at.dir;
    const last = at.lastCd;
    // Each part of a pipeline, and a background job, runs in a subshell: a cd there moves nothing after it.
    const own = pl.items.length > 1 || pl.background;
    if (own || rule.loop || pl.then === "||" || pl.items[0]?.kind !== "command" || CONDITIONAL_WORDS.has(leadWord(pl) ?? "")) places = undefined;
    for (const item of pl.items) {
      const here = own ? clone(at) : at;
      for (const r of item.redirects) {
        const found = walkSubstitutions(r.target, here, w, depth) ?? w.redirect?.({ op: r.op, target: arg(r.target), fd: r.fd }, here, here.dir === UNKNOWN ? places : undefined);
        if (found) return found;
      }
      // `(( ... ))` is arithmetic in this shell: seen as the command `((` with its text.
      const arith = item.kind === "subshell" && item.arith !== undefined ? w.visit(["((", item.arith], here, depth, [false, true], [false, false], ["((", globEscape(item.arith)], [false, false]) : undefined;
      if (arith) return arith;
      if (item.kind === "case") {
        const found = walkCase(item, here, w, depth, rule.loop);
        if (found) return found;
        continue;
      }
      // Its text is not commands, but the substitutions in it run.
      const found =
        item.kind === "subshell" && item.arith !== undefined
          ? substitutionsIn(item.body, here, w, depth)
          : item.kind === "command"
            ? walkCommand(item, here, w, depth)
            : walkList(item.body, item.kind === "subshell" ? clone(here) : here, w, depth, rule.loop);
      if (found) return found;
    }
    if (places && (at.lastCd !== last || before !== at.dir)) {
      if (leadWord(pl) !== "cd" || before === UNKNOWN || places === "fresh") places = undefined;
      else if (at.dir !== UNKNOWN) places.push(at.dir);
      else if (pl.then === "&&" && pl.items[0]?.kind === "command" && pl.items[0].words.length === 2 && at.lastCd?.folder && entersFreshFolder(at.lastCd.folder, at.targets!)) places = "fresh";
      else places = undefined;
    }
    if (places === "fresh" && pl.then !== "&&") places = undefined;
    at.dir = rule.leave(pl, before, at.dir);
  }
  return undefined;
}

/** A `case`: its words' substitutions, then each arm from where the case starts; after an arm that moves, where it ends is unknown. */
function walkCase<T>(item: Case, at: Where, w: Walk<T>, depth: number, loop = false): T | undefined {
  for (const word of [item.subject, ...item.patterns]) {
    const found = walkSubstitutions(word, at, w, depth);
    if (found) return found;
  }
  let moved = false;
  for (const arm of item.arms) {
    const here = clone(at);
    const found = walkList(arm, here, w, depth, loop);
    if (found) return found;
    moved ||= here.dir !== at.dir;
  }
  if (moved) at.dir = UNKNOWN;
  return undefined;
}

/** The substitutions anywhere in `list`, walked without reading its words as commands. */
function substitutionsIn<T>(list: List, at: Where, w: Walk<T>, depth: number): T | undefined {
  for (const pl of list.pipelines) {
    for (const item of pl.items) {
      const words = item.kind === "command" ? item.words : item.kind === "case" ? [item.subject, ...item.patterns] : [];
      for (const word of [...words, ...item.redirects.map((r) => r.target)]) {
        const found = walkSubstitutions(word, at, w, depth);
        if (found) return found;
      }
      for (const body of item.kind === "command" ? [] : item.kind === "case" ? item.arms : [item.body]) {
        const found = substitutionsIn(body, at, w, depth);
        if (found) return found;
      }
    }
  }
  return undefined;
}

function walkSubstitutions<T>(word: Word, at: Where, w: Walk<T>, depth: number): T | undefined {
  if (word.opaque) return w.unsure("unreadable");
  for (const sub of word.substitutions) {
    const found = walkList(sub, clone(at), w, depth);
    if (found) return found;
  }
  return undefined;
}

/**
 * The one folder a word names, read from its glob source (#226 round 7): its quoted characters as
 * written (`cd 'w[1]'`, `cd '~'` is the folder named `~`), `~` and `$HOME` expanded where bash does.
 * UNKNOWN when it is not one known folder: a glob (any unquoted `[` too), braces, another variable,
 * or a `~name` Orchid cannot look up.
 */
export function literalPlace(from: string, source: string): string {
  const q = homeSource(source);
  if (hasGlob(q) || unmarked(q, "$") >= 0 || braceWords(q, 1)?.[0] !== q || TILDE.test(q)) return UNKNOWN;
  const p = placedSource(from, q);
  return p === UNKNOWN ? UNKNOWN : globUnescape(p);
}

/**
 * Where `cd` or `pushd` lands on `to` (#226 round 8). bash's default (-L) is logical: a `..` drops
 * the name before it as text, so `in/sshlink/..` is `in` wherever sshlink leads; -P (or `set -P`)
 * resolves each link first, as real() reads `..`. A place without `..` is the same either way. One
 * with `..` is kept, `..` dropped, where both readings reach the same folder; where they differ (a
 * link before a `..`) it is UNKNOWN, since Orchid cannot see whether the shell runs with `set -P`.
 */
function cdPlace(to: string): string {
  if (to === UNKNOWN || !to.split(/[\\/]/).includes("..")) return to;
  const logical = path.resolve(to);
  const physical = tryReal(to);
  return physical !== undefined && physical === tryReal(logical) ? logical : UNKNOWN;
}

/**
 * A `cd` or `pushd` operand CDPATH applies to (round 9): bash searches CDPATH for a relative name
 * unless it starts with `/`, `./` or `../` or is `.` or `..`.
 */
const searchesCdpath = (text: string) => !/^(\/|\\|[A-Za-z]:|~|\$HOME\b|\$\{HOME\}|\.\.?([\\/]|$))/.test(text);

/**
 * `cd`'s operands (round 9): its options (-L, -P, -e, -@) up to the first other word or `--`.
 * Undefined for an option bash's cd does not take (it fails; zsh reads others).
 */
function cdOperands(args: Arg[]): Arg[] | undefined {
  let i = 0;
  for (; i < args.length; i++) {
    const t = args[i]!.text;
    if (t === "--") return args.slice(i + 1);
    if (!/^-./.test(t)) break;
    if (!/^-[LPe@]+$/.test(t)) return undefined;
  }
  return args.slice(i);
}

/** Where the command a plain wrapper (WRAPPERS) runs starts among its words: past its options, and timeout's or nice's number. */
function wrappedAt(name: string, words: Arg[]): number | undefined {
  if (name === "exec") return 1 + builtinArgs(name, words.slice(1).map((x) => x.text))!.operands;
  if (name === "time" || name === "caffeinate" || name === "setsid") {
    // Only peel options with an unambiguous arity. Other time options can write a file.
    const flags = name === "time" ? /^-[plv]+$/ : name === "setsid" ? /^-[cfw]+$/ : /^-[dimsu]+$/;
    let i = 1;
    while (words[i]?.text.startsWith("-")) {
      const option = words[i++]!.text;
      if (option === "--") break;
      if (name === "caffeinate" && /^-[dimsu]*[tw]$/.test(option)) i++;
      else if (!flags.test(option)) return undefined;
    }
    return i;
  }
  let i = 1;
  while (i < words.length && words[i]!.text.startsWith("-")) i += /^-(n|s|k|u|g|o|e|signal|kill-after)$/.test(words[i]!.text) ? 2 : 1;
  // timeout and nice take a duration or a number before the command.
  if ((name === "timeout" || name === "nice") && /^\d/.test(words[i]?.text ?? "")) i++;
  return i;
}

/** The first word after a cd's options: the folder it names. */
const a0 = (args: Arg[]) => cdOperands(args)?.[0];

/** A `cd`, `pushd` or `popd`: moves `at`; true when it was one. */
function moveDir(name: string, args: Arg[], at: Where): boolean {
  if (["cd", "pushd", "popd"].includes(name)) {
    const folder = a0(args);
    // `to`: where a literal folder leads by name, from a known place (advice.ts joins a write to the cd only inside the worktree).
    const to = folder && !folder.dynamic && !folder.pattern && at.dir !== UNKNOWN && !/^[-+~]/.test(folder.text) ? path.resolve(at.dir, folder.text) : undefined;
    at.lastCd = { shown: [name, ...args.map((a) => a.text)].join(" ").slice(0, 60), ...(folder?.dynamic ? { folder: { text: folder.text, source: sourceOf(folder) } } : {}), ...(to ? { to } : {}) };
  }
  const tmp = a0(args) && at.targets ? tmpdirPlace(a0(args)!, at.targets) : undefined;
  const named = (a: Arg | undefined) =>
    a === undefined
      ? homedir()
      : tmp && a === a0(args)
        ? tmp
      : a.dynamic && !/^(~|\$HOME|\$\{HOME\})/.test(a.text)
        ? UNKNOWN
        : at.cdpath && searchesCdpath(a.text)
          ? UNKNOWN
          : a.source === undefined
            ? expandPath(at.dir, a.text)
            : literalPlace(at.dir, a.source);
  const target = (a: Arg | undefined) => cdPlace(named(a));
  if (name === "cd") {
    // No operand, or only `--`, is HOME; more than one is an error in bash and a substitution in zsh.
    const rest = cdOperands(args);
    const to = rest === undefined || rest.length > 1 ? UNKNOWN : rest[0]?.text === "-" ? (at.prev ?? UNKNOWN) : target(rest[0]);
    at.prev = at.dir;
    at.dir = to;
    return true;
  }
  const rest = cdOperands(args) ?? [{ text: "-?", dynamic: false }];
  if (name === "pushd") {
    const plain = rest.filter((a) => !a.text.startsWith("-") && !a.text.startsWith("+"));
    if (rest.length !== plain.length || plain.length > 1) {
      // Rotations, -n and more than one folder: Orchid does not model them.
      at.dir = UNKNOWN;
      return true;
    }
    if (!plain.length) {
      const top = at.stack.pop();
      at.stack.push(at.dir);
      at.dir = top ?? UNKNOWN;
    } else {
      at.stack.push(at.dir);
      at.dir = target(plain[0]);
    }
    return true;
  }
  if (name === "popd") {
    at.dir = rest.length ? UNKNOWN : (at.stack.pop() ?? UNKNOWN);
    return true;
  }
  return false;
}

/** Builtins that change what a later command word does (round 11): a trap runs on later commands, an alias or `enable -n cd` changes what `cd` is. */
const REDEFINES = new Set(["trap", "alias", "enable"]);

/**
 * Whether a command defines or redefines what later commands do (round 11): a function definition
 * (`function f { cd src; }`, `f() ...`), or trap, alias or enable, as the command or after
 * `command`/`builtin`. After one the place is unknown: a later word may run a cd Orchid does not see.
 */
function redefines(cmd: Command): boolean {
  const words = cmd.words.map((x) => x.text).filter((t, i) => !(i === 0 && KEYWORDS.has(t)));
  let i = 0;
  while (words[i] === "command" || words[i] === "builtin") i++;
  return words[i] === "function" || /\(\)$/.test(words[i] ?? "") || REDEFINES.has(words[i] ?? "");
}

function walkCommand<T>(cmd: Command, at: Where, w: Walk<T>, depth: number): T | undefined {
  const found = walkCommandIn(cmd, at, w, depth);
  if (redefines(cmd)) at.dir = UNKNOWN;
  return found;
}

function walkCommandIn<T>(cmd: Command, at: Where, w: Walk<T>, depth: number): T | undefined {
  for (const word of cmd.words) {
    const found = walkSubstitutions(word, at, w, depth);
    if (found) return found;
  }
  let words = cmd.words.map(arg).filter((x) => x.text !== "}");
  // `function f { ...`: the commands in the body are the ones that run.
  while (words.length && (KEYWORDS.has(words[0]!.text) || words[0]!.text === "function")) {
    const keyword = words.shift()!.text;
    if (keyword === "function") words.shift();
    // The time keyword can time a builtin in this shell, including cd (#671).
    if (keyword === "time") {
      if (words[0]?.text === "-p" && !mayExpand(sourceOf(words[0]))) words.shift();
      if (words[0]?.text === "--" && !mayExpand(sourceOf(words[0]))) words.shift();
      if (words[0] && (words[0].dynamic || mayExpand(sourceOf(words[0])) || words[0].text.startsWith("-"))) return w.unsure("indirect");
    }
  }
  const local: Where = clone(at);
  // Whether the first word may still be a shell builtin: only as written first, or after
  // `command`/`builtin`. After any other wrapper (`env cd`, `sudo cd`) it is a program.
  let builtin = true;
  for (let guard = 0; words.length; guard++) {
    if (guard >= 20) return w.unsure("deep");
    const names: string[] = [];
    for (let set = assignmentWord(words[0]?.text ?? ""); set; set = assignmentWord(words[0]?.text ?? "")) {
      const word = words.shift()!;
      const value = word.text.slice(word.text.indexOf("=") + 1);
      // `PATH[0]=x` and `PATH+=x` set PATH too; a subscript's own arithmetic (`a[HOME=1]=x`) sets
      // HOME, and so does an expansion in the value (`x=$((HOME=1))`).
      for (const name of word.dynamic ? [...set, ...expansionAssignments(word.text)] : set) {
        local.env[name] = value;
        names.push(name);
      }
    }
    if (names.some((name) => SHELL_CODE.has(name))) return w.unsure("indirect");
    // A bare assignment (`PATH=x; git ...`) sets the shell's own variable: an exported one (PATH,
    // HOME) reaches every command after it, so later commands see it as theirs (#164 review).
    if (!words.length) {
      if (guard === 0) Object.assign(at.env, local.env);
      const found = names.length ? w.assign?.(names, local) : undefined;
      if (found) return found;
      break;
    }
    const found = w.visit(
      words.map((x) => x.text),
      local,
      depth,
      words.map((x) => x.dynamic),
      // A word Orchid made (xargs' input) may be anything: counted as a glob.
      words.map((x) => x.pattern ?? true),
      words.map(sourceOf),
      words.map((x) => x.single === true),
      words,
    );
    if (found) return found;
    const name = commandName(words[0]!.text);
    // A builtin is its exact word: `/usr/bin/cd` and `CD` are programs that move nothing. A first
    // word bash may still rewrite (`c?` with a file named cd there) may be cd: the place is unknown (round 11).
    if (builtin && mayExpand(sourceOf(words[0]!))) {
      at.dir = UNKNOWN;
      break;
    }
    if (builtin && moveDir(words[0]!.text, words.slice(1), at)) break;
    builtin &&= words[0]!.text === "command" || words[0]!.text === "builtin";
    // A command stored for later or supplied by the shell at run time (#682).
    // script takes different operands on BSD and Linux. coproc can name a compound command.
    if (name === "script" || name === "coproc") return w.unsure("indirect");
    if (name === "bind" || name === "complete") {
      if (words.slice(1).some((x) => x.dynamic || mayExpand(sourceOf(x)) || (name === "bind" ? /^-[^-]*x/ : /^-[^-]*C/).test(x.text))) return w.unsure("indirect");
    }
    if (DECLARES.has(name) && assignedVariables(words.map((x) => x.text), words.map((x) => x.dynamic)).some((n) => SHELL_CODE.has(n))) return w.unsure("indirect");
    if (name === "trap") {
      const action = words[words[1]?.text === "--" && !mayExpand(sourceOf(words[1])) ? 2 : 1];
      if (!action) break;
      if (action.dynamic || mayExpand(sourceOf(action))) return w.unsure("indirect");
      if (["-", "", "-p", "-l"].includes(action.text)) break;
      // Read the action from here as for eval. Subsequent commands cannot rely on the current folder.
      at.dir = UNKNOWN;
      return script([action], local, w, depth);
    }
    // A wrapper's own options decide which word is the command it runs, and a shell's which is its
    // script (round 11): a word bash may still rewrite there (`timeout -* git push`, `sh -* x`) leaves
    // the command unknown, so the text checks below read only words bash leaves as written.
    // A plain wrapper's words after the command it runs are that command's own, judged on the next turn (#617: `timeout 60 node "$f"`).
    const wrapped = WRAPPERS.has(name) ? wrappedAt(name, words) : words.length;
    if (wrapped === undefined) return w.unsure("indirect");
    const own = wrapped + 1;
    if ((name === "env" || name === "xargs" || name === "flock" || name === "watch" || WRAPPERS.has(name) || SHELLS.has(name)) && words.slice(1, own).some((x) => x.dynamic || mayExpand(sourceOf(x)))) {
      return w.unsure("unknown");
    }
    if (name === "env") {
      let i = 1;
      for (; i < words.length; i++) {
        const a = words[i]!.text;
        // `-S 'a b'`, `-S'a b'`, `-vS'a b'` and `--split-string='a b'`: env splits the string into
        // more of its own arguments (`-u NAME`, `NAME=v`, the command), so it is read as `env a b ...`.
        const ENV: Arg = { text: "env", dynamic: false };
        if (a === "-S" || a === "--split-string" || /^-[a-zA-Z0-9]*S$/.test(a)) return script([ENV, ...words.slice(i + 1)], local, w, depth);
        const split = /^--split-string=([\s\S]*)$/.exec(a) ?? /^-[a-zA-Z0-9]*?S([\s\S]+)$/.exec(a);
        if (split) return script([ENV, { text: split[1]!, dynamic: words[i]!.dynamic }, ...words.slice(i + 1)], local, w, depth);
        const chdir = /^(?:--chdir=|-C)(.+)$/s.exec(a);
        if (a === "-C" || a === "--chdir") local.dir = expandPath(local.dir, words[++i]?.text ?? "");
        else if (chdir) local.dir = expandPath(local.dir, chdir[1]!);
        else if (a === "-u" || a === "--unset") i++;
        else if (!a.startsWith("-")) break;
      }
      words = words.slice(i);
      continue;
    }
    if (name === "xargs") {
      let i = 1;
      // -e, -i, -l, --eof, --replace and --max-lines take a value only when it is attached.
      while (i < words.length && words[i]!.text.startsWith("-")) i += /^-[aEdILnPs]$|^--(arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var)$/.test(words[i]!.text) ? 2 : 1;
      words = [...words.slice(i), FROM_STDIN];
      continue;
    }
    if (name === "flock") {
      let i = 1;
      while (i < words.length && words[i]!.text.startsWith("-") && words[i]!.text !== "-c") i += /^-[wE]$|^--(timeout|conflict-exit-code)$/.test(words[i]!.text) ? 2 : 1;
      i++; // the lock file or descriptor
      if (words[i]?.text === "-c" || words[i]?.text === "--command") return script(words.slice(i + 1, i + 2), local, w, depth);
      words = words.slice(i);
      continue;
    }
    if (name === "watch") {
      let i = 1;
      while (i < words.length && words[i]!.text.startsWith("-")) i += /^-[nq]$|^--(interval|equexit)$/.test(words[i]!.text) ? 2 : 1;
      return script(words.slice(i), local, w, depth);
    }
    if (WRAPPERS.has(name)) {
      words = words.slice(wrapped);
      continue;
    }
    // eval and source run commands in this shell that may move it (`eval cd src`, a sourced file):
    // after one, the place is unknown (round 10). `local` still holds where they start.
    if (name === "eval" || name === "source" || name === ".") at.dir = UNKNOWN;
    if (SHELLS.has(name) || name === "eval") {
      const c = words.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x.text));
      const after = c > 0 && words[c + 1]?.text === "--" ? c + 2 : c + 1;
      const body = name === "eval" ? words.slice(1) : c > 0 && words[after] ? [words[after]!] : undefined;
      if (body) {
        const inner = script(body, local, w, depth);
        if (inner) return inner;
      }
      break;
    }
    // orchid run <kind> ... -- <command>, also through npm run orchid, npx, tsx or node.
    const dashes = words.map((x) => x.text).lastIndexOf("--");
    if (dashes > 0 && words.slice(0, dashes).some((x) => isOrchid(x.text))) {
      words = words.slice(dashes + 1);
      continue;
    }
    break;
  }
  return undefined;
}

/** A variable operand (`PATH`, `PATH[0]`, `a[HOME=1]`): the variables it sets. */
function nameOperand(text: string): string[] {
  const m = /^([A-Za-z_]\w*)(?:\[(.*)\])?$/s.exec(text);
  return m ? [m[1]!, ...arithmeticAssignments(m[2] ?? "")] : [];
}

/** A `NAME=value` word (`NAME[i]=v`, `NAME[a[i]]=v` and `NAME+=v` too): the variables it sets, the subscript's arithmetic included; undefined for any other word. */
export function assignmentWord(text: string): string[] | undefined {
  const name = /^[A-Za-z_]\w*/.exec(text)?.[0];
  if (!name) return undefined;
  let i = name.length;
  let subscript: string | undefined;
  if (text[i] === "[") {
    let depth = 0;
    let end = i;
    for (; end < text.length; end++) {
      if (text[end] === "[") depth++;
      else if (text[end] === "]" && --depth === 0) break;
    }
    if (end >= text.length) return undefined;
    subscript = text.slice(i + 1, end);
    i = end + 1;
  }
  if (text[i] === "+") i++;
  if (text[i] !== "=") return undefined;
  return [name, ...(subscript === undefined ? [] : arithmeticAssignments(subscript))];
}

/** `x=1`, `x+=1`, `x<<=1`, `a[i]=1`, `x++`, `--x`: the variables an arithmetic expression assigns. */
const ARITH_SET = /([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:\*\*|<<|>>|[-+*/%&|^])?=(?!=)|(?:\+\+|--)\s*([A-Za-z_]\w*)|([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:\+\+|--)/g;
export function arithmeticAssignments(expr: string): string[] {
  return [...expr.matchAll(ARITH_SET)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}

/**
 * What expansions in a word assign: `$((x=1))`, `$[x=1]`, `${x:=v}` / `${x=v}`, and the arithmetic
 * of a subscript (`${a[x=1]}`) or a substring's offset and length (`${s:x=1:2}`).
 */
function expansionAssignments(word: string): string[] {
  const out: string[] = [];
  for (const m of word.matchAll(/\$\(\(([\s\S]*?)\)\)|\$\[([^\]]*)\]/g)) out.push(...arithmeticAssignments(m[1] ?? m[2] ?? ""));
  for (const m of word.matchAll(/\$\{([A-Za-z_]\w*)(?:\[[^\]]*\])?:?=/g)) out.push(m[1]!);
  for (const m of word.matchAll(/\$\{[#!]?[A-Za-z_]\w*\[([^\]]*)\]/g)) if (m[1] !== "@" && m[1] !== "*") out.push(...arithmeticAssignments(m[1]!));
  for (const m of word.matchAll(/\$\{(?:[A-Za-z_]\w*|[@*\d])(?:\[[^\]]*\])?:(?![-=?+])([^}:]*)(?::([^}]*))?\}/g)) {
    out.push(...arithmeticAssignments(m[1]!), ...arithmeticAssignments(m[2] ?? ""));
  }
  return out;
}

/** Leading options as bash reads them. Only these letters take values. getopts skips one `--` and reads no options. */
const BUILTINS: Readonly<Record<string, string>> = {
  declare: "", typeset: "", local: "", export: "", readonly: "", unset: "",
  printf: "v", read: "adinNptu", mapfile: "dnOsuCc", readarray: "dnOsuCc", getopts: "",
  exec: "a", wait: "p", jobs: "",
};

/**
 * One reader for which variables a command sets (assignedVariables) and which assignments are
 * predictable (write-target.ts). `export -p` and `readonly -p` still assign NAME=value operands.
 */
export function builtinArgs(name: string, args: readonly string[]) {
  if (!Object.hasOwn(BUILTINS, name)) return undefined;
  const plus = name === "declare" || name === "typeset" || name === "local";
  let letters = "";
  const values: [string, string][] = [];
  let i = 0;
  let dashdash = false;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      dashdash = true;
      i++;
      break;
    }
    if (name === "getopts" || a.length < 2 || !(a.startsWith("-") || (plus && a.startsWith("+")))) break;
    for (let j = 1; j < a.length; j++) {
      letters += a[j];
      if (BUILTINS[name]!.includes(a[j]!)) {
        values.push([a[j]!, j + 1 < a.length ? a.slice(j + 1) : (args[++i] ?? "")]);
        break;
      }
    }
  }
  return { letters, values, operands: i, dashdash, printOnly: plus && /[pfF]/.test(letters) };
}

const DECLARES = new Set(["declare", "typeset", "local", "readonly", "export"]);

/**
 * In assignedVariables' answer: a word of an assigning builtin that bash may still rewrite (round 11:
 * `export *` with a file named ORCHID_ROLE=x there) may set any variable.
 */
export const ANY_VARIABLE = "*";

/**
 * The variables a command sets, unsets, exports or un-exports in the shell that runs it, for the
 * guards that care what a later command inherits (#164: `declare PATH=$PWD/bin; git fetch` runs a
 * planted ssh). Reads the builtins bash assigns with (declare, typeset, local, readonly, export,
 * unset, printf -v, read, mapfile/readarray, let, `(( ))`, for, select, getopts), a `NAME=value`
 * word, and the assigning expansions in any word (`$((x=1))`, `$[x=1]`, `${x:=v}`). `words` are as
 * the walk gives them; `dynamic` marks the words with an expansion (others are not scanned for
 * one).
 */
export function assignedVariables(words: readonly string[], dynamic?: readonly boolean[]): string[] {
  const out: string[] = [];
  // A name operand bash may rewrite (`export *` with a file named ORCHID_ROLE=x there, `unset $V`;
  // its text shows, quoted ones too: over-counting only) may name any variable (round 11).
  const names = (op: string) => {
    const n = nameOperand(op);
    return n.length || !mayExpand(op) ? n : [ANY_VARIABLE];
  };
  words.forEach((w, i) => {
    if (dynamic?.[i] !== false) out.push(...expansionAssignments(w));
  });
  const [name = "", ...args] = words;
  const own = assignmentWord(name);
  if (own) return [...out, ...own];
  if (DECLARES.has(name)) {
    const { letters, operands, printOnly } = builtinArgs(name, args)!;
    if (printOnly) return out;
    for (const op of args.slice(operands)) {
      const set = assignmentWord(op);
      if (!set) {
        out.push(...names(op));
        continue;
      }
      out.push(...set);
      const value = op.slice(op.indexOf("=") + 1);
      // -n makes a name reference: assigning the name later assigns the variable it names.
      if (letters.includes("n")) out.push(...names(value));
      // -i evaluates the value as arithmetic, which may assign.
      if (letters.includes("i")) out.push(...arithmeticAssignments(value));
    }
    return out;
  }
  if (name === "unset") {
    const { letters, operands } = builtinArgs(name, args)!;
    if (letters.includes("f")) return out;
    for (const op of args.slice(operands)) out.push(...names(op));
    return out;
  }
  if (name === "printf" || name === "wait") {
    const { values } = builtinArgs(name, args)!;
    for (const [, v] of values) out.push(...names(v));
    return out;
  }
  if (name === "read") {
    const { values, operands } = builtinArgs(name, args)!;
    for (const [letter, v] of values) if (letter === "a") out.push(...names(v));
    const ops = args.slice(operands);
    for (const op of ops) out.push(...names(op));
    if (!ops.length && !values.some(([l]) => l === "a")) out.push("REPLY");
    return out;
  }
  if (name === "mapfile" || name === "readarray") {
    const { operands } = builtinArgs(name, args)!;
    const ops = args.slice(operands);
    for (const op of ops) out.push(...names(op));
    if (!ops.length) out.push("MAPFILE");
    return out;
  }
  if (name === "let" || name === "((") {
    for (const a of args) out.push(...arithmeticAssignments(a));
    return out;
  }
  if (name === "[[" || name === "test" || name === "[") {
    // `-v a[i]` evaluates the subscript, and `[[ a -eq b ]]` both sides, as arithmetic.
    for (const a of args) out.push(...arithmeticAssignments(a));
    return out;
  }
  if ((name === "for" || name === "select") && args[0] !== undefined) {
    out.push(...names(args[0]));
    return out;
  }
  if (name === "getopts") {
    const variable = args[builtinArgs(name, args)!.operands + 1];
    if (variable !== undefined) out.push(...names(variable));
  }
  return out;
}

/** Words that a shell will run as a script (`sh -c`, `eval`, `watch`): a script with an expansion in it is unknown. */
function script<T>(body: Arg[], at: Where, w: Walk<T>, depth: number): T | undefined {
  if (!body.length) return undefined;
  if (body.some((a) => a.dynamic)) return w.unsure("unknown");
  return walkScript(
    body.map((a) => a.text).join(" "),
    { ...clone(at) },
    w,
    depth + 1,
  );
}
