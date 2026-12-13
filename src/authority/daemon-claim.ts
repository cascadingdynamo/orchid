import { holderGone, isOwnProcess, ownHolder, parseHolder, type Holder } from "../fs/process-holder.js";
import os from "node:os";
import { openLedgerDb } from "../ledger/open.js";
import type { Ledger } from "../ledger/ledger.js";
import { isServiceCgroup, osProcessView, type ProcessView } from "./os.js";

/**
 * Which daemon supervises a project (#274): one row in the project's ledger naming its holder
 * (src/fs/process-holder.ts). Claimed in one write transaction (BEGIN IMMEDIATE), as the ledger's
 * leases are (src/ledger/lease.ts): a filesystem has no compare-and-swap, so two daemons started
 * together, each checking supervisor.json and then writing it, could both pass. In one
 * transaction exactly one of them writes the row; the other reads it. A row naming a holder that
 * is provably gone (holderGone: pid and start time) is taken over. supervisor.json stays what the
 * CLI reads for owner authority; this row only decides who may start.
 */
export const DAEMON_CLAIM = "supervisor:claim";

/**
 * The live daemon other than this process that `row` names, or undefined. A claim from another host
 * name is not judged here: holderGone never calls one gone, so a daemon killed before a hostname
 * change (a Mac whose name follows its network, a rebuilt container, a renamed machine) would lock
 * the project for good. Two machines never share a ledger (WAL needs shared memory), so such a claim
 * is this machine under an old name, where supervisor.json, checked before the claim (src/daemon.ts),
 * still names a live daemon; or a container on this kernel, which is not detected (its pids are in
 * another namespace): two daemons can then run, as on main, which has no single-instance check.
 */
function liveOther(row: string | undefined): Holder | undefined {
  const h = parseHolder(row);
  return h && h.host === os.hostname() && !isOwnProcess(h) && !holderGone(h) ? h : undefined;
}

const read = (ledger: Ledger) => (ledger.db.prepare("SELECT value FROM kv WHERE key = ?").get(DAEMON_CLAIM) as { value: string } | undefined)?.value;

/**
 * Whether the claim row names `pid` on this host and that holder is provably gone: supervisor.json
 * naming the same pid is then the same dead daemon's, whatever process has that pid now (supervisor.json
 * has no start time on macOS or Windows, so a reused pid would pass as it).
 */
export function claimProvesGone(ledger: Ledger, pid: number): boolean {
  const h = parseHolder(read(ledger));
  return !!h && h.host === os.hostname() && h.pid === pid && holderGone(h);
}

/** Another live daemon holding the project's claim, or undefined. */
export function claimHolder(ledger: Ledger): Holder | undefined {
  return liveOther(read(ledger));
}

/**
 * Claim the project for this process: the row written (`mine`, for releaseDaemonClaim), or the live daemon that holds it.
 * `afterRead` is a test hook, run between the read and the write, so a test can hold racing claimers there.
 */
export function claimDaemon(ledger: Ledger, afterRead?: () => void): { mine: string } | { other: Holder } {
  return ledger.db
    .transaction((): { mine: string } | { other: Holder } => {
      const other = liveOther(read(ledger));
      afterRead?.();
      if (other) return { other };
      const mine = JSON.stringify(ownHolder());
      ledger.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(DAEMON_CLAIM, mine);
      return { mine };
    })
    .immediate();
}

/** Drop the claim, only where the row still names this claim. */
export function releaseDaemonClaim(dbFile: string, mine: string): void {
  const db = openLedgerDb(dbFile);
  try {
    db.prepare("DELETE FROM kv WHERE key = ? AND value = ?").run(DAEMON_CLAIM, mine);
  } finally {
    db.close();
  }
}

/**
 * What to tell the owner when `other` holds the project, with how to stop it. A unit is named only
 * when the daemon is its top process (its parent is outside the unit, so systemd started it): a
 * daemon run from a terminal app's or tmux's service, or from a CI runner's, shares that unit with
 * its parent, and stopping the unit would end the terminal or runner. A user unit is named only for
 * this user's own systemd. Anywhere else: Ctrl+C where it runs, or `kill` (SIGTERM stops it cleanly);
 * inside a service, also the read-only `systemctl status <pid>`, for a service that starts it again.
 */
export function otherDaemonProblem(other: Pick<Holder, "pid">, view: ProcessView = osProcessView, uid = process.getuid?.()): string {
  const cgroup = view.linux ? view.cgroup(other.pid) : undefined;
  const parent = isServiceCgroup(cgroup) ? view.parent(other.pid) : undefined;
  const up = parent === undefined ? undefined : view.cgroup(parent);
  const unit = up !== undefined && up !== cgroup && !up.startsWith(`${cgroup}/`) ? cgroup : undefined;
  const user = unit?.match(/\/user@(\d+)\.service\//)?.[1];
  const systemctl = user === undefined ? "sudo systemctl" : Number(user) === uid ? "systemctl --user" : undefined;
  const pidAdvice = `press Ctrl+C in the terminal running it, or run \`kill ${other.pid}\``;
  // Inside a service it is not the top of (a keeper's child, npx, a terminal app's unit): name nothing to stop, only where to look.
  // Under this user's systemd the system manager would name only user@<uid>.service, the user manager.
  const status = cgroup?.includes(`/user@${uid}.service/`) ? "systemctl --user status" : "systemctl status";
  const inService = isServiceCgroup(cgroup) ? `; if a service starts it again, \`${status} ${other.pid}\` names that service` : "";
  const stop = unit && systemctl ? `run \`${systemctl} stop ${unit.split("/").pop()}\`` : pidAdvice + inService;
  return `Another Orchid daemon already supervises this project; a second one would end the agents it runs. To stop it, ${stop}.`;
}
