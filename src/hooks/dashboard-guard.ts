/**
 * Agents may not reach the dashboard (src/dashboard.ts): a command or URL aimed at its port on
 * this machine's loopback is denied. This is defence in depth only: an interpreter can build the
 * address at run time, so the real barrier is the dashboard's session cookie, which only a
 * one-time link sets, and the link lives in a file only the owner can read (docs/guide/authority.md).
 */

/** The ledger setting where a running dashboard records its port. */
export const DASHBOARD_PORT_SETTING = "dashboard.port";
/** The port the docs use; denied even before a dashboard recorded one. */
export const DEFAULT_DASHBOARD_PORT = 7420;

/**
 * Every way a command may spell this machine's loopback: 127.x (short forms too), octal (0177.0.0.1)
 * and hex (0x7f000001, 0x7f.1), the decimal 2130706433, localhost with a trailing dot or under it
 * (app.localhost), 0.0.0.0, a bare 0 before a port (`0:7420`), and IPv6 ([::1], [::], [0:0:0:0:0:0:0:1],
 * [::ffff:127.0.0.1], [::ffff:7f00:1]).
 */
const LOOPBACK =
  /(?<![\w.-])(?:127(?:\.\d+){1,3}|0177(?:\.\d+){1,3}|0x7f[\da-f.x]*|2130706433|(?:[\w-]+\.)*localhost\.?|0\.0\.0\.0|0(?=:\d)|\[(?=[^\]]*:)(?:[0:]*1?|[0:]*ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|127(?:\.\d+){3}))\])(?![\w-])/i;

/**
 * Whether `text` (a Bash command or a WebFetch URL) may reach one of `ports` on this machine: it
 * names a loopback address anywhere and one of the ports as a word. Broad on purpose: a command
 * that only mentions both is denied too, which costs an agent little.
 */
export function targetsDashboard(text: string, ports: number[]): boolean {
  if (!LOOPBACK.test(text)) return false;
  return ports.some((p) => new RegExp(`(?<![\\w.])${p}(?!\\w)`).test(text));
}

/** The ports to guard: the default and the one a dashboard recorded. */
export function dashboardPorts(recorded: string | undefined): number[] {
  const port = Number(recorded);
  return Number.isInteger(port) && port > 0 && port !== DEFAULT_DASHBOARD_PORT ? [DEFAULT_DASHBOARD_PORT, port] : [DEFAULT_DASHBOARD_PORT];
}
