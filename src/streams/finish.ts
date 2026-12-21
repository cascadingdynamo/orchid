import { fixesAllowed } from "../actors/idle.js";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Stream, Task } from "../ledger/ledger.js";
import { isGeneratedId } from "../ledger/task-ids.js";
import { awaitingMerge, holdsSlot, unstreamedReady } from "./next.js";
import { ROUNDS_TO_TELL } from "./pre-merge.js";
import { headWaits, integrationPressure } from "./pressure.js";
import { isSpikeStream } from "./spike.js";
import { usageBudget } from "./usage.js";
import { savedPr } from "./work-state.js";

/**
 * The finish action (#428, part of #319). When one of Orchid's own PRs is stuck on changes a
 * reviewer with write access requested, or on Orchid's own open review warnings, and its stream's
 * tasks are all done with no fix round under way, `orchid next` under integration pressure offers
 * one fix task for that stream. The task inherits its authority from the stream's approved work
 * (owner, 2026-12-09): "strictly limited to completing its original accepted scope. It must not
 * become a general route for agents to authorize new work."
 *
 * Bounds, held here and nowhere else:
 * - It is offered and admitted only for an open, non-spike stream with accepted work done, its
 *   saved PR (Orchid's own) and that PR's fresh land-pass record, read after the stream's last
 *   work finished and with the PR at the branch's head. Anything else: no action.
 * - Its scope is that PR's open findings. Nothing the caller says reaches the task: its id, title,
 *   lane, stream, branch and parent all come from the ledger. Change requests from anyone without
 *   write access, open threads and the owner's no are `changes-held`: the owner decides those.
 * - One per PR head, at most ROUNDS_TO_TELL per PR; the last one tells the owner once.
 * - Recorded as FINISH_ADMITTED with the authorising stream and task, and who asked.
 * - `admitFinish` is the one entry point, reached only from `orchid next` (a guard test holds it).
 * Agent-written tasks are untouched: `orchid task add` files them through admission as before, and
 * no one can file or rewrite a task with a finish task's id (src/ledger/task-ids.ts).
 */

/**
 * The waits a finish task may fix. A conflict is not one yet: #429 defines it, and a conflict
 * between two unmerged streams must never lead an agent to merge another stream's work.
 */
const FINISHABLE: ReadonlyMap<string, string> = new Map([
  ["changes", "address the changes a reviewer with write access requested"],
  ["findings", "fix or answer the open review warnings"],
]);

export const FINISH_ADMITTED = "stream.finish_admitted";
/** Told once, when a PR's last finish round is admitted. */
export const FINISH_ROUNDS = "stream.finish_rounds";

export interface FinishOffer {
  stream: Stream;
  pr: number;
  head: string;
  /** The finishable kinds the land pass recorded on that head. */
  kinds: string[];
  /** The stream's first accepted task, which the finish task completes: its authority. */
  authorisedBy: string;
  /** This PR's finish round it would be, from 1. */
  round: number;
}

function admitted(ledger: Ledger, stream: string) {
  return ledger.eventsSince(0, FINISH_ADMITTED).filter((e) => e.payload.stream === stream);
}

/** Whether `stream` may be finished now, and on what; undefined (fail closed) for anything else. */
function offerFor(ledger: Ledger, s: Stream): FinishOffer | undefined {
  if (s.status !== "open" || !s.branch || isSpikeStream(ledger, s)) return undefined;
  // No fix round under way: every task done or dropped, no editor at work.
  if (!awaitingMerge(ledger, s)) return undefined;
  // Approved: its first accepted task is done. Tasks Orchid made itself (a finish task, a finding,
  // a merge-main task) never authorise one.
  const tasks = ledger.streamTasks(s.id);
  const authorisedBy = tasks.find((t) => t.status === "done" && !isGeneratedId(ledger, t.id))?.id;
  if (!authorisedBy) return undefined;
  // Orchid's own PR, as the land pass last saw it (headWaits reads only the stream's saved PR).
  const pr = savedPr(ledger, s.id);
  const w = headWaits(ledger, s.id);
  if (!pr || !w || w.pr !== pr.number || !w.head || !w.at) return undefined;
  // A PR behind its branch has work the pass has not judged; work finished since the pass, too.
  if (w.kinds.includes("stale-head") || tasks.some((t) => t.updated_at > w.at!)) return undefined;
  const kinds = w.kinds.filter((k) => FINISHABLE.has(k));
  if (!kinds.length) return undefined;
  const rounds = admitted(ledger, s.id).filter((e) => e.payload.pr === w.pr);
  if (rounds.length >= ROUNDS_TO_TELL || rounds.some((e) => e.payload.head === w.head)) return undefined;
  return { stream: s, pr: w.pr, head: w.head, kinds, authorisedBy, round: rounds.length + 1 };
}

