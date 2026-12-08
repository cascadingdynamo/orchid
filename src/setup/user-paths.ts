import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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

/** The private folder the running Orchid recorded, when the record holds one absolute path. */
export function runningUserDir(home: string = os.homedir()): string | undefined {
  try {
    const lines = readFileSync(runningUserDirRecord(home), "utf8").split(/\r?\n/).filter(Boolean);
    return lines.length === 1 && path.isAbsolute(lines[0]!) ? lines[0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The private folder the owner's commands use for what they share with the running Orchid (the
 * dashboard's link, its request and its setting): the one the running Orchid recorded, which its
 * sandbox denies, else this environment's. Written by recordRunningUserDir (src/setup/env.ts).
 */
export function ownerUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return runningUserDir(home) ?? orchidUserDir(env, platform, home);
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
