import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, rmSync, type Stats, writeSync } from "node:fs";
import path from "node:path";
import { windowsProgram } from "../shell/system-program.js";

/**
 * The one writer and the one reader of Orchid's private files (#303, #317): the secrets file, the
 * running-dir record, the dashboard's one-time link, its request file, its setting and the
 * forwarding page. Nothing in src/ writes or reads one of them another way
 * (test/setup/private-file-guard.test.ts).
 *
 * It rewrites a file in place and never replaces it. On Linux the agents' sandbox hides a single
 * file by mounting /dev/null over it; a rename onto the file (the old temp-and-rename write)
 * detaches that mount in every sandbox already running, and their commands then read the new
 * file. Writing into the same inode keeps every mount where it is.
 */

/** What a program run without a shell left: its exit code and output. */
export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface PrivateFileOptions {
  /** Default process.platform. */
  platform?: NodeJS.Platform;
  /** Runs a program without a shell (Windows: whoami, icacls, each by its absolute path, #237). */
  run?: (cmd: string, args: string[]) => CommandResult;
  /** Unused: kept so callers that pass it still compile. A bare %USERNAME% is never used (#188). */
  env?: NodeJS.ProcessEnv;
  /**
   * "private" (default): the folder is made yours alone (makePrivateFolder), even one that was
   * there; only for Orchid's own folders (orchidPrivateDirs). "as-is": a folder that is there must
   * be real and is left as it is, since it may be the owner's (ORCHID_ENV_FILE in a folder of
   * theirs, an extraWrite folder), which Orchid must not close to others (#303); one that is not
   * there is made, yours alone, as "private" makes it.
   */
  folder?: "private" | "as-is";
  /**
   * Make the file, empty of anything but `body`, only when it is not there; a file that is there
   * is left untouched. For `orchid supervise`, which makes the secrets file before any sandbox
   * starts so the sandbox hides a real file (prepareSecretsFile in src/setup/env.ts).
   */
  ifAbsent?: boolean;
  /** What the owner does after fixing what the write refused: default "save again". */
  again?: string;
  /** Stands in for opening the file (tests). */
  openFile?: typeof openSync;
}

function runFile(cmd: string, args: string[]): CommandResult {
  try {
    const stdout = execFileSync(cmd, args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status?: number | null; stdout?: string; stderr?: string; message?: string };
    return { status: err.status ?? null, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? err.message ?? "") };
  }
}

/**
 * Who you are to Windows' ACLs: your SID from `whoami /user`. Never %USERNAME%: a bare name without
 * its domain can name another account, so without the SID the write fails (#188).
 */
function windowsUser(o: PrivateFileOptions): string {
  const r = (o.run ?? runFile)(windowsProgram("System32\\whoami.exe", "win32"), ["/user", "/fo", "csv", "/nh"]);
  const sid = r.status === 0 ? /S-1-[0-9-]+/.exec(r.stdout)?.[0] : undefined;
  if (sid) return `*${sid}`;
  throw new Error(`Orchid could not tell who you are to make a file private (whoami /user: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}).`);
}

/**
 * Windows: make a file, or a folder and what it will hold, readable only by you. icacls grants you
 * alone full control first, then removes the inherited entries: done the other way, a failed grant
 * would leave a folder no one can open (#188). It stops other accounts, not programs running as
 * you, agents included (docs/guide/authority.md#on-native-windows).
 */
function restrictToYou(target: string, folder: boolean, user: string, o: PrivateFileOptions): void {
  for (const args of [["/grant:r", `${user}:${folder ? "(OI)(CI)F" : "F"}`], ["/inheritance:r"]]) {
    const r = (o.run ?? runFile)(windowsProgram("System32\\icacls.exe", "win32"), [target, ...args]);
    if (r.status !== 0) throw new Error(`icacls could not make ${target} private to you (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`);
  }
}

/** The folder must be a real folder, not a link to somewhere else. */
function checkRealFolder(dir: string): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symlink; Orchid writes private files only into a real folder. Replace it with a folder.`);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder.`);
}

/** The folder must be a real folder of yours, not a link to somewhere else; on Linux and macOS it is made 0700. */
function checkPrivateFolder(dir: string, platform: NodeJS.Platform): void {
  checkRealFolder(dir);
  if (platform === "win32") return;
  if (process.getuid && lstatSync(dir).uid !== process.getuid()) throw new Error(`${dir} belongs to another user; Orchid writes private files only into a folder of yours.`);
  chmodSync(dir, 0o700);
}

