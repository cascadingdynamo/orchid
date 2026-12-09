import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { orchidUserDir } from "./user-paths.js";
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

export function orchidEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORCHID_ENV_FILE || path.join(orchidUserDir(env), ".env");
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

export function readEnvFile(file: string): Record<string, string> {
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

/** Merge values into the file (empty values remove a key), readable only by you. */
export function writeEnvFile(file: string, values: Record<string, string | undefined>): void {
  const merged: Record<string, string | undefined> = { ...readEnvFile(file), ...values };
  const body = [
    "# Orchid's secrets. Written by `orchid setup`; never commit or paste this file.",
    ...Object.entries(merged)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`),
    "",
  ].join("\n");
  writePrivateFile(file, body);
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
  /** Runs a program without a shell (Windows: whoami, icacls). */
  run?: (cmd: string, args: string[]) => CommandResult;
  /** For %USERNAME% when whoami cannot say who you are. */
  env?: NodeJS.ProcessEnv;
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

/** Who you are to Windows' ACLs: your SID from `whoami /user`, else %USERNAME%. */
function windowsUser(o: PrivateFileOptions): string {
  const r = (o.run ?? runFile)("whoami", ["/user", "/fo", "csv", "/nh"]);
  const sid = r.status === 0 ? /S-1-[0-9-]+/.exec(r.stdout)?.[0] : undefined;
  if (sid) return `*${sid}`;
  const name = (o.env ?? process.env).USERNAME;
  if (name) return name;
  throw new Error(`Orchid could not tell who you are to make a file private (whoami /user: ${(r.stderr || r.stdout).trim() || `exit ${r.status}`}).`);
}

/**
 * Windows: make a file, or a folder and what it will hold, readable only by you. icacls removes
 * the inherited entries and grants you alone full control. It stops other accounts, not programs
 * running as you, agents included (docs/guide/authority.md#on-native-windows).
 */
function restrictToYou(target: string, folder: boolean, user: string, o: PrivateFileOptions): void {
  const r = (o.run ?? runFile)("icacls", [target, "/inheritance:r", "/grant:r", `${user}:${folder ? "(OI)(CI)F" : "F"}`]);
  if (r.status !== 0) throw new Error(`icacls could not make ${target} private to you (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`);
}

/** The folder must be a real folder of yours, not a link to somewhere else; on Linux and macOS it is made 0700. */
function checkPrivateFolder(dir: string, platform: NodeJS.Platform): void {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symlink; Orchid writes private files only into a real folder. Replace it with a folder.`);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder.`);
  if (platform === "win32") return;
  if (process.getuid && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user; Orchid writes private files only into a folder of yours.`);
  chmodSync(dir, 0o700);
}

/**
 * Write a file only you can read, replaced whole: written under a random name opened exclusively
 * (so a link planted beside it is never followed), made private, then renamed over the file (a
 * link at the file itself is replaced, not written through). The folder must be a real folder of
 * yours. On Linux and macOS the file is 0600 and the folder 0700, even a folder that was there.
 * On Windows icacls restricts the file, and the folder when this makes it, to you; a failure
 * there is an error, never ignored. The secrets file and the dashboard's one-time link
 * (src/dashboard-link.ts) are written this way.
 */
export function writePrivateFile(file: string, body: string, o: PrivateFileOptions = {}): void {
  const platform = o.platform ?? process.platform;
  const dir = path.dirname(file);
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined;
  checkPrivateFolder(dir, platform);
  const user = platform === "win32" ? windowsUser(o) : "";
  if (made && platform === "win32") restrictToYou(dir, true, user, o);
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(12).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    if (platform === "win32") restrictToYou(tmp, false, user, o);
    else chmodSync(tmp, 0o600);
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
