import type { Ledger, Task } from "../ledger/ledger.js";
import { taskChecklist, uncovered } from "./checklist.js";
import { heldLabel, taskHold } from "./env-hold.js";

/**
 * Built, landed, verified: the one place that decides how far a finished task's work has got.
 * The ledger keeps its `done` status (the done gate's evidence is about the branch), but no
 * surface shows a bare "done" (owner, 2026-12-05: the first self-run claimed work was done while
 * it sat on unmerged branches). A done task is
 * - built: its done gate passed on its branch; the work is not on the default branch yet;
 * - landed: its work is on the default branch (its stream merged, or the issue sync saw one of its
 *   own commits there, `taskLanding` in landed.ts);
 * - verified: landed, and an independent verifier re-ran the proof on the default branch and
 *   checked every point of the task's issue (`orchid task verify`).
 * Reading the state never touches git or the network, so every surface can ask often; the sync
 * and the merge write what they learned.
 */

export const WORK_STATES = ["built", "landed", "verified"] as const;
export type WorkState = (typeof WORK_STATES)[number];

/** A link that proves work is on the default branch: the merged PR, or the commit. */
export interface Proof {
  label: string;
  url?: string;
}

export interface Verification {
  /** The default-branch commit the verifier checked. */
  commit: string;
  /** The command or test it re-ran. */
  proof: string;
  /** Each point of the issue's checklist, and what showed it holds. */
  points: { text: string; ok: boolean; evidence: string; unticked?: true }[];
  actor: string;
  at: string;
}

/** The PR saved on the stream (`github.pr:<stream>`, written when it is opened or synced), by number. */
export function savedPr(ledger: Ledger, stream: string): { number: number; url: string } | undefined {
  const v = parse<{ number?: number; url?: string }>(ledger.getSetting(`github.pr:${stream}`));
  return v?.number ? { number: v.number, url: v.url ?? "" } : undefined;
}

const landedKey = (task: string) => `work.landed:${task}`;
/** Where a task's verification is kept. Written only through recordVerification (src/streams/verify.ts), which asks who may record it. */
export const verifiedKey = (task: string) => `work.verified:${task}`;

function parse<T>(raw: string | undefined | null): T | undefined {
  try {
    return (JSON.parse(raw ?? "null") as T | null) ?? undefined;
  } catch {
    return undefined;
  }
}

type LandingRecord = { pr?: { number: number; url: string }; commit?: string };

/** The proof as recorded. A PR may also have a commit needed to check a release target. */
export function recordedLanding(ledger: Ledger, taskId: string): LandingRecord | undefined {
  return parse<LandingRecord>(ledger.getSetting(landedKey(taskId)));
}

/** Record that a done task's work is on the default branch, with what proves it. */
export function recordLanding(ledger: Ledger, taskId: string, proof: LandingRecord): void {
  // A later sync sometimes knows only that the stream merged. Keep the known landing
  // commit until the task is reworked or reverted (clearLanding).
  const commit = proof.commit ?? recordedLanding(ledger, taskId)?.commit;
  const next = JSON.stringify(commit ? { ...proof, commit } : proof);
  if (ledger.getSetting(landedKey(taskId)) === next) return;
  ledger.setSetting(landedKey(taskId), next);
  ledger.logEvent("task.landed", { task: taskId, ...proof });
}

/** Forget a landing (the work was reverted, or the task is worked again). */
export function clearLanding(ledger: Ledger, taskId: string): void {
  if (ledger.getSetting(landedKey(taskId))) ledger.setSetting(landedKey(taskId), "");
  if (ledger.getSetting(verifiedKey(taskId))) ledger.setSetting(verifiedKey(taskId), "");
}

/** Forget a verification only: later work landed that it did not check (#620). */
export function forgetVerification(ledger: Ledger, taskId: string): void {
  if (ledger.getSetting(verifiedKey(taskId))) ledger.setSetting(verifiedKey(taskId), "");
}

export function verification(ledger: Ledger, taskId: string): Verification | undefined {
  return parse<Verification>(ledger.getSetting(verifiedKey(taskId)));
}

/** What proves the task's work is on the default branch, if anything does. */
export function landingProof(ledger: Ledger, task: Task, commitUrl?: (sha: string) => string | undefined): Proof | undefined {
  const rec = recordedLanding(ledger, task.id);
  const stream = task.stream_id ? ledger.getStream(task.stream_id) : undefined;
  const pr = rec?.pr ?? (stream?.status === "merged" && task.stream_id ? savedPr(ledger, task.stream_id) : undefined);
  if (pr) return { label: `PR #${pr.number}`, url: pr.url || undefined };
  if (rec?.commit) return { label: `commit ${rec.commit.slice(0, 10)}`, url: commitUrl?.(rec.commit) };
  if (rec || stream?.status === "merged") return { label: stream ? `stream ${stream.id}, merged` : "on the default branch" };
  return undefined;
}

/** How far a task's work has got, or undefined while it is not done. */
export function workState(ledger: Ledger, task: Task): WorkState | undefined {
  if (task.status !== "done") return undefined;
  if (!landingProof(ledger, task)) return "built";
  return isVerified(ledger, task) ? "verified" : "landed";
}

/**
 * Whether the verifier's report shows the work holds: a proof it re-ran, at least one checked
 * point, none that failed, and every point of the task's checklist covered. A report that checked
 * nothing once counted as verified ([].every is true).
 */
export function isVerified(ledger: Ledger, task: Task): boolean {
  const v = verification(ledger, task.id);
  if (!v || !v.proof?.trim() || !v.points.length || !v.points.every((p) => p.ok)) return false;
  return uncovered(taskChecklist(ledger, task), v.points).length === 0;
}

/**
 * The status to show for a task: its ledger status, with done shown as built, landed or verified, and
 * a task a cause in the machine holds shown with that cause, since when, and what to do (#500).
 */
export function statusLabel(ledger: Ledger, task: Task, cmd?: string): string {
  const hold = taskHold(ledger, task.id);
  if (hold) return heldLabel(hold, cmd);
  return workState(ledger, task) ?? task.status;
}

/** Counts of finished work in a set of tasks, as one short line: "1 built, 2 landed of 4". */
export function progressLine(ledger: Ledger, tasks: Task[]): string {
  const counts = new Map<WorkState, number>();
  for (const t of tasks) {
    const s = workState(ledger, t);
    if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const parts = WORK_STATES.filter((s) => counts.get(s)).map((s) => `${counts.get(s)} ${s}`);
  return `${parts.length ? parts.join(", ") : "0 built"} of ${tasks.length}`;
}
