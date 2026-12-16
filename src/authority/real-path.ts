import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { unmarked } from "../shell/glob.js";

/** A path Orchid cannot resolve (a symlink loop, too many links, or on Windows a UNC path or data stream): every caller refuses it. */
export class UnresolvablePath extends Error {
  override name = "UnresolvablePath";
  constructor(
    readonly file: string,
    why = `goes through more than ${MAX_LINKS} symlinks (a loop?)`,
  ) {
    super(`${file} ${why}; Orchid cannot tell where it leads.`);
  }
}

const MAX_LINKS = 40;

/**
 * THE one look at the disk for one decision (#442). A decision (the permission callback's
 * decidePermission, the hook's shellAuthorityProblem) asks real(), spellings() and linkText() about
 * the same folders many times over: every protected place, every word, every spelling walks the
 * project's folders and the home folder component by component again. On Linux one callback decision
 * made about 1,300 of these file-system reads for about 95 distinct ones; on Windows each read is
 * slow, and one decision took 12–21 s on CI.
 *
 * So within one decision each path is read from the disk at most once: what it is (lstat: a link, a
 * folder, something else, or not there and why), a link's text (readlink) and its name as the OS
 * stores it (realpathSync.native). The answers live only while the decision runs and are dropped
 * when it returns, so the next decision reads the disk afresh: a link or file changed between two
 * decisions is always seen (test/authority/one-look.test.ts). Nothing is kept across decisions and no
 * timestamp is trusted (unlike StampCache, #369). Within a decision nothing Orchid does changes the
 * disk; another process may, and a decision was never atomic with respect to it (the OS sandbox is
 * the control there): the one look gives the decision one consistent view instead of several.
 *
 * A call outside any decision reads the disk every time, as before.
 */
interface Look {
  kind: Map<string, Kind>;
  text: Map<string, string | Error>;
  native: Map<string, string | Error>;
  /** Other answers read from the disk or git within the decision (lookOnce), by key. */
  answers: Map<string, unknown>;
}
/** What lstat says of a path: its type, or the error code (`ENOENT`, `ENOTDIR`, ...) it threw. */
type Kind = { type: "link" | "dir" | "other" } | { error: string | undefined };
let look: Look | undefined;

/**
 * Run one decision with one look at the disk (see Look). Nested calls share the outer look; the look
 * is dropped when the outermost call returns or throws.
 */
export function oneLook<T>(decide: () => T): T {
  if (look) return decide();
  look = { kind: new Map(), text: new Map(), native: new Map(), answers: new Map() };
  try {
    return decide();
  } finally {
    look = undefined;
  }
}

/**
 * `compute()` once per decision for `key` (one look, see Look): for an answer a decision asks many
 * times that reads the disk or git, such as the places of a project (places.ts projectPlaces). Outside
 * a decision it is computed every time. An answer `compute` throws is not kept.
 */
export function lookOnce<T>(key: string, compute: () => T): T {
  if (!look) return compute();
  if (look.answers.has(key)) return look.answers.get(key) as T;
  const value = compute();
  look.answers.set(key, value);
  return value;
}

/** lstat of `p`, once per decision. */
function kindOf(p: string): Kind {
  const known = look?.kind.get(p);
  if (known) return known;
  let k: Kind;
  try {
    const st = lstatSync(p);
    k = { type: st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "other" };
  } catch (e) {
    k = { error: (e as NodeJS.ErrnoException).code };
  }
  look?.kind.set(p, k);
  return k;
}

/** A failed lookup cannot establish that a word is link-free (#678). */
export function mayBeLink(file: string): boolean {
  const k = kindOf(file);
  return "error" in k ? k.error !== "ENOENT" : k.type === "link";
}

/** Both the hook and the supervisor must give a verdict even if a path check throws (#678).
 * Never echo an exception message here: it can contain the entire input word. */
export function checkedDecision<T>(decide: () => T, deny: (reason: string) => T): T {
  try {
    return oneLook(decide);
  } catch {
    return deny("Orchid could not finish checking this request. Check the path lengths, permissions and links before trying again.");
  }
}

