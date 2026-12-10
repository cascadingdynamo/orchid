import type { OrchidConfig } from "../config.js";
import type { Ledger, Stream, Task } from "../ledger/ledger.js";
import { awaitingMerge, holdsSlot } from "./next.js";
import { headWaits, integrationPressure } from "./pressure.js";
import { isSpikeStream } from "./spike.js";
import { usageBudget } from "./usage.js";
import { savedPr } from "./work-state.js";

/**
 * The finish action (#428, part of #319). When one of Orchid's own PRs is stuck on open review
 * findings, or on a recorded conflict with Orchid's own work, and its stream's tasks are all done
 * with no fix round under way, `orchid next` under integration pressure offers one fix task for that
 * stream. The task inherits its authority from the stream's approved work (owner, 2026-12-09):
 * "strictly limited to completing its original accepted scope. It must not become a general route
 * for agents to authorize new work."
 *
 * Bounds, held here and nowhere else:
 * - It is offered and admitted only for an open, non-spike stream with accepted work done, its
 *   saved PR (Orchid's own) and that PR's fresh land-pass record. Anything else: no action.
 * - Its scope is the open findings or conflict of that PR. Nothing the caller says reaches the task:
 *   its title, lane, stream, branch and parent all come from the ledger.
 * - One per PR head, recorded as FINISH_ADMITTED with the authorising stream and task.
 * - `admitFinish` is the one entry point, reached only from `orchid next` (a guard test holds it).
 * Agent-written tasks are untouched: `orchid task add` files them through admission as before.
 */

/** The waits a finish task may fix. `conflict` is the kind real conflict detection records (#429). */
const FINISHABLE: ReadonlyMap<string, string> = new Map([
  ["changes", "address the changes requested and the open review threads"],
  ["findings", "fix or answer the open review warnings"],
  ["conflict", "resolve its conflict with Orchid's own work"],
]);

export const FINISH_ADMITTED = "stream.finish_admitted";

export interface FinishOffer {
  stream: Stream;
  pr: number;
  head: string;
  /** The finishable kinds the land pass recorded on that head. */
  kinds: string[];
  /** The stream's accepted task the finish task completes: its authority. */
  authorisedBy: string;
}

const finishPrefix = (stream: string) => `${stream}-finish-`;

function heads(ledger: Ledger, stream: string): Set<string> {
  return new Set(ledger.eventsSince(0, FINISH_ADMITTED).filter((e) => e.payload.stream === stream).map((e) => String(e.payload.head)));
}

/** Whether `stream` may be finished now, and on what; undefined (fail closed) for anything else. */
function offerFor(ledger: Ledger, s: Stream): FinishOffer | undefined {
  if (s.status !== "open" || !s.branch || isSpikeStream(ledger, s)) return undefined;
  // No fix round under way: every task done or dropped, no editor at work.
  if (!awaitingMerge(ledger, s)) return undefined;
  // Approved: the stream holds accepted work that is done. A finish task never authorises another.
  const accepted = ledger.streamTasks(s.id).filter((t) => t.status === "done" && !t.id.startsWith(finishPrefix(s.id)));
  const authorisedBy = accepted.at(-1)?.id;
  if (!authorisedBy) return undefined;
  // Orchid's own PR, as the land pass last saw it (headWaits reads only the stream's saved PR).
  const pr = savedPr(ledger, s.id);
  const w = headWaits(ledger, s.id);
  if (!pr || !w || w.pr !== pr.number || !w.head) return undefined;
  const kinds = w.kinds.filter((k) => FINISHABLE.has(k));
  if (!kinds.length || heads(ledger, s.id).has(w.head)) return undefined;
  return { stream: s, pr: w.pr, head: w.head, kinds, authorisedBy };
}

/**
 * The one finish action `orchid next` offers now: under integration pressure, with a slot free,
 * for the stuck PR with the lowest number (the oldest). Undefined otherwise.
 */
export function finishOffer(ledger: Ledger, config: OrchidConfig): FinishOffer | undefined {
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

/**
 * Admit the finish task `orchid next` offered for `stream` (the one entry point). The offer is
 * worked out again inside the write, and must be for that stream: otherwise it throws and nothing
 * is written. Only the stream's id comes in; everything else is read from the ledger.
 */
export function admitFinish(ledger: Ledger, config: OrchidConfig, stream: string): Task {
  return ledger.transaction(() => {
    const o = finishOffer(ledger, config);
    if (!o || o.stream.id !== stream) throw new Error(`Refused: ${stream} has no finish action now. Finishing work is offered by orchid next for a stuck PR of an approved stream, and only for that PR's open findings.`);
    const id = `${finishPrefix(o.stream.id)}${ledger.countTasksWithPrefix(finishPrefix(o.stream.id)) + 1}`;
    const task = ledger.addTask({ id, title: finishTitle(o), status: "ready", lane: o.stream.lane, stream_id: o.stream.id, parent: o.authorisedBy, priority: 1 });
    ledger.logEvent(FINISH_ADMITTED, { task: id, stream: o.stream.id, authorised_by: o.authorisedBy, pr: o.pr, head: o.head, branch: o.stream.branch, kinds: o.kinds });
    return task;
  });
}
