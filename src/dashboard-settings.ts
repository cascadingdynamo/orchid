import os from "node:os";
import path from "node:path";
import type { StoredKey } from "./dashboard-access.js";
import { orchidUserDir, readPrivateFile, writePrivateFile } from "./setup/env.js";
import { TransientReadError } from "./setup/private-file.js";

/**
 * The dashboard setting (docs/guide/dashboard.md#the-dashboard-setting): whether `orchid
 * supervise` serves the dashboard, on which port, whether other devices on your network may open
 * it, and the hash of the access key they sign in with. It is one machine-wide file in Orchid's
 * private folder (~/.config/orchid/dashboard.json, 0600), beside the secrets file and never in a
 * project's config: agents can neither read the key's hash nor turn sharing on, since the
 * sandbox denies that folder (src/setup/user-paths.ts). `orchid dashboard on|off|key` writes it;
 * a running Orchid follows it within a few seconds.
 */

export const DEFAULT_PORT = 7420;

export interface DashboardSettings {
  /** Serve the dashboard. Off by default. */
  on: boolean;
  port: number;
  /** Let other devices on your network open it (bind beyond 127.0.0.1). Needs `key`. */
  network: boolean;
  /** Other names the page answers to, such as a Tailscale or reverse-proxy name. */
  hosts: string[];
  /** The access key, as a hash. Without it the page is served on this machine only. */
  key?: StoredKey;
}

export const DEFAULT_SETTINGS: DashboardSettings = { on: false, port: DEFAULT_PORT, network: false, hosts: [] };

/** Shared on the network, the page listens on all of this machine's IPv4 addresses; 127.0.0.1 stays one of them, so the one-time link still works. */
export const NETWORK_BIND = "0.0.0.0";

export function dashboardSettingsFile(env: NodeJS.ProcessEnv = process.env, dir: string = orchidUserDir(env)): string {
  return path.join(dir, "dashboard.json");
}

/**
 * The setting as read: the file is not there (the defaults, off), or it is there but could not be
 * read or parsed (a FIFO, a symlink, or a read during a write: the file is rewritten in place), or
 * the setting. The running Orchid keeps what it had on "unreadable" (src/dashboard-host.ts).
 */
export type SettingsRead = { state: "missing" } | { state: "unreadable"; reason: string } | { state: "ok"; settings: DashboardSettings };

export function loadDashboardSettings(file: string): SettingsRead {
  let read: ReturnType<typeof readPrivateFile>;
  try {
    read = readPrivateFile(file);
  } catch (e) {
    // Failed for now: the running Orchid keeps what it had and reads again at its next look.
    if (e instanceof TransientReadError) return { state: "unreadable", reason: e.message };
    throw e;
  }
  if (read.state === "none") return { state: "missing" };
  // Bad, or changing (rewritten as it was read): unreadable for now; the running Orchid reads it again at its next look.
  if (read.state !== "ok") return { state: "unreadable", reason: read.reason };
  let raw: Partial<DashboardSettings>;
  try {
    raw = JSON.parse(read.text) as Partial<DashboardSettings>;
  } catch {
    return { state: "unreadable", reason: `${file} is not a setting Orchid wrote` };
  }
  if (!raw || typeof raw !== "object") return { state: "unreadable", reason: `${file} is not a setting Orchid wrote` };
  return { state: "ok", settings: settingsFrom(raw) };
}

/** The setting, or the defaults (off) when the file is missing or unreadable. */
export function readDashboardSettings(file: string): DashboardSettings {
  const read = loadDashboardSettings(file);
  return read.state === "ok" ? read.settings : { ...DEFAULT_SETTINGS };
}

function settingsFrom(raw: Partial<DashboardSettings>): DashboardSettings {
  const key = raw.key && typeof raw.key.salt === "string" && typeof raw.key.hash === "string" ? { salt: raw.key.salt, hash: raw.key.hash, made: String(raw.key.made ?? "") } : undefined;
  return {
    on: raw.on === true,
    port: Number.isInteger(raw.port) && raw.port! > 0 && raw.port! < 65536 ? raw.port! : DEFAULT_PORT,
    network: raw.network === true,
    hosts: Array.isArray(raw.hosts) ? raw.hosts.filter((h): h is string => typeof h === "string" && !!h).map((h) => h.toLowerCase()) : [],
    ...(key ? { key } : {}),
  };
}

/** Change the setting: merged into what is there and written readable only by you. */
export function writeDashboardSettings(file: string, change: Partial<DashboardSettings>): DashboardSettings {
  const next = { ...readDashboardSettings(file), ...change };
  if (change.key === undefined && "key" in change) delete next.key;
  writePrivateFile(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Whether an address keeps the dashboard on this machine: 127.x, ::1 or localhost. */
export function loopbackBind(address: string): boolean {
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address) || address === "::1" || address.toLowerCase() === "localhost";
}

/** Why the dashboard can't be shared on the network as set, or undefined when it can. */
export const NO_KEY_REFUSAL = "Orchid won't share the dashboard on your network without an access key: anyone there could read it. Run `orchid dashboard key` to make one.";

/** Where a running dashboard should listen, from the setting: on the network only with a key. */
export function listenAddress(s: DashboardSettings): { host: string; refused?: string } {
  if (!s.network) return { host: "127.0.0.1" };
  if (!s.key) return { host: "127.0.0.1", refused: NO_KEY_REFUSAL };
  return { host: NETWORK_BIND };
}

/**
 * Why names for a proxy can't be saved, or undefined when they can. Whoever reaches such a name
 * comes through the proxy, maybe from far beyond your network (Tailscale Funnel makes a name
 * public on the internet), so the setting serves those names only behind the sign-in. The one-run
 * `orchid supervise --dashboard-host` keeps serving them read-only without one.
 */
export const HOSTS_NEED_KEY = "Orchid won't answer at other names without an access key: whoever reaches the name through your proxy could read the page. Run `orchid dashboard key` to make one.";

/** The names the page answers to besides 127.0.0.1: the set ones and, on the network, this machine's own name. None without a key. */
export function servedHosts(s: DashboardSettings, hostname = os.hostname()): string[] {
  if (!s.key) return [];
  const own = s.network ? [hostname.toLowerCase(), `${hostname.toLowerCase()}.local`] : [];
  return [...new Set([...s.hosts, ...own])];
}

/**
 * Who can see the dashboard as set, in one plain sentence, for `orchid doctor`, setup and the
 * `orchid dashboard` commands.
 */
export function whoCanSee(s: DashboardSettings): string {
  if (!s.on) return "Off: Orchid serves no dashboard (unless `orchid supervise` is started with --dashboard).";
  const at = `port ${s.port}`;
  const names = !s.hosts.length
    ? ""
    : s.key
      ? ` It also answers at ${s.hosts.join(", ")} through your proxy, after signing in with the access key; with Tailscale Funnel rather than serve, anyone on the internet can reach that sign-in page.`
      : ` The names ${s.hosts.join(", ")} are not answered until there is an access key.`;
  const { host, refused } = listenAddress(s);
  if (refused) return `On, ${at}, this computer only: network sharing is on but there is no access key yet.${names}`;
  if (host !== "127.0.0.1") return `On, ${at}, shared on your network (all of this computer's addresses): any device there can open the sign-in page, and only someone with the access key gets past it.${names}`;
  return `On, ${at}, this computer only (127.0.0.1).${names}`;
}