/** readlink of `p`, once per decision; throws as readlinkSync does. */
function readLink(p: string): string {
  return once(look?.text, p, () => readlinkSync(p));
}

/** realpathSync.native of `p`, once per decision; throws as it does. */
function nativeReal(p: string): string {
  return once(look?.native, p, () => realpathSync.native(p));
}

function once(memo: Map<string, string | Error> | undefined, p: string, read: () => string): string {
  const known = memo?.get(p);
  if (known !== undefined) {
    if (known instanceof Error) throw known;
    return known;
  }
  try {
    const v = read();
    memo?.set(p, v);
    return v;
  } catch (e) {
    memo?.set(p, e instanceof Error ? e : new Error(String(e)));
    throw e;
  }
}
const SEP = process.platform === "win32" ? /[\\/]/ : /\//;
const parts = (p: string) => p.split(SEP).filter((s) => s !== "" && s !== ".");

/**
 * The one resolver for "where does this path really lead", as the OS would walk it: component by
 * component from the left, following every symlink (a dangling one too, to where it points) before
 * the components after it are read, so `link/..` is the link target's parent, not the link's
 * folder. Nothing is normalised as text first. Components past the last existing one are kept as
 * written. Throws UnresolvablePath past 40 links, so a loop is refused, never judged as written.
 *
 * Each existing component takes its on-disk letter case (#131): on a case-insensitive file system
 * (macOS, Windows) `.ORCHID/backup.git` is `.orchid/backup.git`. The components not made yet keep
 * the case they were given; pathKey() folds that for every rule, in one place (#180). On Windows
 * a drive root is the folder it maps to (driveRoot), and the result is also the one spelling the
 * OS reports for the folder (see longForm), whatever form it was given.
 */
export function real(p: string): string {
  // The standard streams are the command's own: a write there is no path through the checker's.
  if (STREAMS.test(p)) return p;
  const out = longForm(walk(plainForm(p)));
  if (process.platform === "win32") {
    // A symlink can lead to a UNC path (or the OS can spell a mapped drive as one): refused as one given.
    if (UNC_START.test(out)) throw new UnresolvablePath(p, UNC_WHY);
    // Every component that exists now has its stored name; one that ends in a dot or space is a
    // name not made yet. Win32 drops those (`a.json.` writes `a.json`), but Git Bash keeps them
    // under another name and `\\?\` paths keep them as written, so which file it becomes depends
    // on who writes it: refused, rather than judged as one of them (#180).
    if (out.split(/[\\/]/).some((c) => /[. ]$/.test(c))) throw new UnresolvablePath(p, TRAILING_WHY);
  }
  return out;
}

const TRAILING_WHY = "has a name ending in a dot or space, which Windows may drop or keep depending on the program writing it";

/**
 * A path as the rules that judge it by name compare it (#180, #164): the protected-path rules
 * (paths.ts protectedHit), the credential paths, the `.orchid/` check of the shell. On Windows and macOS a file
 * system ignores case, so `.CLAUDE\Settings.json` is `.claude/settings.json`, and on Windows a
 * name's trailing dots and spaces are dropped. real() settles both for the components that exist;
 * this settles them for the rest and for a path judged as written. A rule compares the key of the
 * path with the key of its own names, never the raw text.
 *
 * `fold` says whose file system: "host" (the default) folds as this machine's does, for a path an
 * agent writes here. "any" folds as the widest of them does (Windows' rules, with `\\` a separator
 * and case folded both ways), for a name in a git tree, which is checked out on every OS (#308):
 * it can only make more names meet a rule, never fewer.
 */
export type Fold = "host" | "any";
export function pathKey(p: string, fold: Fold = "host"): string {
  const os = fold === "any" ? "win32" : process.platform;
  if (os === "darwin") return p.toLowerCase();
  if (os !== "win32") return p;
  // Per component: `.` and `..` and a drive (`C:`) as they are; a stream (`.git::$INDEX_ALLOCATION`)
  // is its file; trailing dots and spaces dropped; case folded.
  const key = (fold === "any" ? p.replace(/\\/g, "/") : p)
    .split(/([\\/])/)
    .map((c) => (c === "." || c === ".." || c === "/" || c === "\\" || /^[A-Za-z]:$/.test(c) ? c : c.replace(/:.*$/, "").replace(/[. ]+$/, "")))
    .join("");
  // Windows compares upper-cased names (`ſ` is `S`), so the widest fold upper-cases first.
  return fold === "any" ? key.toUpperCase().toLowerCase() : key.toLowerCase();
}