/**
 * Make `dir` (and the folders above it it needs) a real folder of yours that only you open: 0700 on
 * Linux and macOS, even a folder that was there; on Windows the folders this makes are restricted
 * to you, and removed again on any failure so the next call restricts them afresh (#188).
 */
export function makePrivateFolder(dir: string, platform: NodeJS.Platform = process.platform, o: PrivateFileOptions = {}, user = platform === "win32" ? windowsUser(o) : "", existing: "private" | "as-is" = "private"): void {
  // The first folder made, when this made any: everything under it is this call's.
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A folder that was there and is not Orchid's own is left as it is: never chmodded (#303).
  if (made === undefined && existing === "as-is") return checkRealFolder(dir);
  try {
    checkPrivateFolder(dir, platform);
    if (made !== undefined && platform === "win32") restrictToYou(dir, true, user, o);
  } catch (e) {
    if (made !== undefined) rmSync(made, { recursive: true, force: true });
    throw e;
  }
}

/** O_NOFOLLOW where the OS has it (not Windows, where the file is checked with lstat first). */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/** O_NONBLOCK where the OS has it: a named pipe (FIFO) at the path is opened without waiting for the other end, then refused. */
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/** What `st` is, in plain words, for a refusal. */
function kindOf(st: Stats): string {
  if (st.isSymbolicLink()) return "a symlink";
  if (st.isDirectory()) return "a folder";
  if (st.isSocket()) return "a socket";
  if (st.isFIFO()) return "a named pipe (FIFO)";
  if (st.isCharacterDevice() || st.isBlockDevice()) return "a device";
  return "not a regular file";
}

/** `file` is not a regular file: what it is, and what to do. */
function notAFile(file: string, kind: string, again: string): Error {
  return new Error(`${file} is ${kind}, not a regular file; Orchid keeps its private files only in regular files. Move it out of the way, then ${again}.`);
}

/** A symlink at `file`: delete it, then do it again. */
function linkThere(file: string, again: string): Error {
  return new Error(`${file} is a symlink; Orchid writes its private files only as real files. Delete the link, then ${again}.`);
}

/**
 * What a failed open (or stat, or read) of a private file found at the path (#317 class 4): never
 * judged by the errno alone, because the errno differs by OS (a socket opened with O_NONBLOCK is
 * ENXIO on Linux and EOPNOTSUPP on macOS). The path is lstat'd and classified by what is there:
 * nothing, a symlink, or something that is not a regular file (a folder, a socket, a named pipe, a
 * device). The errno decides only when lstat finds a regular file ("denied" for no permission,
 * else "other": an errno claiming a socket or a folder there means the path changed meanwhile) or
 * when lstat itself fails. The one classifier for writePrivateFile's openError and readFailure.
 */
export type OpenFailure = { kind: "missing" } | { kind: "link" } | { kind: "not-file"; what: string } | { kind: "denied"; code: string } | { kind: "other" };

/** Errnos for no permission, which last until the owner acts. */
const DENIED_ERRNOS = new Set(["EACCES", "EPERM"]);

export function openFailure(file: string, e: unknown): OpenFailure {
  const code = (e as NodeJS.ErrnoException).code;
  let st: Stats;
  try {
    st = lstatSync(file);
  } catch (le) {
    const lcode = (le as NodeJS.ErrnoException).code;
    if (lcode === "ENOENT" || lcode === "ENOTDIR") return { kind: "missing" };
    return byErrno(code);
  }
  if (st.isSymbolicLink()) return { kind: "link" };
  if (!st.isFile()) return { kind: "not-file", what: kindOf(st) };
  if (code === "ENOENT") return { kind: "missing" };
  if (code && DENIED_ERRNOS.has(code)) return { kind: "denied", code };
  return { kind: "other" };
}

/** Only when lstat could not look: the errno, the best there is. */
function byErrno(code: string | undefined): OpenFailure {
  if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
  if (code === "ELOOP" || code === "EMLINK") return { kind: "link" };
  if (code === "EISDIR") return { kind: "not-file", what: "a folder" };
  if (code === "ENXIO" || code === "EOPNOTSUPP") return { kind: "not-file", what: "a socket or a named pipe (FIFO)" };
  if (code && DENIED_ERRNOS.has(code)) return { kind: "denied", code };
  return { kind: "other" };
}

