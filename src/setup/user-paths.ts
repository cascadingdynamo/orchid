import os from "node:os";
import path from "node:path";

/**
 * Orchid's places in the owner's home, defined once for both sides: the side that writes there
 * (src/setup/env.ts, src/dashboard-link.ts, src/release/omit.ts, src/streams/account.ts, src/jobs/queue.ts,
 * src/setup/empty-dir.ts) and the side that keeps agents
 * out (src/authority/sandbox.ts: the sandbox's denyRead/denyWrite and the restricted-mode and
 * Read-tool refusals). A path worked out in only one of the two is a hole.
 */

/** Orchid's private user folder, outside every repository: ~/.config/orchid ($XDG_CONFIG_HOME/orchid), or %APPDATA%\orchid on Windows. */
export function orchidUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "orchid");
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "orchid");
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
  if (env.XDG_CONFIG_HOME) dirs.push(path.join(env.XDG_CONFIG_HOME, "orchid"));
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, "orchid"));
  return [...new Set(dirs)];
}

/**
 * Orchid's machine state, outside every repository: the job queue, the account database (usage
 * readings and spend across all projects) and update requests. ~/.local/state/orchid
 * ($XDG_STATE_HOME/orchid), or %LOCALAPPDATA%\orchid on Windows.
 */
export function orchidStateDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "orchid");
  return path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "orchid");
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
  if (env.XDG_STATE_HOME) dirs.push(path.join(env.XDG_STATE_HOME, "orchid"));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "orchid"));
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
 * the update in flight, the keeper's pid and the last update check. They name versions, project
 * roots and a pid.
 */
export const BESIDE_JOBS_DB = { update: "update.json", daemon: "daemon.json", updateCheck: "update-check.json" } as const;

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
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "applications");
}

/** Every folder that may be the app-menu folder, for the deny side (as orchidPrivateDirs). No agent writes there: an entry's Exec runs as the owner. */
export function appMenuDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  return [...new Set([path.join(home, ".local", "share", "applications"), appMenuDir(env, home)])];
}