/**
 * On Windows, `p` with a stream suffix dropped from its last part (`id_rsa::$DATA` is id_rsa): the
 * file a stream belongs to, for a check that reads (#180). real() refuses a stream as a write
 * target; a read of one reads its file. A `:` in any other part (past the drive, `\\?\C:` too)
 * names no file, and a stream of `.` or `..` none Orchid reads: `p` is returned as it is, which
 * real() refuses. Elsewhere `p` as it is.
 */
export function streamless(p: string): string {
  if (process.platform !== "win32") return p;
  const head = /^(?:[\\/]{2}[?.][\\/]|\\\?\?\\)?[A-Za-z]:(?=[\\/]|$)/.exec(p)?.[0] ?? "";
  const parts = p.slice(head.length).split(/([\\/])/);
  const last = parts.length - 1;
  if (parts.some((c, i) => i < last && c.includes(":"))) return p;
  const file = parts[last]!.replace(/:.*$/, "");
  if (file === parts[last] || file === "" || file === "." || file === "..") return p;
  parts[last] = file;
  return head + parts.join("");
}

/**
 * Where a path stops being literal (#226): the index of its first glob character (`*`, `?`, `[`,
 * `{`) or unexpanded variable (`$`) that is not marked literal (LIT, src/shell/glob.ts), or -1 for a
 * plain path. On Windows the device prefixes
 * (`\\?\`, `\\.\`, `\??\`) are not globs: their `?` is skipped, so `\\?\C:\x` is plain.
 */
export function globStart(p: string): number {
  const skip = process.platform === "win32" ? (DEVICE.exec(p)?.[0].length ?? 0) : 0;
  // A character marked literal in a glob source (src/shell/glob.ts) is no glob.
  return unmarked(p, "*?[{$", skip);
}

/**
 * Whether `inner` is `outer` or under it, both compared by pathKey (on Windows and macOS letter
 * case does not count): the one comparison every protected-path rule makes (#180, #226).
 */
export function within(inner: string, outer: string): boolean {
  const a = pathKey(inner);
  const b = pathKey(outer);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** How one place lies against another (placeOverlap): the same place, inside it, or holding it. */
export type PlaceOverlap = "same" | "inside" | "contains";

/**
 * THE one comparison of two places that may not overlap (#410; #317 class 5): `a` is the same place
 * as `b`, lies inside it, or contains it, or undefined when neither holds the other. Both are
 * resolved as real() walks them (links followed, `..` taken after the link, on-disk letter case),
 * then compared by within() (pathKey: case folded where the disk folds it, either separator on
 * Windows, a trailing separator ignored), so `w` and `w2` are apart. A path real() cannot resolve (a
 * link loop, a UNC path) is compared by its text, made absolute with `.` and `..` folded
 * (path.resolve), not by where it leads: it is still compared rather than skipped, but a link in it
 * is not followed, so another spelling of the same folder may not match it.
 * The place rule (src/ledger/stream-place.ts holderConflict) and placeTaken (src/git/admin.ts) ask
 * only this; a static guard in test/ledger/stream-place.test.ts keeps it the only one.
 */
export function placeOverlap(a: string, b: string): PlaceOverlap | undefined {
  const x = placeOf(a);
  const y = placeOf(b);
  if (pathKey(x) === pathKey(y)) return "same";
  if (within(x, y)) return "inside";
  if (within(y, x)) return "contains";
  return undefined;
}

/**
 * A place where it really leads (real()), or its text made absolute (path.resolve) when that cannot
 * be told. The path is made absolute without folding `..` first: `a/link/..` is the link target's
 * parent, as the OS walks it, not `a`.
 */
function placeOf(p: string): string {
  const abs = path.isAbsolute(p) ? p : process.cwd() + path.sep + p;
  return tryReal(abs) ?? path.resolve(p);
}

/** `\\?\`, `\\.\` (either slash) and `\??\`: Windows' prefixes that pass a path to the OS as it is. */
const DEVICE = /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]/;
/** The start of a UNC path (`\\server\share`), in either slash. */
const UNC_START = /^[\\/]{2}/;
const UNC_WHY = "is a network (UNC) path, which can be this machine under any name, so Orchid cannot tell where it leads";

