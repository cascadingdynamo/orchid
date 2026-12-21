import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { osProcessProbe, type ProcessProbe } from "../jobs/process-probe.js";
import { readPrivateFile, TransientReadError } from "./private-file.js";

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

/** Claude Code keeps user settings, plugins, skills and session files together. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home = env.HOME || env.USERPROFILE || os.homedir()): string {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, ".claude");
}

/** Orchid's private user folder, outside every repository: ~/.config/orchid ($XDG_CONFIG_HOME/orchid), or %APPDATA%\orchid on Windows. */
export function orchidUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  const appData = envDir(env.APPDATA);
  if (platform === "win32" && appData) return path.join(appData, "orchid");
  return path.join(envDir(env.XDG_CONFIG_HOME) ?? path.join(home, ".config"), "orchid");
}

/** Cross-project owner intent. Uses the same folder Orchid keeps out of every agent's reach. */
export function preferenceFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(orchidUserDir(env), "preferences.json");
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
 * Where `orchid supervise` records the private folder it uses: running-dir in that folder itself
 * (orchidUserDir), so an Orchid with its own XDG_CONFIG_HOME (or %APPDATA%) keeps its record
 * there and never touches another Orchid's (#495). Each Orchid's sandbox denies its own folder
 * (orchidPrivateDirs), and every deny list holds the default ~/.config/orchid.
 */
export function runningUserDirRecord(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return path.join(orchidUserDir(env, platform, home), "running-dir");
}

/**
 * The records the owner's commands look at, in order: this environment's own, then the default
 * folder's (XDG_CONFIG_HOME left out). The second is for #188: a shell that sets XDG_CONFIG_HOME
 * (in a shell profile, say) while the service does not still finds the running Orchid.
 */
export function runningRecordFiles(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string[] {
  return [...new Set([runningUserDirRecord(env, platform, home), runningUserDirRecord({ ...env, XDG_CONFIG_HOME: undefined }, platform, home)])];
}

/** What `orchid supervise` records: its private folder, and its pid and start token, so a record left by a dead Orchid is told apart. */
export interface RunningRecord {
  dir: string;
  pid: number;
  /** The process's start time (src/jobs/process-probe.ts), so a reused pid is not taken for it; null where unknown. */
  token: string | null;
  /** Only the separate dashboard record has this. Its listener details grant no authority. */
  dashboard?: unknown;
}

/**
 * The record as read: none; ok (to be used); stale (its Orchid is gone); or untrusted, with why.
 * Only an ok record is used.
 */
export type RunningRecordState = { state: "none" } | ({ state: "ok" | "stale"; file: string } & RunningRecord) | { state: "untrusted"; file: string; reason: string };

export interface RunningRecordOptions {
  /** Tells a live Orchid from a dead one, and an Orchid from another process. Default the OS's. */
  probe?: Pick<ProcessProbe, "alive" | "commandLine">;
  /** The owner the record and its folder must have. Default this process's uid; tests pass another. */
  uid?: number;
}

/**
 * Why `p`, as `st` describes it, is not yours alone, or undefined when it is: not a symlink, of the
 * kind asked, owned by you and open to no one else (mode & 0o077 === 0). Owner and mode are not
 * checked on Windows, where they mean nothing; its ACLs are set by writePrivateFile.
 */
export function notYoursAlone(p: string, st: Stats, kind: "file" | "folder", uid: number | undefined): string | undefined {
  if (st.isSymbolicLink()) return `${p} is a symlink`;
  if (kind === "file" ? !st.isFile() : !st.isDirectory()) return `${p} is not a ${kind}`;
  if (process.platform === "win32") return undefined;
  if (uid !== undefined && st.uid !== uid) return `${p} belongs to another user`;
  if ((st.mode & 0o077) !== 0) return `${p} is open to other users (mode ${(st.mode & 0o777).toString(8)})`;
  return undefined;
}

/**
 * The record file's text, judged on the very file read (#303 review, N1), through the one reader of
 * private files (readPrivateFile in src/setup/private-file.ts): opened without following a link and
 * without waiting on a named pipe, and checked with fstat on that descriptor, so a file swapped in
 * between a check and the read is never the one trusted.
 */
function readRecordFile(file: string, uid: number | undefined): { state: "read"; text: string } | { state: "none" } | { state: "changing" } | { state: "untrusted"; reason: string } {
  let read: ReturnType<typeof readPrivateFile>;
  try {
    read = readPrivateFile(file, { check: (st) => notYoursAlone(file, st, "file", uid) });
  } catch (e) {
    // A read that failed for now (too many files open, a busy disk): read again, as for a file being rewritten.
    if (e instanceof TransientReadError) return { state: "changing" };
    throw e;
  }
  if (read.state === "ok") return { state: "read", text: read.text };
  if (read.state === "none") return read;
  if (read.state === "changing") return { state: "changing" };
  return { state: "untrusted", reason: read.reason };
}

/** Block this thread for `ms` (a short wait between reads of a file being written). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The running Orchid's record, judged (#303). An agent that could write it would point the owner's
 * dashboard commands at a folder it reads, so it is used only when the record and the folder it
 * names are yours alone (notYoursAlone), the folder is absolute and named orchid, and the Orchid
 * that wrote it still runs. Every agent is also kept from writing there (writeDeniedPaths in
 * src/authority/sandbox.ts). A record names the folder it is in, or it is not trusted (#495): every
 * Orchid records itself in its own folder, so a record can only confirm that folder, never point
 * elsewhere. A shell's own folder may be one the running Orchid's sandbox does not deny; a record
 * planted there could otherwise send the owner's commands to a folder an agent reads. Its process
 * must also be running `orchid supervise` (runsSupervise). Of the records in runningRecordFiles,
 * an ok one is used, the default folder's when both are (readRunningRecords); with none ok, the
 * first there (stale or not trusted) is returned, for the doctor to say why.
 */
export function readRunningRecord(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), o: RunningRecordOptions = {}): RunningRecordState {
  const read = readRunningRecords(env, platform, home, o);
  const ok = read.filter((r) => r.state === "ok");
  return ok.at(-1) ?? read.find((r) => r.state !== "none") ?? { state: "none" };
}

