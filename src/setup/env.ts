import { existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { osProcessProbe, type ProcessProbe } from "../jobs/process-probe.js";
import { orchidEnvFile, orchidPrivateDirs, orchidUserDir, readRunningRecordFile, runningUserDirRecord, secretsFolderIsOrchids, type RunningRecord } from "./user-paths.js";
import { makePrivateFolder, readPrivateFile, writePrivateFile } from "./private-file.js";
import { SetupProblem } from "./setup-problem.js";

/** The one writer and reader of Orchid's private files: src/setup/private-file.ts. */
export { makePrivateFolder, readPrivateFile, writePrivateFile, type CommandResult, type PrivateFileOptions, type PrivateRead } from "./private-file.js";
import { LINE_BREAK } from "../text/lines.js";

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
 *
 * The record is in this Orchid's own folder (runningUserDirRecord), and is never taken from
 * another live Orchid (#495): one that names this same folder is kept as it is, since it already
 * tells the owner's commands what they need; one that names another folder (written by an older
 * Orchid) stops this start with a SetupProblem that says which Orchid to stop. A record whose
 * Orchid is gone, or that Orchid does not trust, is replaced.
 */
export function recordRunningUserDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), probe: Pick<ProcessProbe, "startToken" | "alive"> = osProcessProbe): void {
  const dir = orchidUserDir(env, platform, home);
  makePrivateFolder(dir, platform);
  const file = runningUserDirRecord(env, platform, home);
  const there = readRunningRecordFile(file, { probe });
  if (there.state === "ok" && there.pid !== process.pid) {
    if (path.resolve(there.dir) === path.resolve(dir)) return;
    throw new SetupProblem(`Another Orchid (process ${there.pid}) is running with its private folder in ${there.dir}, and its record in ${file} is where this one would write its own (${dir}). Stop that Orchid first, or start this one with the same XDG_CONFIG_HOME as that one.`);
  }
  const record: RunningRecord = { dir, pid: process.pid, token: probe.startToken(process.pid) ?? null };
  writePrivateFile(file, `${JSON.stringify(record)}\n`, { platform, again: "start Orchid again" });
}

/**
 * Remove the record on every stop (a clean one, a failed start, a signal), only while it is still
 * this process's own: its pid and its start token. Another Orchid's stays.
 */
export function clearRunningUserDir(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, probe: Pick<ProcessProbe, "startToken"> = osProcessProbe): void {
  const file = runningUserDirRecord(env, platform, home);
  try {
    const read = readPrivateFile(file);
    if (read.state !== "ok") return;
    const rec = JSON.parse(read.text) as Partial<RunningRecord>;
    if (rec.pid === process.pid && (rec.token ?? null) === (probe.startToken(process.pid) ?? null)) rmSync(file, { force: true });
  } catch {
    // No record, or not one we wrote.
  }
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(LINE_BREAK)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) out[m[1]!] = v;
  }
  return out;
}

/**
 * The secrets file's variables, or none when it is not there. Read through the one reader
 * (readPrivateFile): never through a link, never waiting on a named pipe. Something there that is
 * not a regular file is an error that says what to do, never read as "no secrets".
 */
export function readEnvFile(file: string): Record<string, string> {
  const read = readPrivateFile(file);
  if (read.state === "none") return {};
  if (read.state === "bad") throw new SetupProblem(`${read.reason}. Orchid reads its secrets only from a regular file of yours. Move it out of the way, then run \`orchid setup\` to save them again.`);
  // Never a torn mix of two bodies: this read fails, and the next one (the next forge call, the next start) reads it again.
  if (read.state === "changing") throw new Error(`${read.reason}; Orchid did not use it. Try again in a moment.`);
  return parseEnv(read.text);
}

/**
 * How the writer treats the secrets file's folder (#303 review, N3): Orchid's own folders
 * (orchidPrivateDirs) are made 0700; any other folder that is there is left as it is, since it may
 * be the owner's (an extraWrite folder, a folder of notes), and one that is not there is made, private.
 */
function secretsFolder(file: string, env: NodeJS.ProcessEnv, home: string): "private" | "as-is" {
  const dir = path.dirname(path.resolve(file));
  return orchidPrivateDirs(env, home).some((d) => path.resolve(d) === dir) ? "private" : "as-is";
}

/**
 * Make the secrets file, empty, when it is not there (#303 review, B3): `orchid supervise` calls it
 * before every session and every command (prepareSandbox and the per-command refresh in
 * src/supervisor/). On Linux the sandbox hides a single file by mounting /dev/null over it when it
 * starts, and for a read-deny path that is not there it mounts nothing: a file first saved there
 * later is readable in every sandbox already running (#328 has the wider class). A file that is
 * there when the sandbox starts is masked, and Orchid rewrites it in place, so it stays hidden. The file's folder is
 * made only when it is Orchid's (secretsFolderIsOrchids, with the project's `places`); otherwise
 * the file is left for `orchid setup` and the doctor says why. Returns whether the file is there now.
 */
export function prepareSecretsFile(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir(), places: string[] = []): boolean {
  const file = orchidEnvFile(env, process.platform, home);
  if (!existsSync(path.dirname(file)) && !secretsFolderIsOrchids(file, env, home, places)) return false;
  writePrivateFile(file, "", { folder: secretsFolder(file, env, home), ifAbsent: true, again: "start Orchid again" });
  return true;
}

/** Merge values into the file (empty values remove a key), readable only by you. */
export function writeEnvFile(file: string, values: Record<string, string | undefined>, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): void {
  const merged: Record<string, string | undefined> = { ...readEnvFile(file), ...values };
  const body = [
    "# Orchid's secrets. Written by `orchid setup`; never commit or paste this file.",
    ...Object.entries(merged)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`),
    "",
  ].join("\n");
  writePrivateFile(file, body, { folder: secretsFolder(file, env, home) });
}

/** The environment with Orchid's file filling what is unset. The process environment wins. */
export function withOrchidEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = readEnvFile(orchidEnvFile(env));
  const out = { ...env };
  for (const [k, v] of Object.entries(file)) if (!out[k]) out[k] = v;
  return out;
}