/**
 * On Windows, the path in its plain drive form (#180). The long-path and device prefixes
 * (`\\?\C:\x`, `\\.\C:\x`, `\??\C:\x`) name the same file as `C:\x`; the protected-path rules
 * compare the plain form, so every spelling is brought to it here, once. A UNC path
 * (`\\server\share`, `\\?\UNC\server\share`) is refused as unresolvable: this machine answers to
 * more names than can be listed (`\\127.1\C$`, `\\0x7f.1\C$`, its FQDN or LAN IP, any share of a
 * project folder), so no UNC path is judged as written. So is a device path that names no drive
 * (`\\?\Volume{...}`, `\\.\PhysicalDrive0`, GLOBALROOT). Elsewhere a path is returned as it is.
 */
function plainForm(p: string): string {
  if (process.platform !== "win32") return p;
  const device = DEVICE.exec(p);
  if (device) {
    const rest = p.slice(device[0].length);
    if (/^UNC[\\/]/i.test(rest)) throw new UnresolvablePath(p, UNC_WHY);
    if (/^[A-Za-z]:([\\/]|$)/.test(rest)) return rest.length === 2 ? rest + "\\" : rest;
    throw new UnresolvablePath(p, "is a Windows device path that names no drive");
  }
  if (UNC_START.test(p)) throw new UnresolvablePath(p, UNC_WHY);
  return p;
}

/**
 * The rest of Windows' spellings (#16), past what onDiskCase settles. walk() gives each existing
 * component its on-disk name, which is also the long form of an 8.3 short name (`RUNNER~1` is
 * `runneradmin`), so two things are left here: the drive root, which walk() starts from as given
 * (`c:\` and `C:\`), and a short name onDiskCase could not read (it keeps the name as written
 * when the OS refuses, so a `~` is left): then the existing part is spelled by the OS as a whole.
 * Elsewhere a path has one spelling.
 */
