import path from "node:path";
import { dashboardSettingsFile, DEFAULT_PORT, DEFAULT_SETTINGS, listenAddress, loadDashboardSettings, whoCanSee } from "./dashboard-settings.js";
import { osProcessProbe } from "./jobs/process-probe.js";
import { orchidUserDir, writePrivateFile } from "./setup/env.js";
import { readRunningRecord, readRunningRecordFile, type RunningRecord } from "./setup/user-paths.js";
import { removeFile } from "./dashboard-link.js";

/** What the server actually bound. No login material, project data or user-provided strings. */
export interface LiveDashboard {
  port: number;
  network: boolean;
  proxy: boolean;
  signIn: boolean;
  oneRun: boolean;
}

export const dashboardRecordFile = (dir: string) => path.join(dir, "dashboard-running");

function valid(info: unknown): info is LiveDashboard {
  const d = info as Partial<LiveDashboard> | undefined;
  return !!d && Number.isInteger(d.port) && d.port! > 0 && d.port! <= 65535
    && typeof d.network === "boolean" && typeof d.proxy === "boolean" && typeof d.signIn === "boolean" && typeof d.oneRun === "boolean";
}

/**
 * Publish after listen succeeds, withdraw at close. The link expires while the server
 * keeps running, so status needs its own record. Apply the same process, directory and
 * file checks as running-dir, including after a crash or an upgrade.
 */
export function recordDashboard(linkFile: string, dashboard: LiveDashboard): () => void {
  const dir = path.dirname(linkFile);
  const file = dashboardRecordFile(dir);
  const record: RunningRecord = { dir, pid: process.pid, token: osProcessProbe.startToken(process.pid) ?? null, dashboard };
  writePrivateFile(file, `${JSON.stringify(record)}\n`);
  return () => {
    const current = readRunningRecordFile(file);
    if (current.state === "ok" && current.pid === record.pid && current.token === record.token
      && valid(current.dashboard) && current.dashboard.port === dashboard.port) removeFile(file);
  };
}

function audience(d: LiveDashboard): string {
  if (d.network) return "Shared on your network. Other devices need the access key.";
  if (!d.proxy) return "This computer only.";
  return d.signIn ? "Other devices need the access key at your proxy." : "Your proxy names allow read-only access without signing in.";
}

function guidance(live: LiveDashboard | undefined, uncertain: boolean, running: boolean, on: boolean) {
  if (live) return {
    now: `Dashboard running at http://127.0.0.1:${live.port}. ${audience(live)}${live.oneRun ? " This run uses --dashboard and ignores the saved setting." : ""}`,
    action: "Open it with `orchid dashboard --open`.",
  };
  if (uncertain) return { now: "Orchid could not verify a running dashboard.", action: "Check the supervise window for the active dashboard." };
  if (running) return {
    now: "Orchid is running without a dashboard.",
    action: on ? "Give Orchid a few seconds. If the page stays unavailable, check the supervise window." : "Run `orchid dashboard on` to start the page.",
  };
  return {
    now: "Orchid is not running.",
    action: on ? "Start Orchid with `orchid supervise` or `orchid supervise --no-discord`."
      : `Start a dashboard for this run with \`orchid supervise --dashboard ${DEFAULT_PORT}\`.`,
  };
}

/** The same status and next step for setup, doctor and the dashboard commands. No requests or writes. */
export function dashboardStatus(env: NodeJS.ProcessEnv, home?: string) {
  const running = readRunningRecord(env, process.platform, home);
  const dir = running.state === "ok" ? running.dir : orchidUserDir(env, process.platform, home);
  const record = readRunningRecordFile(dashboardRecordFile(dir));
  const live = record.state === "ok" && valid(record.dashboard) ? record.dashboard : undefined;
  const read = loadDashboardSettings(dashboardSettingsFile(env, dir));
  const settings = read.state === "ok" ? read.settings : DEFAULT_SETTINGS;
  const saved = read.state === "unreadable" ? "Orchid cannot read the saved dashboard setting." : `Saved setting — ${whoCanSee(settings)}`;
  const uncertain = record.state === "untrusted" || record.state === "ok" && !live || running.state === "untrusted";
  const { now, action } = guidance(live, uncertain, running.state === "ok", settings.on);
  // Don't pass the settings (which include the access key's hash) on to any display.
  const sharingBlocked = settings.on && (!!listenAddress(settings).refused || (settings.hosts.length > 0 && !settings.key));
  const warning = (!live && uncertain) || read.state === "unreadable";
  return { dir, live, now, sharingBlocked, warning, detail: `${now} ${saved} ${action}` };
}
