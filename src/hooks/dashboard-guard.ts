/**
 * Agents may not reach the dashboard (src/dashboard.ts): a command or URL aimed at its port on
 * this machine's loopback is denied. This is defence in depth only: an interpreter can build the
 * address at run time, so the real barrier is the dashboard's session cookie, which only a
 * one-time link printed in the owner's terminal sets (docs/guide/authority.md).
 */

/** The ledger setting where a running dashboard records its port. */
export const DASHBOARD_PORT_SETTING = "dashboard.port";
/** The port the docs use; denied even before a dashboard recorded one. */
export const DEFAULT_DASHBOARD_PORT = 7420;

const LOOPBACK_WITH_PORT = /(?<![\w.-])(?:127(?:\.\d{1,3}){1,3}|localhost|0\.0\.0\.0|\[(?:0*:)*:?0*1\]|\[::ffff:127(?:\.\d{1,3}){3}\])(?::(\d{1,5}))/gi;

/** Whether `text` (a Bash command or a WebFetch URL) names one of `ports` on a loopback address. */
export function targetsDashboard(text: string, ports: number[]): boolean {
  for (const m of text.matchAll(LOOPBACK_WITH_PORT)) if (ports.includes(Number(m[1]))) return true;
  return false;
}

/** The ports to guard: the default and the one a dashboard recorded. */
export function dashboardPorts(recorded: string | undefined): number[] {
  const port = Number(recorded);
  return Number.isInteger(port) && port > 0 && port !== DEFAULT_DASHBOARD_PORT ? [DEFAULT_DASHBOARD_PORT, port] : [DEFAULT_DASHBOARD_PORT];
}