function longForm(p: string): string {
  if (process.platform !== "win32") return p;
  const root = path.parse(p).root;
  // A drive letter is case-insensitive: one case for it.
  const q = /^[a-z]:/.test(root) ? root[0]!.toUpperCase() + p.slice(1) : p;
  if (!q.includes("~")) return q;
  let head = q;
  const rest: string[] = [];
  for (;;) {
    try {
      head = nativeReal(head);
      break;
    } catch {
      const up = path.dirname(head);
      if (up === head) return q;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
  return rest.length ? path.join(head, ...rest) : head;
}

/**
 * On Windows, the folder a drive root really is (#180): `subst S: C:\proj` makes `S:\x` the file
 * `C:\proj\x`, and realpathSync.native (GetFinalPathNameByHandle) says so, as it spells a mapped
 * network drive as its UNC path (refused in real()). A drive that leads nowhere is refused: a
 * command can map it (`subst Q: C:\proj && echo > Q:\.orchid\orchid.db`) before it writes.
 */
function driveRoot(root: string, p: string): string {
  if (process.platform !== "win32") return root;
  try {
    return nativeReal(root);
  } catch {
    throw new UnresolvablePath(p, "is on a drive that does not exist, which a command could map (subst) to any folder");
  }
}

/**
 * Linux's per-process links (#226 rounds 15 and 16): /proc/<pid>/cwd, root, exe, fd/<n>, map_files/<x>
 * and the same under a task, /proc/self and /proc/thread-self, and /dev/fd and /dev/stdin, which lead
 * into /proc/self/fd. Each leads where the process OPENING it is, and a path through one is no
 * regular path: Orchid refuses it rather than model where it lands (the ADR
 * 2026-12-08-configured-readers-refuse-irregular-forms.md, "the irregular-path class"). Round 15
 * judged the text after the link by name, as if it were the checkout's; that followed no link in it
 * and ignored the command's folder, and round 16 wrote .claude/settings.json through
 * `/proc/self/cwd/lc/settings.json`. So: real() never follows one, and `processPath` says whether a
 * path names one, for every check of a write (bash.ts writeProblem) and a read (permissions.ts).
 */
const MAGIC_LINK = /^\/proc\/[^/]+(\/task\/[^/]+)?\/(cwd|root|exe|fd\/[^/]+|map_files\/[^/]+)$/;
/** THE reason a path through one is refused, in every check that refuses it. */
export const PROCESS_WHY = "goes through /proc or /dev/fd, which lead to wherever the process that opens them is";
/** The standard streams by their names, which real() returns as they are. */
const STREAMS = /^\/dev\/(stdin|stdout|stderr|fd\/[012])$/;
/** Whether a path is a standard stream by its name (/dev/stdin, /dev/fd/0 ...): the command's own input or output, no file. */
export const standardStream = (p: string): boolean => STREAMS.test(p);
/** The streams a write may name: what the command prints. */
const WRITE_STREAMS = /^\/dev\/(stdout|stderr|fd\/[12])$/;

/**
 * Whether an absolute path goes through a per-process link, as written or with `.` and `..` folded
 * (`/dev/fd/../../proc/self/cwd/x`, `/tmp/../proc/self/cwd`). For a write, anything under /proc and
 * /dev/fd counts, and /dev/stdin, but /dev/stdout, /dev/stderr, /dev/fd/1 and /dev/fd/2 do not (what
 * the command prints). For a read, the links themselves and what is under them (`/proc/cpuinfo` is
 * no link) and not the standard streams. A link elsewhere that leads into /proc is refused by real(),
 * which stops at the per-process link it meets.
 */
export function processPath(p: string, use: "write" | "read"): boolean {
  if (!/^[\\/]/.test(p)) return false;
  const raw = p.split(/[\\/]+/).filter((x) => x !== "" && x !== ".");
  const folded = path.posix.resolve("/" + raw.join("/")).split("/").filter((x) => x !== "");
  return [raw, folded].some((s) => {
    const text = "/" + s.join("/");
    if (use === "write" ? WRITE_STREAMS.test(text) : STREAMS.test(text)) return false;
    if (s[0] === "dev") return s[1] === "fd" || (use === "write" && s[1] === "stdin");
    if (s[0] !== "proc") return false;
    if (use === "write") return true;
    const j = s[2] === "task" ? 4 : 2;
    return s[1] === "thread-self" || ["cwd", "root", "exe", "fd", "map_files"].includes(s[j] ?? "") || (s[2] === "task" && s.length > 4);
  });
}

/**
 * Every spelling of a path the OS walks on its way to it (#317 class 1, round 19): the path as given,
 * then the path after each link on disk is followed, component by component as real() walks it
 * (`..` kept as written after the link, as the OS reads it), and real()'s answer. A question about
 * what a line does to a path must be asked of each: `rr/x` with `rr -> r` on disk is also `r/x`.
 * A path real() refuses (a loop, a per-process link) gives the spellings walked before it stopped;
 * every check refuses it through real() anyway.
 */
/**
 * A symbolic link's text as the OS stores it, letter for letter, or undefined when `p` is no link (or
 * is not there). Read only (round 20: a hard link to a symbolic link carries this text to a new folder,
 * line-disk.ts relocated). Here so that every look at where a link leads stays in this file.
 */
export function linkText(p: string): string | undefined {
  const k = kindOf(p);
  if (!("type" in k) || k.type !== "link") return undefined;
  try {
    return readLink(p);
  } catch {
    return undefined;
  }
}

/**
 * Every symbolic link at or under `root`, walked without following any (round 22): a runner hands each
 * entry under its start folder to a program that follows it (`find out -exec cat {} +`). Where each
 * leads is the caller's to judge: real() and the link's own text (linkText). An empty list for a root
 * that is not there; undefined past `cap` entries or a folder that can't be listed, which the caller
 * reads as "may reach anything".
 */
export function linksUnder(root: string, cap: number): string[] | undefined {
  const links: string[] = [];
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    if (++seen > cap) return undefined;
    const k = kindOf(p);
    if (!("type" in k)) {
      if (k.error === "ENOENT" || k.error === "ENOTDIR") continue;
      return undefined;
    }
    if (k.type === "link") links.push(p);
    else if (k.type === "dir") {
      try {
        for (const name of readdirSync(p)) stack.push(path.join(p, name));
      } catch {
        return undefined;
      }
    }
  }
  return links;
}

export function spellings(p: string): string[] {
  const out = [p];
  try {
    walk(plainForm(p), (s) => out.push(s));
    out.push(real(p));
  } catch (e) {
    if (!(e instanceof UnresolvablePath)) throw e;
  }
  return [...new Set(out)];
}

function walk(p: string, seen?: (spelling: string) => void): string {
  const abs = path.isAbsolute(p) ? p : process.cwd() + path.sep + p;
  const root = path.parse(abs).root;
  let done = driveRoot(root, p);
  // `..` never climbs above a root: on a subst drive `S:\..` is still `S:\`, not the parent of the folder S: maps to.
  let floor = done;
  const todo = parts(abs.slice(root.length));
  let links = 0;
  while (todo.length) {
    const part = todo.shift() as string;
    if (part === "..") {
      if (done !== floor) done = path.dirname(done);
      continue;
    }
    const next = path.join(done, part);
    let target: string | undefined;
    const k = kindOf(next);
    const exists = "type" in k;
    if (exists && k.type === "link") {
      try {
        target = readLink(next);
      } catch {
        target = undefined;
      }
    }
    if (target === undefined) {
      done = exists ? onDiskCase(done, next) : next;
      // A `:` in a Windows file name names an alternate data stream (`.orchid::$INDEX_ALLOCATION`
      // is the folder, `orchid.db:x` a stream of the file): one the OS did not resolve to its file is refused.
      if (process.platform === "win32" && path.basename(done).includes(":")) throw new UnresolvablePath(p, "names an alternate data stream (a `:` in a file name)");
      continue;
    }
    if (++links > MAX_LINKS) throw new UnresolvablePath(p);
    if (MAGIC_LINK.test(next.split(path.sep).join("/"))) throw new UnresolvablePath(p, PROCESS_WHY);
    // A relative target is read from the link's own folder (`done`); an absolute one from its root.
    if (path.isAbsolute(target)) {
      const top = path.parse(target).root;
      done = floor = driveRoot(top, p);
      todo.unshift(...parts(target.slice(top.length)));
    } else {
      todo.unshift(...parts(target));
    }
    if (seen) seen(todo.length === 0 ? done : done.endsWith(path.sep) ? done + todo.join(path.sep) : done + path.sep + todo.join(path.sep));
  }
  return done;
}

/**
 * `next` (an existing entry of the resolved folder `done`, not a link) with its name as the file
 * system stores it. realpathSync.native returns the on-disk case on macOS and Windows (and the
 * long form of a Windows 8.3 name); only its last component is taken, since `done` is settled.
 */
function onDiskCase(done: string, next: string): string {
  try {
    return path.join(done, path.basename(nativeReal(next)));
  } catch {
    return next;
  }
}

/** real(), or undefined when the path cannot be resolved; the caller must treat that as a refusal. */
export function tryReal(p: string): string | undefined {
  try {
    return real(p);
  } catch (e) {
    if (e instanceof UnresolvablePath) return undefined;
    throw e;
  }
}

/**
 * Two paths that lead to the same place, links followed and, on Windows, whatever their spelling
 * (short or long names, case, `/` or `\`). One that cannot be resolved matches nothing.
 */
export function samePlace(a: string, b: string): boolean {
  const x = tryReal(a);
  return x !== undefined && x === tryReal(b);
}
