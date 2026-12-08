import os from "node:os";
import path from "node:path";

/**
 * Orchid's places in the owner's home, defined once for both sides: the side that writes there
 * (src/setup/env.ts, src/dashboard-link.ts, src/release/omit.ts) and the side that keeps agents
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

/** The Linux app-menu folder: ~/.local/share/applications ($XDG_DATA_HOME/applications). The dashboard launcher goes here. */
export function appMenuDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "applications");
}

/** Every folder that may be the app-menu folder, for the deny side (as orchidPrivateDirs). No agent writes there: an entry's Exec runs as the owner. */
export function appMenuDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  return [...new Set([path.join(home, ".local", "share", "applications"), appMenuDir(env, home)])];
}
