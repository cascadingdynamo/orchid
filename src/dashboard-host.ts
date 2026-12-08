import { statSync } from "node:fs";
import type { Server } from "node:http";
import type { StoredKey } from "./dashboard-access.js";
import { DEFAULT_SETTINGS, listenAddress, loadDashboardSettings, servedHosts, type DashboardSettings } from "./dashboard-settings.js";

/**
 * `orchid supervise` without `--dashboard` follows the dashboard setting
 * (src/dashboard-settings.ts) while it runs: `orchid dashboard on` starts the page within a few
 * seconds, `orchid dashboard off` stops it and drops every open connection, and a new access key
 * or port restarts it (signing everyone out). Off, no server runs and nothing is built; reading
 * the setting is one stat of a small file every few seconds.
 */

/** What a running dashboard is started with, from the setting. */
export interface HostPlan {
  port: number;
  host: string;
  allowHosts: string[];
  accessKey?: StoredKey;
}

/** The plan the setting asks for, or undefined when it is off; `refused` says why it stays on this machine. */
export function hostPlan(s: DashboardSettings): (HostPlan & { refused?: string }) | undefined {
  if (!s.on) return undefined;
  const { host, refused } = listenAddress(s);
  return { port: s.port, host, allowHosts: servedHosts(s), ...(s.key ? { accessKey: s.key } : {}), ...(refused ? { refused } : {}) };
}

export interface FollowOptions {
  settingsFile: string;
  start: (plan: HostPlan) => Promise<Server>;
  log: (line: string) => void;
  /** How often the setting is looked at (default 2 s). */
  pollMs?: number;
}

export interface Follower {
  /** Stop following and close the page. */
  stop: () => Promise<void>;
  /** Apply the setting now (tests, and the first start). */
  check: () => Promise<void>;
}

/** Close a server and every connection it holds, so "off" means off for open tabs too. */
export function closeNow(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** Looks in a row that find the setting unreadable before the follower says it ignores it: one is most often a read during a write. */
export const UNREADABLE_LOOKS = 3;

export function followDashboardSetting(o: FollowOptions): Follower {
  let server: Server | undefined;
  /** The plan the running page was started with ("null": none runs). Set only once a start worked. */
  let applied = "null";
  let seen = "";
  let lastError = "";
  /** Looks in a row that found the setting unreadable, and whether that was said. */
  let unreadable = 0;
  let saidIgnored = false;
  let chain = Promise.resolve();
  let stopped = false;

  const apply = async (force: boolean) => {
    let stamp = "missing";
    try {
      const st = statSync(o.settingsFile);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      // No file: the defaults, off.
    }
    if (!force && stamp === seen) return;
    seen = stamp;
    const read = loadDashboardSettings(o.settingsFile);
    if (read.state === "unreadable") {
      // A file that is there but does not parse (most often a read while it is being rewritten in
      // place) never turns the page off: the plan stays, and the next look reads it again. One that
      // stays so is said once, with why, until it reads cleanly again.
      seen = "";
      if (++unreadable >= UNREADABLE_LOOKS && !saidIgnored) {
        saidIgnored = true;
        o.log(`Orchid is ignoring the dashboard setting: ${read.reason}. The dashboard stays ${server ? "on" : "off"} until the file reads cleanly; \`orchid dashboard on\` or \`orchid dashboard off\` writes it again.`);
      }
      return;
    }
    unreadable = 0;
    saidIgnored = false;
    const plan = hostPlan(read.state === "ok" ? read.settings : { ...DEFAULT_SETTINGS });
    const want = JSON.stringify(plan ?? null);
    if (want === applied) return;
    if (server) {
      await closeNow(server);
      server = undefined;
      applied = "null";
      if (!plan) o.log("Dashboard off.");
    }
    if (!plan) {
      applied = "null";
      lastError = "";
      return;
    }
    if (stopped) return;
    try {
      server = await o.start(plan);
      applied = want;
      lastError = "";
      if (plan.refused) o.log(plan.refused);
      o.log(plan.host === "127.0.0.1" ? `Dashboard on http://127.0.0.1:${plan.port}` : `Dashboard shared on your network at ${plan.host}:${plan.port}; other devices sign in with the access key.`);
    } catch (err) {
      // Tried again at the next look (the port may come free); said once per reason, not every time.
      seen = "";
      const line = `The dashboard could not start on port ${plan.port}: ${(err as Error).message}`;
      if (line !== lastError) o.log(line);
      lastError = line;
    }
  };
  const run = (force: boolean) => (chain = chain.then(() => apply(force)).catch((err: Error) => o.log(`Dashboard setting: ${err.message}`)));

  const timer = setInterval(() => void run(false), o.pollMs ?? 2000);
  timer.unref();
  return {
    check: () => run(true),
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await chain;
      if (server) await closeNow(server);
      server = undefined;
    },
  };
}
