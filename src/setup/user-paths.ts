import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { osProcessProbe, type ProcessProbe } from "../jobs/process-probe.js";

/**
 * Orchid's places in the owner's home, defined once for both sides: the side that writes there
 * (src/setup/env.ts, src/dashboard-link.ts, src/release/omit.ts, src/streams/account.ts, src/jobs/queue.ts,
 * src/setup/empty-dir.ts) and the side that keeps agents
 * out (src/authority/sandbox.ts: the sandbox's denyRead/denyWrite and the restricted-mode and
 * Read-tool refusals). A path worked out in only one of the two is a hole.
 */

/**
 * A folder from the environment, only when it is an absolute path. The XDG spec says a relative
 * one is ignored, and it would resolve against each process's own working folder: the writer's
 * and the deny side's would differ (#188). APPDATA and LOCALAPPDATA are read the same way.
 */
export function envDir(value: string | undefined): string | undefined {
  return value && path.isAbsolute(value) ? value : undefined;
}

/** Orchid's private user folder, outside every repository: ~/.config/orchid ($XDG_CONFIG_HOME/orchid), or %APPDATA%\orchid on Windows. */
export function orchidUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  const appData = envDir(env.APPDATA);
  if (platform === "win32" && appData) return path.join(appData, "orchid");
  return path.join(envDir(env.XDG_CONFIG_HOME) ?? path.join(home, ".config"), "orchid");
}

/**
 * Every folder that may be Orchid's private user folder, for the deny side: the default
 * ~/.config/orchid, $XDG_CONFIG_HOME/orchid and %APPDATA%\orchid, each when set, whatever the
 * platform (another shell or the service may see a different environment; denying one too many
 * costs nothing). orchidUserDir is always one of them. It holds the secrets file and the
 * dashboard's one-time link.
 */
export function orchidPrivateDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs = [path.join(home, ".config", "orchid")];
  for (const d of [envDir(env.XDG_CONFIG_HOME), envDir(env.APPDATA)]) if (d) dirs.push(path.join(d, "orchid"));
  return [...new Set(dirs)];
}

/**
 * Where `orchid supervise` records the private folder it uses: in the default ~/.config/orchid,
 * which every deny list holds whatever its environment says (orchidPrivateDirs). The owner's shell
 * may set XDG_CONFIG_HOME where the service does not, or the other way round (#188).
 */
export function runningUserDirRecord(home: string = os.homedir()): string {
  return path.join(home, ".config", "orchid", "running-dir");
}

/** What `orchid supervise` records: its private folder, and its pid and start token, so a record left by a dead Orchid is told apart. */
export interface RunningRecord {
  dir: string;
  pid: number;
  /** The process's start time (src/jobs/process-probe.ts), so a reused pid is not taken for it; null where unknown. */
  token: string | null;
}

/**
 * The record as read: none; ok (to be used); stale (its Orchid is gone); or untrusted, with why.
 * Only an ok record is used.
 */
export type RunningRecordState = { state: "none" } | ({ state: "ok" | "stale" } & RunningRecord) | { state: "untrusted"; reason: string };

export interface RunningRecordOptions {
  /** Tells a live Orchid from a dead one. Default the OS's. */
  probe?: Pick<ProcessProbe, "alive">;
  /** The owner the record and its folder must have. Default this process's uid; tests pass another. */
  uid?: number;
}

/**
 * Why `p`, as `st` describes it, is not yours alone, or undefined when it is: not a symlink, of the
 * kind asked, owned by you and open to no one else (mode & 0o077 === 0). Owner and mode are not
 * checked on Windows, where they mean nothing; its ACLs are set by writePrivateFile.
 */
function notYoursAlone(p: string, st: Stats, kind: "file" | "folder", uid: number | undefined): string | undefined {
  if (st.isSymbolicLink()) return `${p} is a symlink`;
  if (kind === "file" ? !st.isFile() : !st.isDirectory()) return `${p} is not a ${kind}`;
  if (process.platform === "win32") return undefined;
  if (uid !== undefined && st.uid !== uid) return `${p} belongs to another user`;
  if ((st.mode & 0o077) !== 0) return `${p} is open to other users (mode ${(st.mode & 0o777).toString(8)})`;
  return undefined;
}

/**
 * The record file's text, judged on the very file read (#303 review, N1): opened without following
 * a link (O_NOFOLLOW; Windows, which lacks it, checks with lstat first) and checked with fstat on
 * that descriptor, so a file swapped in between a check and the read is never the one trusted.
 */
