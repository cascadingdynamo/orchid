import { holderGone, isOwnProcess, ownHolder, parseHolder, type Holder } from "../fs/process-holder.js";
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

/** The live daemon other than this process that `row` names, or undefined. */
function liveOther(row: string | undefined): Holder | undefined {
  const h = parseHolder(row);
  return h && !isOwnProcess(h) && !holderGone(h) ? h : undefined;
}

const read = (ledger: Ledger) => (ledger.db.prepare("SELECT value FROM kv WHERE key = ?").get(DAEMON_CLAIM) as { value: string } | undefined)?.value;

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

/** What to tell the owner when `other` holds the project, with how to stop it. */
export function otherDaemonProblem(other: Pick<Holder, "pid">, view: ProcessView = osProcessView): string {
  const cgroup = view.linux ? view.cgroup(other.pid) : undefined;
  const unit = isServiceCgroup(cgroup) ? cgroup : undefined;
  // A unit under the owner's own systemd (user@<uid>.service) is a user unit; any other service is a system one.
  const systemctl = unit && /\/user@\d+\.service\//.test(unit) ? "systemctl --user" : "sudo systemctl";
  const stop = unit ? `run \`${systemctl} stop ${unit.split("/").pop()}\`` : `press Ctrl+C in the terminal running it (pid ${other.pid})`;
  return `Another Orchid daemon already supervises this project; a second one would end the agents it runs. To stop it, ${stop}.`;
}