/** An error from opening `file`, in plain words where what is at the path says what is wrong. */
function openError(file: string, e: unknown, again: string): Error {
  const found = openFailure(file, e);
  if (found.kind === "link") return linkThere(file, again);
  if (found.kind === "not-file") return notAFile(file, found.what, again);
  return e as Error;
}

/**
 * Open `file` to rewrite it: the file that is there, never through a link, else a new one made
 * exclusively (so nothing planted meanwhile is written through). `made` says which.
 */
function openForRewrite(file: string, platform: NodeJS.Platform, again: string, ifAbsent: boolean, open: typeof openSync = openSync): { fd: number; made: boolean } | undefined {
  if (platform === "win32" || !NOFOLLOW) {
    // No O_NOFOLLOW here: a link at the file is refused by name first.
    try {
      if (lstatSync(file).isSymbolicLink()) throw linkThere(file, again);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  if (!ifAbsent) {
    try {
      return { fd: open(file, constants.O_WRONLY | NOFOLLOW | NONBLOCK), made: false };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw openError(file, e, again);
    }
  }
  try {
    return { fd: open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW | NONBLOCK, 0o600), made: true };
  } catch (e) {
    // Made meanwhile, or already there: with ifAbsent, what is there is left alone.
    if (ifAbsent && (e as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw openError(file, e, again);
  }
}

/**
 * Why the open file is not one Orchid may rewrite, or undefined: a regular file, with one name
 * (a hard link would carry the secret to another name), and on Linux and macOS owned by you.
 */
function notRewritable(file: string, fd: number, platform: NodeJS.Platform, again: string): Error | undefined {
  const st = fstatSync(fd);
  if (!st.isFile()) return notAFile(file, kindOf(st), again);
  if (st.nlink !== 1) return new Error(`${file} has ${st.nlink} names (hard links), so the secret would be readable under the other name too. Orchid did not write it. Find the other name and delete it, then ${again}.`);
  if (platform !== "win32" && process.getuid && st.uid !== process.getuid()) return new Error(`${file} belongs to another user. Orchid did not write it. Delete it, then ${again}.`);
  return undefined;
}

/**
 * Write a file only you can read, in place. The folder must be a real folder; it is made yours
 * alone ("private", the default: 0700 on Linux and macOS, even a folder that was there; on Windows
 * the folders this makes are restricted to you and removed again on any failure) or, when it was
 * there, left as it is ("as-is", for a folder that may be the owner's, #303).
 *
 * The file that is there is opened without following a link (O_NOFOLLOW) and must be a regular
 * file of yours with one name; one that is not there is made exclusively. It is made private
 * (0600, or icacls on Windows) before anything is written, so the body is never readable by others.
 *
 * Crash safety: the new body is written over the old one, padded with newlines to the old length,
 * and only then cut to its own length, so a crash between the two leaves the new body and blank
 * lines, which every reader of these files ignores. A crash inside the one write can leave part of
 * the new body over the old, and a reader during it can see the same: the price of not renaming,
 * which would unhide the file from running sandboxes. Readers go through readPrivateFile, which
 * reads until two reads agree or says "changing", and keep what they had when a file does not parse
 * (docs/decisions/2026-12-08-private-files-one-folder-for-both-sides.md).
 *
 * With `ifAbsent`, a file that is there is left untouched and nothing is written.
 */
export function writePrivateFile(file: string, body: string, o: PrivateFileOptions = {}): void {
  const platform = o.platform ?? process.platform;
  const again = o.again ?? "save again";
  const dir = path.dirname(file);
  const user = platform === "win32" ? windowsUser(o) : "";
  makePrivateFolder(dir, platform, o, user, o.folder ?? "private");
  const opened = openForRewrite(file, platform, again, o.ifAbsent === true, o.openFile);
  if (!opened) return;
  const { fd, made } = opened;
  let closed = false;
  try {
    const bad = notRewritable(file, fd, platform, again);
    if (bad) throw bad;
    if (platform === "win32") restrictToYou(file, false, user, o);
    else fchmodSync(fd, 0o600);
    const bytes = Buffer.from(body, "utf8");
    const old = fstatSync(fd).size;
    const padded = old > bytes.length ? Buffer.concat([bytes, Buffer.alloc(old - bytes.length, "\n")]) : bytes;
    let at = 0;
    while (at < padded.length) at += writeSync(fd, padded, at, padded.length - at, at);
    fsyncSync(fd);
    if (padded.length !== bytes.length) {
      ftruncateSync(fd, bytes.length);
      fsyncSync(fd);
    }
    closeSync(fd);
    closed = true;
  } catch (e) {
    if (!closed) closeSync(fd);
    // A file this call made and could not finish is removed; one that was there is left as it was.
    if (made) rmSync(file, { force: true });
    throw e;
  }
}

/**
 * What readPrivateFile found: nothing there; something Orchid must not read (with why); a file being
 * rewritten that never read the same twice ("changing": read it again later, never use a torn mix);
 * or the text.
 */
export type PrivateRead = { state: "none" } | { state: "bad"; reason: string } | { state: "changing"; reason: string } | { state: "ok"; text: string };

/** How many reads after the first readPrivateFile makes for two that agree. */
const READ_TRIES = 5;

/** All of the open file's bytes, read from the start. */
function readAll(fd: number): string {
  const chunks: Buffer[] = [];
  let at = 0;
  for (;;) {
    const buf = Buffer.alloc(Math.max(4096, fstatSync(fd).size - at + 1));
    const n = readSync(fd, buf, 0, buf.length, at);
    if (n === 0) break;
    chunks.push(buf.subarray(0, n));
    at += n;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** An error that passes: the read failed for a reason that may not last, so the caller (and the keeper) tries again. */
export class TransientReadError extends Error {}

/**
 * The one place a failed open, stat or read of a private file is classified, by what openFailure
 * finds at the path: nothing there; a lasting cause the owner must fix ("bad": a link, a socket, a
 * named pipe, a folder, a device, no permission); or anything else (EMFILE, ENFILE, EIO, EAGAIN,
 * EINTR, EBUSY, ENOMEM, unknown, or an errno that contradicts the regular file there), which throws
 * a plain Error so the process exits 1 and the keeper restarts it, never exit 78, which stops
 * Orchid for good.
 */
export function readFailure(file: string, e: unknown): PrivateRead {
  const found = openFailure(file, e);
  if (found.kind === "missing") return { state: "none" };
  if (found.kind === "link") return { state: "bad", reason: `${file} is a symlink` };
  if (found.kind === "not-file") return { state: "bad", reason: `${file} is ${found.what}, not a regular file` };
  if (found.kind === "denied") return { state: "bad", reason: `${file} cannot be read (${found.code})` };
  const code = (e as NodeJS.ErrnoException).code;
  throw new TransientReadError(`${file} could not be read for now (${code ?? (e as Error).message}); Orchid will try again`, { cause: e });
}

/**
 * Read one of Orchid's private files: the file that is there, never through a link (O_NOFOLLOW;
 * Windows checks with lstat first), never waiting on a named pipe (O_NONBLOCK), and only a
 * regular file (fstat on the descriptor read, so nothing swapped in is trusted); `check` may
 * refuse more (the running-dir record's owner and mode). Files are rewritten in place
 * (writePrivateFile), so a read during a write can see part of each body: it reads again until two
 * reads in a row agree, up to READ_TRIES more, and else says "changing". Every caller treats that
 * as unreadable for now and reads again later; a caller whose text does not parse keeps what it had.
 * `readAll` and `openFile` stand in for reading and opening the file (tests).
 */
export function readPrivateFile(file: string, o: { check?: (st: Stats) => string | undefined; readAll?: (fd: number) => string; openFile?: typeof openSync } = {}): PrivateRead {
  if (!NOFOLLOW) {
    try {
      if (lstatSync(file).isSymbolicLink()) return { state: "bad", reason: `${file} is a symlink` };
    } catch {
      return { state: "none" };
    }
  }
  let fd: number;
  try {
    fd = (o.openFile ?? openSync)(file, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    return readFailure(file, e);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: "bad", reason: `${file} is ${kindOf(st)}, not a regular file` };
    const bad = o.check?.(st);
    if (bad) return { state: "bad", reason: bad };
    const read = o.readAll ?? readAll;
    let text = read(fd);
    for (let tries = 0; tries < READ_TRIES; tries++) {
      const again = read(fd);
      if (again === text) return { state: "ok", text };
      text = again;
    }
    return { state: "changing", reason: `${file} is being rewritten: ${READ_TRIES + 1} reads in a row differed` };
  } catch (e) {
    return readFailure(file, e);
  } finally {
    closeSync(fd);
  }
}