function readRecordFile(file: string, uid: number | undefined): { text: string } | { state: "none" } | { state: "untrusted"; reason: string } {
  if (!constants.O_NOFOLLOW) {
    try {
      if (lstatSync(file).isSymbolicLink()) return { state: "untrusted", reason: `${file} is a symlink` };
    } catch {
      return { state: "none" };
    }
  }
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO planted there is opened without waiting for a writer, then refused by fstat.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "none" };
    if (code === "ELOOP" || code === "EMLINK") return { state: "untrusted", reason: `${file} is a symlink` };
    return { state: "untrusted", reason: `${file} cannot be read` };
  }
  try {
    const bad = notYoursAlone(file, fstatSync(fd), "file", uid);
    if (bad) return { state: "untrusted", reason: bad };
    return { text: readFileSync(fd, "utf8") };
  } catch {
    return { state: "untrusted", reason: `${file} cannot be read` };
  } finally {
    closeSync(fd);
  }
}

/**
 * The running Orchid's record, judged (#303). An agent that could write it would point the owner's
 * dashboard commands at a folder it reads, so it is used only when the record and the folder it
 * names are yours alone (notYoursAlone), the folder is absolute and named orchid, and the Orchid
 * that wrote it still runs. Every agent is also kept from writing there (writeDeniedPaths in
 * src/authority/sandbox.ts).
 */
export function readRunningRecord(home: string = os.homedir(), o: RunningRecordOptions = {}): RunningRecordState {
  const file = runningUserDirRecord(home);
  const uid = o.uid ?? process.getuid?.();
  const read = readRecordFile(file, uid);
  if (!("text" in read)) return read;
  let rec: Partial<RunningRecord>;
  try {
    rec = JSON.parse(read.text) as Partial<RunningRecord>;
  } catch {
    return { state: "untrusted", reason: `${file} is not a record Orchid wrote` };
  }
  if (!rec || typeof rec.dir !== "string" || typeof rec.pid !== "number" || !(typeof rec.token === "string" || rec.token === null)) return { state: "untrusted", reason: `${file} is not a record Orchid wrote` };
  const dir = rec.dir;
  if (!path.isAbsolute(dir) || path.basename(dir) !== "orchid") return { state: "untrusted", reason: `${dir} is not an absolute path to a folder named orchid` };
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch {
    return { state: "untrusted", reason: `${dir} is not there` };
  }
  const badDir = notYoursAlone(dir, st, "folder", uid);
  if (badDir) return { state: "untrusted", reason: badDir };
  const record: RunningRecord = { dir, pid: rec.pid, token: rec.token ?? null };
  return { state: (o.probe ?? osProcessProbe).alive(rec.pid, rec.token) ? "ok" : "stale", ...record };
}

/** The private folder the running Orchid recorded, when the record is to be trusted (readRunningRecord). */
export function runningUserDir(home: string = os.homedir(), o: RunningRecordOptions = {}): string | undefined {
  const r = readRunningRecord(home, o);
  return r.state === "ok" ? r.dir : undefined;
}

/**
 * The private folder the owner's commands use for what they share with the running Orchid (the
 * dashboard's link, its request and its setting): the one the running Orchid recorded, which its
 * sandbox denies, else this environment's. Written by recordRunningUserDir (src/setup/env.ts).
 */
export function ownerUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return runningUserDir(home) ?? orchidUserDir(env, platform, home);
}

/** The secrets file: ORCHID_ENV_FILE when it is an absolute path (a relative one is ignored, as XDG folders are), normalised as the deny side resolves it; else .env in Orchid's folder. */
export function orchidEnvFile(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  const named = envDir(env.ORCHID_ENV_FILE);
  return named ? path.resolve(named) : path.join(orchidUserDir(env, platform, home), ".env");
}

/** Its spelling for comparing: links resolved where it exists. */
function realOrResolved(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** True when `dir` is `p` or holds it, as written or where links lead. */
export function holds(dir: string, p: string): boolean {
  return [path.resolve(p), realOrResolved(p)].some((at) => [path.resolve(dir), realOrResolved(dir)].some((d) => {
    const rel = path.relative(d, at);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }));
}

/**
 * The folder's own checks for secretsFolderIsOrchids: not the file system's root, not your home or
 * a folder holding it, holding none of `places` or the temp folder, and, when it is there, a real
 * folder of yours (not /etc).
 */
function couldBeOrchids(dir: string, home: string, places: string[], tmp: string): boolean {
  if (path.parse(dir).root === dir) return false;
  if ([home, tmp, ...places].some((p) => holds(dir, p))) return false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const uid = process.getuid?.();
    if (process.platform !== "win32" && uid !== undefined && st.uid !== uid) return false;
  } catch {
    // Not there yet: Orchid makes it, as yours.
  }
  return true;
}

