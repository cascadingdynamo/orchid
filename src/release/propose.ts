import { consumeAnswer, isYes } from "../ledger/answers.js";
import type { Ledger } from "../ledger/ledger.js";
import { workState } from "../streams/work-state.js";
import type { Shell } from "../update/update.js";
import type { ReleaseConfig } from "./config.js";
import { scopeProblem } from "./scope.js";
import { planRelease } from "./release.js";

/**
 * When every task in a milestone has landed (or was dropped), Orchid asks the owner whether to release (a
 * confirm question). It never releases on its own: only an approved question leads to a
 * release, and it still passes the same gates as `orchid release`.
 */

const KEY = "release.proposals";

export interface Proposal {
  milestone: string;
  /** "asked": waiting; "approved": the owner said yes, release pending; "pending": its release PR waits to merge; "released", "declined", "nothing", "failed". */
  status: "asked" | "approved" | "pending" | "released" | "declined" | "nothing" | "failed";
  question?: number;
  version?: string;
  at: string;
  note?: string;
}

export function proposals(ledger: Ledger): Proposal[] {
  return JSON.parse(ledger.getSetting(KEY) ?? "[]") as Proposal[];
}

function save(ledger: Ledger, list: Proposal[]): void {
  ledger.setSetting(KEY, JSON.stringify(list));
}

/**
 * Milestones whose tasks are all landed (or verified) or dropped, with at least one landed: a
 * release is cut from the default branch, so work that is only built on a branch does not count
 * (workState, the one definition of built, landed and verified).
 */
export function completeMilestones(ledger: Ledger): string[] {
  const by = new Map<string, ("landed" | "dropped" | "open")[]>();
  for (const t of ledger.listTasks()) {
    if (!t.milestone) continue;
    const state = workState(ledger, t);
    const s = t.status === "dropped" ? "dropped" : state === "landed" || state === "verified" ? "landed" : "open";
    by.set(t.milestone, [...(by.get(t.milestone) ?? []), s]);
  }
  return [...by].filter(([, s]) => !s.includes("open") && s.includes("landed")).map(([m]) => m);
}

/** Ask about each newly complete milestone. Returns the questions asked. */
export function proposeReleases(o: { ledger: Ledger; config: ReleaseConfig; roadmap?: string; root: string; shell: Shell; now?: Date }): Proposal[] {
  if (!o.config.enabled || !o.config.proposeOnMilestone) return [];
  const list = proposals(o.ledger);
  const asked: Proposal[] = [];
  for (const milestone of completeMilestones(o.ledger)) {
    if (list.some((p) => p.milestone === milestone)) continue;
    const at = (o.now ?? new Date()).toISOString();
    let plan;
    try {
      plan = planRelease({ root: o.root, config: o.config, shell: o.shell, now: o.now });
    } catch (err) {
      list.push({ milestone, status: "failed", at, note: (err as Error).message });
      continue;
    }
    if (plan.version === "none") {
      list.push({ milestone, status: "nothing", at, note: plan.reason });
      continue;
    }
    // A completed phase may still leave a different phase's release commitments open.
    if (scopeProblem(o, plan.tag)) continue;
    const counted = plan.commits.length;
    const q = o.ledger.askQuestion({
      agent_id: `release:${milestone}`,
      kind: "confirm",
      text: `Milestone "${milestone}" is complete. Release ${plan.tag} (${plan.bump} bump, ${counted} commit(s) since ${plan.previous?.tag ?? "the start"})? Approving runs orchid release with its checks; the version is recomputed then.`,
      recommend: "approve",
      why: "Every task in the milestone has landed on main, and the release runs its own checks before it publishes.",
    });
    const p: Proposal = { milestone, status: "asked", question: q.id, version: plan.version, at };
    list.push(p);
    asked.push(p);
    o.ledger.logEvent("release.proposed", { milestone, version: plan.version, question: q.id }, "supervisor");
  }
  save(o.ledger, list);
  return asked;
}

/** Move answered proposals on: approved ones are returned to release, refused ones are closed. */
export function approvedProposals(ledger: Ledger): Proposal[] {
  const list = proposals(ledger);
  const out: Proposal[] = [];
  for (const p of list) {
    if (p.status !== "asked" || p.question === undefined) continue;
    const q = consumeAnswer(ledger, p.question);
    if (!q || q.status === "open") continue;
    if (isYes(q)) {
      p.status = "approved";
      out.push(p);
    } else p.status = "declined";
  }
  save(ledger, list);
  return out;
}

export function settleProposal(ledger: Ledger, milestone: string, status: Proposal["status"], note?: string): void {
  const list = proposals(ledger);
  const p = list.find((x) => x.milestone === milestone);
  if (!p) return;
  p.status = status;
  if (note) p.note = note;
  save(ledger, list);
  ledger.logEvent(`release.${status}`, { milestone, note }, "supervisor");
}