/**
 * Each record in runningRecordFiles, judged, in that order: this shell's, then the default
 * folder's. When both are ok, the default one is used (readRunningRecord): it is always denied to
 * agents, and the shell's folder may not be; the doctor warns that two Orchids run with
 * different folders.
 */
export function readRunningRecords(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), o: RunningRecordOptions = {}): RunningRecordState[] {
  return runningRecordFiles(env, platform, home).map((file) => readRunningRecordFile(file, o));
}

/**
 * Whether `pid` runs `orchid supervise`, by its arguments: "supervise" after an argument that names
 * orchid (the `orchid` command, or a path through an orchid folder to its main.js). True where the
 * arguments can't be read (not Linux): the pid and start token are all there is. This process
 * counts as itself: it reads a record it may have written (and tests run supervise in-process).
 */
export function runsSupervise(pid: number, probe: Pick<ProcessProbe, "commandLine"> = osProcessProbe): boolean {
  if (pid === process.pid) return true;
  const argv = probe.commandLine?.(pid);
  if (argv === undefined) return true;
  const at = argv.indexOf("supervise");
  return at > 0 && argv.slice(0, at).some((a) => /orchid/i.test(a));
}

/** One record file, judged as readRunningRecord says. Also what `orchid supervise` asks before it writes its own (src/setup/env.ts). */
export function readRunningRecordFile(file: string, o: RunningRecordOptions = {}): RunningRecordState {
  const uid = o.uid ?? process.getuid?.();
  let rec: Partial<RunningRecord> | undefined;
  // Written in place (writePrivateFile): a read while Orchid writes it may catch it empty or half
  // written, so a record that does not parse is read again a few times before it counts as not Orchid's.
  for (let tries = 0; ; tries++) {
    const read = readRecordFile(file, uid);
    if (read.state === "none" || read.state === "untrusted") return read.state === "none" ? read : { ...read, file };
    // Being rewritten as it was read: read again, as for a record that does not parse.
    if (read.state === "changing") {
      if (tries >= 3) return { state: "untrusted", file, reason: `${file} was being rewritten each time Orchid read it` };
      pause(20);
      continue;
    }
    try {
      rec = JSON.parse(read.text) as Partial<RunningRecord>;
      break;
    } catch {
      if (tries >= 3) return { state: "untrusted", file, reason: `${file} is not a record Orchid wrote` };
      pause(20);
    }
  }
  if (!rec || typeof rec.dir !== "string" || typeof rec.pid !== "number" || !(typeof rec.token === "string" || rec.token === null)) return { state: "untrusted", file, reason: `${file} is not a record Orchid wrote` };
  const dir = rec.dir;
  if (path.resolve(dir) !== path.dirname(path.resolve(file))) return { state: "untrusted", file, reason: `${file} names ${dir}, not the folder it is in` };
  if (!path.isAbsolute(dir) || path.basename(dir) !== "orchid") return { state: "untrusted", file, reason: `${dir} is not an absolute path to a folder named orchid` };
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch {
    return { state: "untrusted", file, reason: `${dir} is not there` };
  }
  const badDir = notYoursAlone(dir, st, "folder", uid);
  if (badDir) return { state: "untrusted", file, reason: badDir };
  const record: RunningRecord = { dir, pid: rec.pid, token: rec.token ?? null };
  const probe = o.probe ?? osProcessProbe;
  if (!probe.alive(rec.pid, rec.token)) return { state: "stale", file, ...record };
  // A live process that is not an Orchid (pid 1, say): anyone could name it (review of #499).
  if (!runsSupervise(rec.pid, probe)) return { state: "untrusted", file, reason: `${file} names process ${rec.pid}, which is not \`orchid supervise\`` };
  return { state: "ok", file, ...record, ...(rec.dashboard === undefined ? {} : { dashboard: rec.dashboard }) };
}