/**
 * The one rule (#303, #317) for whether the secrets file's folder holds nothing but Orchid's files:
 * one of Orchid's own folders (orchidPrivateDirs), or a folder that holds the secrets file and
 * nothing else (or is not there yet) and passes couldBeOrchids: not `/`, not your home or above it,
 * holding none of `places` (the project, its worktrees and checks, what agents may write) or the
 * temp folder, and a real folder of yours. Such a folder is denied to agents whole and made 0700;
 * any other (a populated ~/.config, your home, /etc) is shared: only the file is denied, by name, the
 * folder is left as it is, and `orchid doctor` warns. The deny side (envFileDenies), the writer
 * (writeEnvFile in src/setup/env.ts) and the doctor (envFileCheck) all ask this.
 */
export function secretsFolderIsOrchids(file: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), places: string[] = [], tmp: string = os.tmpdir()): boolean {
  const dir = path.dirname(path.resolve(file));
  if (orchidPrivateDirs(env, home).some((d) => path.resolve(d) === dir)) return true;
  if (!couldBeOrchids(dir, home, places, tmp)) return false;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return true; // Not there yet: Orchid makes it, private.
  }
  return names.every((n) => n === path.basename(file));
}

/**
 * What the sandbox and Orchid's checks deny for the secrets file: the file and its folder when the
 * folder holds nothing but Orchid's files (secretsFolderIsOrchids), else the file alone, so the
 * project and the rest of a shared folder stay readable. Orchid's own folder holds every private
 * file and is denied whole anyway (orchidPrivateDirs).
 */
export function envFileDenies(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), places: string[] = [], tmp: string = os.tmpdir()): string[] {
  const file = orchidEnvFile(env, process.platform, home);
  return secretsFolderIsOrchids(file, env, home, places, tmp) ? [file, path.dirname(file)] : [file];
}

/**
 * Orchid's machine state, outside every repository: the job queue, the account database (usage
 * readings and spend across all projects) and update requests. ~/.local/state/orchid
 * ($XDG_STATE_HOME/orchid), or %LOCALAPPDATA%\orchid on Windows.
 */
export function orchidStateDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  const localAppData = envDir(env.LOCALAPPDATA);
  if (platform === "win32" && localAppData) return path.join(localAppData, "orchid");
  return path.join(envDir(env.XDG_STATE_HOME) ?? path.join(home, ".local", "state"), "orchid");
}

/**
 * An empty folder in the machine-state folder, which no agent writes or reads (#184): git's hooks
 * folder on Windows and the working folder of tools Orchid runs outside any project. Made and
 * checked by src/setup/empty-dir.ts.
 */
export function orchidEmptyDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return path.join(orchidStateDir(env, platform, home), "empty");
}

/** Every folder that may be the machine-state folder, for the deny side (as orchidPrivateDirs). orchidStateDir is always one of them. */
export function orchidStateDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs = [path.join(home, ".local", "state", "orchid")];
  for (const d of [envDir(env.XDG_STATE_HOME), envDir(env.LOCALAPPDATA)]) if (d) dirs.push(path.join(d, "orchid"));
  return [...new Set(dirs)];
}

/** The account database: ORCHID_ACCOUNT_DB, else account.db in the machine-state folder. Opened by src/streams/account.ts, hidden by src/authority/sandbox.ts. */
export function accountDbPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return env.ORCHID_ACCOUNT_DB || path.join(orchidStateDir(env, platform, home), "account.db");
}

/** The machine-wide job queue: ORCHID_JOBS_DB, else jobs.db in the machine-state folder. Opened by src/jobs/queue.ts, hidden by src/authority/sandbox.ts. */
export function jobsDbPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return env.ORCHID_JOBS_DB || path.join(orchidStateDir(env, platform, home), "jobs.db");
}

/** SQLite keeps a database's recent writes beside it: the file and these hold the same data. */
export const SQLITE_SIDE_FILES = ["-wal", "-shm", "-journal"] as const;

/**
 * The machine-state files, for the deny side: the account database and the job queue wherever
 * their variables put them, each with its SQLite side files. A path set outside the state folder
 * is hidden only by this list.
 */
export function orchidStateFiles(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dbs = [accountDbPath(env, process.platform, home), jobsDbPath(env, process.platform, home)].map((f) => path.resolve(f));
  return [...new Set(dbs.flatMap((f) => [f, ...SQLITE_SIDE_FILES.map((s) => f + s)]))];
}

/** The Linux app-menu folder: ~/.local/share/applications ($XDG_DATA_HOME/applications). The dashboard launcher goes here. */
export function appMenuDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(envDir(env.XDG_DATA_HOME) ?? path.join(home, ".local", "share"), "applications");
}

/** Every folder that may be the app-menu folder, for the deny side (as orchidPrivateDirs). No agent writes there: an entry's Exec runs as the owner. */
export function appMenuDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  return [...new Set([path.join(home, ".local", "share", "applications"), appMenuDir(env, home)])];
}