/**
 * The one finish action `orchid next` offers now: under integration pressure, outside Maintenance,
 * with no critical work waiting to open and a slot free, for the stuck PR with the lowest number.
 */
export function finishOffer(ledger: Ledger, config: OrchidConfig): FinishOffer | undefined {
  if (fixesAllowed(ledger) || unstreamedReady(ledger).some((t) => t.severity === "critical")) return undefined;
  if (!integrationPressure(ledger, config).on) return undefined;
  const holding = ledger.listStreams().filter((s) => holdsSlot(ledger, s)).length;
  if (holding >= usageBudget(ledger, config, Date.now(), undefined).cap) return undefined;
  const offers = ledger.listStreams().flatMap((s) => offerFor(ledger, s) ?? []);
  return offers.sort((a, b) => a.pr - b.pr)[0];
}

/** The finish task's title: the PR and its open findings, nothing else. */
export function finishTitle(o: FinishOffer): string {
  return `Finish PR #${o.pr} of ${o.stream.id}: ${o.kinds.map((k) => FINISHABLE.get(k)).join("; ")}. Only that PR's open findings; new work goes to the inbox`;
}

/** The PR and checks Orchid admitted. A task name on its own proves nothing. */
export function finishCriteria(ledger: Ledger, task: string): string[] {
  const offer = ledger.listEvents({ kind: FINISH_ADMITTED, task, limit: 1 })[0]?.payload;
  if (typeof offer?.pr !== "number" || !Array.isArray(offer.kinds)) return [];
  return offer.kinds.flatMap((k) => FINISHABLE.has(k) ? [`For PR #${offer.pr}, ${FINISHABLE.get(k)}`] : []);
}

/**
 * Admit the finish task `orchid next` offered for `stream` (the one entry point). The offer is
 * worked out again inside the write, and must be for that stream: otherwise it throws and nothing
 * is written. Only the stream's id comes in, and who asked (for the record); everything else is
 * read from the ledger.
 */
export function admitFinish(ledger: Ledger, config: OrchidConfig, stream: string, actor: string): Task {
  return ledger.transaction(() => {
    const o = finishOffer(ledger, config);
    if (!o || o.stream.id !== stream) throw new Error(`Refused: ${stream} has no finish action now. Finishing work is offered by orchid next for a stuck PR of an approved stream, and only for that PR's open findings.`);
    // Keyed by the head it finishes, so nothing filed before can take its id (task-ids.ts reserves the form).
    const base = `${o.stream.id}-finish-${o.head.slice(0, 12)}`;
    let id = base;
    for (let n = 2; ledger.getTask(id); n++) id = `${base}-${n}`;
    const task = ledger.addTask({ id, title: finishTitle(o), status: "ready", lane: o.stream.lane, stream_id: o.stream.id, parent: o.authorisedBy, priority: 1 });
    ledger.logEvent(FINISH_ADMITTED, { task: id, stream: o.stream.id, authorised_by: o.authorisedBy, pr: o.pr, head: o.head, branch: o.stream.branch, kinds: o.kinds, round: o.round }, String(actor));
    if (o.round === ROUNDS_TO_TELL) {
      ledger.logEvent(FINISH_ROUNDS, { stream: o.stream.id, pr: o.pr, rounds: o.round, task: id }, "supervisor");
    }
    return task;
  });
}

/** The owner's notice for FINISH_ROUNDS: one line in the stream's thread. */
export function finishRoundsLine(p: { pr?: unknown; rounds?: unknown }): string {
  return `PR #${String(p.pr)} gets its finish round ${String(p.rounds)} of ${ROUNDS_TO_TELL}. If it is still stuck after this one, Orchid offers no more: you decide what it needs.`;
}