/** The private folder the running Orchid recorded, when the record is to be trusted (readRunningRecord). */
export function runningUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), o: RunningRecordOptions = {}): string | undefined {
  const r = readRunningRecord(env, platform, home, o);
  return r.state === "ok" ? r.dir : undefined;
}

/**
 * The private folder the owner's commands use for what they share with the running Orchid (the
 * dashboard's link, its request and its setting): the one the running Orchid recorded, which its
 * sandbox denies, else this environment's. Written by recordRunningUserDir (src/setup/env.ts).
 */
export function ownerUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return runningUserDir(env, platform, home) ?? orchidUserDir(env, platform, home);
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
 * The folder's own checks for secretsFolderIsOrchids, as why it fails, or undefined: not the file
 * system's root, not your home or a folder holding it, holding none of `places` or the temp folder,
 * and, when it is there, a real folder of yours (not /etc). Each reason completes "the folder ...".
 */
function whyNotOrchids(dir: string, home: string, places: string[], tmp: string): string | undefined {
  if (path.parse(dir).root === dir) return "is the root of the file system";
  if (holds(dir, home)) return path.resolve(dir) === path.resolve(home) ? "is your home folder" : `holds your home folder, ${home}`;
  if (holds(dir, tmp)) return `holds the temp folder, ${tmp}`;
  const place = places.find((p) => holds(dir, p));
  if (place) return `holds ${place}, which agents reach`;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return "is a symlink";
    if (!st.isDirectory()) return "is not a folder";
    const uid = process.getuid?.();
    if (process.platform !== "win32" && uid !== undefined && st.uid !== uid) return "belongs to another user";
  } catch {
    // Not there yet: Orchid makes it, as yours.
  }
  return undefined;
}

