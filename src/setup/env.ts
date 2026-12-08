import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { windowsProgram } from "../shell/system-program.js";
import { osProcessProbe, type ProcessProbe } from "../jobs/process-probe.js";
import { dedicatedFolder, orchidEnvFile, orchidPrivateDirs, orchidUserDir, runningUserDirRecord, sharedTempFile, type RunningRecord } from "./user-paths.js";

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
  const own = new Set([path.basename(file), path.basename(sharedTempFile(file))]);
  return names.every((n) => own.has(n) || (n.startsWith(`.${path.basename(file)}.`) && n.endsWith(".tmp")));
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
   * "private" (default): the folder is made yours alone (makePrivateFolder). "as-is": it must be
   * there and real, and is left as it is: a folder the secrets file shares with other things
   * (ORCHID_ENV_FILE in a folder of the owner's), which Orchid must not close to others (#303).
   */
  folder?: "private" | "as-is";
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
export function makePrivateFolder(dir: string, platform: NodeJS.Platform = process.platform, o: PrivateFileOptions = {}, user = platform === "win32" ? windowsUser(o) : ""): void {
  // The first folder made, when this made any: everything under it is this call's.
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    checkPrivateFolder(dir, platform);
    if (made !== undefined && platform === "win32") restrictToYou(dir, true, user, o);
  } catch (e) {
    if (made !== undefined) rmSync(made, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Write a file only you can read, replaced whole: made empty under a random name opened
 * exclusively (so a link planted beside it is never followed), made private, only then written,
 * and renamed over the file (a link at the file itself is replaced, not written through). The
 * folder must be a real folder of yours. On Linux and macOS the file is 0600 and the folder 0700,
 * even a folder that was there. On Windows icacls restricts the file, and the folders this makes,
 * to you before anything is written; a failure there is an error, never ignored, and the folders
 * this made are removed again, so the next write makes and restricts them afresh (#188). The
 * secrets file and the dashboard's one-time link (src/dashboard-link.ts) are written this way.
 */
export function writePrivateFile(file: string, body: string, o: PrivateFileOptions = {}): void {
  const platform = o.platform ?? process.platform;
  const dir = path.dirname(file);
  const user = platform === "win32" ? windowsUser(o) : "";
  if (o.folder === "as-is") checkRealFolder(dir);
  else makePrivateFolder(dir, platform, o, user);
  // In a folder Orchid does not own, the temp copy has the one name the deny side lists
  // (sharedTempFile); a copy a crashed write left there is removed first (a link itself, never
  // what it leads to), and the exclusive open still refuses anything put there since.
  const shared = o.folder === "as-is";
  const tmp = shared ? sharedTempFile(file) : path.join(dir, `.${path.basename(file)}.${randomBytes(12).toString("hex")}.tmp`);
  if (shared) rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      if (platform === "win32") restrictToYou(tmp, false, user, o);
      else fchmodSync(fd, 0o600);
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The environment with Orchid's file filling what is unset. The process environment wins. */
export function withOrchidEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = readEnvFile(orchidEnvFile(env));
  const out = { ...env };
  for (const [k, v] of Object.entries(file)) if (!out[k]) out[k] = v;
  return out;
}
