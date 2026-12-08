import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { osProcessProbe, type ProcessProbe } from "../jobs/process-probe.js";
import { dedicatedFolder, orchidEnvFile, orchidPrivateDirs, orchidUserDir, runningUserDirRecord, type RunningRecord } from "./user-paths.js";
import { makePrivateFolder, writePrivateFile } from "./private-file.js";

/** The one writer of Orchid's private files: src/setup/private-file.ts. */
export { makePrivateFolder, writePrivateFile, type CommandResult, type PrivateFileOptions } from "./private-file.js";

/**
 * Orchid's own secrets file, outside every repository: ~/.config/orchid/.env (XDG_CONFIG_HOME,
 * or %APPDATA%\orchid on Windows), mode 0600. `orchid setup` writes it; `orchid supervise`,
 * `orchid discord setup` and `orchid doctor` read it for variables the environment does not
 * set, and the forge helper (src/forge/cli.ts) reads the narrow GitHub token from it at each
 * call. It is never read into an agent's environment.
 */

/** Orchid's narrow GitHub token, in the secrets file (issue #80; used by src/forge/cli.ts). */
export const GITHUB_TOKEN_VAR = "ORCHID_GITHUB_TOKEN";

/** Variables that carry a GitHub login: Orchid's token and the ones gh itself reads. */
export const GITHUB_LOGIN_VARS = [GITHUB_TOKEN_VAR, "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

/**
 * Variables Orchid itself needs and agents never do. They are removed from every session's
 * environment: the bot token, the push URL, and every GitHub login (Orchid's narrow token and any
 * gh token of the owner's), since only Orchid acts on the forge (src/forge/cli.ts).
 */
export const SECRET_VARS = ["DISCORD_TOKEN", "DISCORD_BOT_TOKEN", "NTFY_URL", "DISCORD_WEBHOOK_URL", ...GITHUB_LOGIN_VARS] as const;

export const ENV_KEYS = ["DISCORD_TOKEN", "DISCORD_OWNER_ID", "DISCORD_GUILD_ID", "DISCORD_APP_ID", "NTFY_URL"] as const;

/** Orchid's user-level folder: defined in src/setup/user-paths.ts, which the deny side uses too. */
export { orchidUserDir };

/** The secrets file: defined in src/setup/user-paths.ts, which the deny side uses too. */
export { orchidEnvFile };

/**
 * Record the private folder this Orchid uses, for the owner's commands to use too
 * (ownerUserDir in src/setup/user-paths.ts). `orchid supervise` calls it before it starts anything.
 * The folder is made, private, first: the record is trusted only when it is (readRunningRecord).
 * With it go this process's pid and start token, so a record a dead Orchid left is ignored.
 */
export function recordRunningUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), probe: Pick<ProcessProbe, "startToken"> = osProcessProbe): void {
  const dir = orchidUserDir(env, platform, home);
  makePrivateFolder(dir, platform);
  const record: RunningRecord = { dir, pid: process.pid, token: probe.startToken(process.pid) ?? null };
  writePrivateFile(runningUserDirRecord(home), `${JSON.stringify(record)}\n`, { platform });
}

/** Remove the record on a clean stop, when this process wrote it: another Orchid's stays. */
export function clearRunningUserDir(home: string = os.homedir()): void {
  const file = runningUserDirRecord(home);
  try {
    if (!lstatSync(file).isFile()) return;
    const rec = JSON.parse(readFileSync(file, "utf8")) as Partial<RunningRecord>;
    if (rec.pid === process.pid) rmSync(file, { force: true });
  } catch {
    // No record, or not one we wrote.
  }
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) out[m[1]!] = v;
  }
  return out;
}

export function readEnvFile(file: string): Record<string, string> {
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

/**
 * Whether the secrets file's folder is Orchid's to make 0700: one of Orchid's own folders, or a
 * folder of the file's own (dedicatedFolder) that holds nothing else yet. A folder it shares with
 * other things (ORCHID_ENV_FILE=~/orchid.env, or /etc/orchid.env) is left as it is (#303).
 */
export function envFolderIsOrchids(file: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): boolean {
  const dir = path.dirname(path.resolve(file));
  if (orchidPrivateDirs(env, home).some((d) => path.resolve(d) === dir)) return true;
  if (!dedicatedFolder(dir, home)) return false;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return true; // Not there yet: Orchid makes it, private.
  }
  return names.every((n) => n === path.basename(file));
}

/** Merge values into the file (empty values remove a key), readable only by you. */
export function writeEnvFile(file: string, values: Record<string, string | undefined>, env: NodeJS.ProcessEnv = process.env): void {
  const merged: Record<string, string | undefined> = { ...readEnvFile(file), ...values };
  const body = [
    "# Orchid's secrets. Written by `orchid setup`; never commit or paste this file.",
    ...Object.entries(merged)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`),
    "",
  ].join("\n");
  writePrivateFile(file, body, { folder: envFolderIsOrchids(file, env) ? "private" : "as-is" });
}

/** The environment with Orchid's file filling what is unset. The process environment wins. */
export function withOrchidEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = readEnvFile(orchidEnvFile(env));
  const out = { ...env };
  for (const [k, v] of Object.entries(file)) if (!out[k]) out[k] = v;
  return out;
}