/**
 * The one rule (#303, #317) for whether the secrets file's folder holds nothing but Orchid's files:
 * one of Orchid's own folders (orchidPrivateDirs), or a folder that holds the secrets file and
 * nothing else (or is not there yet) and passes couldBeOrchids: not `/`, not your home or above it,
 * holding none of `places` (the project, its worktrees and checks, what agents may write) or the
 * temp folder, and a real folder of yours. Such a folder is denied to agents whole; any other (a
 * populated ~/.config, your home, /etc) is shared: only the file is denied, by name, and
 * `orchid doctor` warns. The deny side (envFileDenies), the doctor (envFileCheck) and supervise's
 * prepareSecretsFile (src/setup/env.ts, which makes a missing folder only when this says yes) all
 * ask this. The writer chmods only Orchid's own folders and the folders it makes (#303 review, round 3).
 */
export function secretsFolderIsOrchids(file: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), places: string[] = [], tmp: string = os.tmpdir()): boolean {
  return secretsFolderProblem(file, env, home, places, tmp) === undefined;
}

/**
 * secretsFolderIsOrchids' answer, as why not: undefined when the folder is Orchid's, else what is
 * true of it, completing "the folder ..." (holds other files too, is your home folder, holds a
 * place agents reach, ...). The doctor's warning says it (envFileCheck in src/setup/doctor.ts).
 */
export function secretsFolderProblem(file: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), places: string[] = [], tmp: string = os.tmpdir()): string | undefined {
  const dir = path.dirname(path.resolve(file));
  if (orchidPrivateDirs(env, home).some((d) => path.resolve(d) === dir)) return undefined;
  const why = whyNotOrchids(dir, home, places, tmp);
  if (why) return why;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined; // Not there yet: Orchid makes it, private.
  }
  return names.every((n) => n === path.basename(file)) ? undefined : "holds other files too";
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

/**
 * Orchid's scratch folders (#239): the worktrees it makes for a revert or a release, and the copies
 * it previews with. In the machine-state folder, which no agent writes or reads, not the temp
 * folder, where agents can list and write. Made and checked by src/git/scratch.ts.
 */
export function orchidScratchDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return path.join(orchidStateDir(env, platform, home), "scratch");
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
 * The files the updater and the daemon's keeper keep beside the job queue (src/update/update.ts):
 * the update in flight, the keeper's pid, the last update check, and the folder of stale update
 * records moved aside (src/update/record.ts, #488). They name versions, project roots and a pid.
 */
// supervise.log (and its rotated copy) holds the full text of what the terminal shortens, which can name paths and commands (#495).
export const BESIDE_JOBS_DB = { update: "update.json", daemon: "daemon.json", updateCheck: "update-check.json", staleUpdates: "update-stale", superviseLog: "supervise.log", superviseLogRotated: "supervise.log.1" } as const;

/**
 * The machine-state files, for the deny side: the account database and the job queue wherever
 * their variables put them, each with its SQLite side files, and the files kept beside the job
 * queue (BESIDE_JOBS_DB), which follow ORCHID_JOBS_DB out of the state folder (#226). A path set
 * outside the state folder is hidden only by this list.
 */
export function orchidStateFiles(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const jobs = path.resolve(jobsDbPath(env, process.platform, home));
  const dbs = [path.resolve(accountDbPath(env, process.platform, home)), jobs];
  const beside = Object.values(BESIDE_JOBS_DB).map((f) => path.join(path.dirname(jobs), f));
  return [...new Set([...dbs.flatMap((f) => [f, ...SQLITE_SIDE_FILES.map((s) => f + s)]), ...beside])];
}

/** The Linux app-menu folder: ~/.local/share/applications ($XDG_DATA_HOME/applications). The dashboard launcher goes here. */
export function appMenuDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(envDir(env.XDG_DATA_HOME) ?? path.join(home, ".local", "share"), "applications");
}

/** Every folder that may be the app-menu folder, for the deny side (as orchidPrivateDirs). No agent writes there: an entry's Exec runs as the owner. */
export function appMenuDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  return [...new Set([path.join(home, ".local", "share", "applications"), appMenuDir(env, home)])];
}
