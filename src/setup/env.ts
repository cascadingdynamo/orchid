import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Orchid's own secrets file, outside every repository: ~/.config/orchid/.env (XDG_CONFIG_HOME,
 * or %APPDATA%\orchid on Windows), mode 0600. `orchid setup` writes it; `orchid supervise`,
 * `orchid discord setup` and `orchid doctor` read it for variables the environment does not
 * set. It is never read into an agent's environment.
 */

/** Variables Orchid itself needs and agents never do. They are removed from every session's environment. */
export const SECRET_VARS = ["DISCORD_TOKEN", "DISCORD_BOT_TOKEN", "NTFY_URL", "DISCORD_WEBHOOK_URL"] as const;

export const ENV_KEYS = ["DISCORD_TOKEN", "DISCORD_OWNER_ID", "DISCORD_GUILD_ID", "DISCORD_APP_ID", "NTFY_URL"] as const;

/** Orchid's user-level folder, outside every repository: ~/.config/orchid (XDG_CONFIG_HOME), or %APPDATA%\orchid on Windows. */
export function orchidUserDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "orchid");
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "orchid");
}

export function orchidEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORCHID_ENV_FILE || path.join(orchidUserDir(env), ".env");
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

/**
 * Write a file only you can read: the file 0600, its folder 0700 when this makes it, replaced whole. On Windows the
 * modes do little and the folder's ACL (under %APPDATA%, private to you) applies. The secrets file
 * and the dashboard's one-time link (src/dashboard-link.ts) are written this way.
 */
export function writePrivateFile(file: string, body: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A new file each time (written beside it, then renamed), so it is never readable by others, even for a moment.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows: the folder's ACL applies.
  }
  renameSync(tmp, file);
}

/** The environment with Orchid's file filling what is unset. The process environment wins. */
export function withOrchidEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = readEnvFile(orchidEnvFile(env));
  const out = { ...env };
  for (const [k, v] of Object.entries(file)) if (!out[k]) out[k] = v;
  return out;
}
