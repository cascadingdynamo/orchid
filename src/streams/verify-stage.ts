import type { CiSource } from "../github/ci.js";
import type { Ledger, Stream } from "../ledger/ledger.js";
import { NOT_READY_LABEL, type PullRequests } from "../forge/pulls.js";
import { baseOf } from "./landed.js";
import { awaitingMerge, holdsSlot } from "./next.js";
import { headWaits, type WaitKind } from "./pressure.js";
import { isSpikeStream } from "./spike.js";
import { savedPr } from "./work-state.js";
import { LINE_BREAK } from "../text/lines.js";

export { NOT_READY_LABEL };

/**
 * Verification by lifecycle state (#339 P4 and P5). The one place that decides whether the head of
 * one of Orchid's own PRs is a landing candidate, and what follows on the forge:
 *
 * - **candidate**: the stream's tasks are done and no review sent this head back. The project's CI
 *   runs everything on it. Orchid keeps no label on the PR.
 * - **working**: the stream has unfinished work (a pre-merge fix task, a sync task, an editor at
 *   work) or its head got changes requested or review findings, so it will be replaced. Orchid puts
 *   NOT_READY_LABEL on the PR, which the project's CI may read to hold its costly checks, and
 *   cancels the queued and running CI runs of exactly that head (P5).
 *
 * Which checks are costly, and which changes make one relevant early, is the project's say in its
 * own CI (for Orchid, .github/ci-plan.json); nothing here names a job or an operating system.
 * Nothing here passes, skips or marks a check: the merge still needs every required check green
 * on the exact head that lands (merge.ts ciWait), and a skipped required check is not a pass.
 *
 * Only Orchid's own PRs are touched: the streams in this project's ledger, each on its own branch,
 * never the base branch. A head that is a landing candidate is never cancelled; if a head Orchid
 * cancelled becomes a candidate again (a finding withdrawn with no new push), its runs start again.
 */

export type VerifyStage = "candidate" | "working";

/** Wait kinds that mean the PR's head goes back for fixes: a new head will replace it. */
const SENT_BACK = new Set<WaitKind>(["changes", "findings"]);

export function verifyStage(ledger: Ledger, stream: Stream, now = Date.now()): { stage: VerifyStage; why: string; head?: string } {
  if (!awaitingMerge(ledger, stream)) {
    const open = ledger.streamTasks(stream.id).filter((t) => t.status !== "done" && t.status !== "dropped");
    return { stage: "working", why: open.length ? `tasks not done: ${open.map((t) => t.id).join(", ")}` : holdsSlot(ledger, stream) ? "an editor is at work on it" : `the stream is ${stream.status}` };
  }
  const waits = headWaits(ledger, stream.id, now);
  const back = waits?.kinds.filter((k) => SENT_BACK.has(k)) ?? [];
  if (back.length) return { stage: "working", why: `its head ${waits!.head.slice(0, 7)} was sent back (${back.join(", ")})`, head: waits!.head };
  return { stage: "candidate", why: "its tasks are done and no review sent its head back" };
}

/** What the last sync did for the stream's PR, so the forge is called only when the stage changes. */
interface StageRecord {
  pr: number;
  stage: VerifyStage;
  /** The head whose runs Orchid cancelled, and those runs. */
  sha?: string;
  cancelled?: number[];
}

const stageKey = (stream: string) => `land.stage:${stream}`;

function readStage(ledger: Ledger, stream: string): StageRecord | undefined {
  try {
    const v = JSON.parse(ledger.getSetting(stageKey(stream)) ?? "null") as StageRecord | null;
    return v && typeof v.pr === "number" && (v.stage === "candidate" || v.stage === "working") ? v : undefined;
  } catch {
    return undefined;
  }
}

/** A merged or closed stream's PR has no stage. */
export function clearStage(ledger: Ledger, stream: string): void {
  ledger.setSetting(stageKey(stream), undefined);
}

export interface StageEnv {
  ledger: Ledger;
  config: { merge?: { base?: string }; release?: { branch?: string } };
  pulls: PullRequests;
  ci: CiSource;
}

/**
 * Bring the forge in line with the stream's stage, when it changed since the last pass (or this PR
 * was not seen before). Returns what it did, for the event log, or undefined when nothing changed.
 */
export async function syncVerifyStage(env: StageEnv, stream: Stream): Promise<string | undefined> {
  const { ledger, pulls, ci } = env;
  const saved = savedPr(ledger, stream.id);
  if (!saved || !stream.branch || stream.branch === baseOf(env.config) || isSpikeStream(ledger, stream)) return undefined;
  const want = verifyStage(ledger, stream);
  const last = readStage(ledger, stream.id);
  if (last?.pr === saved.number && last.stage === want.stage) return undefined;
  const pr = await pulls.get(saved.number);
  if (!pr || pr.state !== "open" || pr.head !== stream.branch) {
    clearStage(ledger, stream.id);
    return undefined;
  }
  const labelled = (pr.labels ?? []).includes(NOT_READY_LABEL);
  const rec: StageRecord = { pr: pr.number, stage: want.stage };
  const did: string[] = [];
  if (want.stage === "working") {
    if (!labelled && pulls.setReadyToLand) {
      await pulls.setReadyToLand(pr.number, false);
      did.push(`labelled "${NOT_READY_LABEL}"`);
    }
    // P5: the runs of exactly this head, and only when it is the head that was sent back.
    if (ci.cancelRuns && pr.headSha && (!want.head || want.head === pr.headSha)) {
      const cancelled = await ci.cancelRuns({ sha: pr.headSha, branch: stream.branch, pr: pr.number });
      rec.sha = pr.headSha;
      rec.cancelled = cancelled.map((r) => r.id);
      if (cancelled.length) did.push(`cancelled ${cancelled.map((r) => `${r.name} (${r.id})`).join(", ")} on ${pr.headSha.slice(0, 7)}`);
    }
  } else {
    if (labelled && pulls.setReadyToLand) {
      await pulls.setReadyToLand(pr.number, true);
      did.push(`took "${NOT_READY_LABEL}" off`);
    }
    // A head Orchid cancelled that lands after all: its runs start again, so no check is left unrun.
    if (last?.pr === pr.number && last.cancelled?.length && last.sha && last.sha === pr.headSha && ci.rerunRuns) {
      await ci.rerunRuns(last.cancelled);
      did.push(`started again ${last.cancelled.join(", ")} on ${last.sha.slice(0, 7)}`);
    }
  }
  ledger.setSetting(stageKey(stream.id), JSON.stringify(rec));
  const line = `PR #${pr.number} for ${stream.id} is ${want.stage === "candidate" ? "a landing candidate" : "not ready to land"}: ${want.why}${did.length ? `; ${did.join("; ")}` : ""}.`;
  ledger.logEvent("stream.verify_stage", { stream: stream.id, pr: pr.number, stage: want.stage, why: want.why, sha: pr.headSha ?? null, did }, "supervisor");
  return line;
}

const LIVE = new Set(["open", "review"]);

/** Every one of Orchid's own live streams with a PR: the land pass runs this after its merges. */
export async function syncVerifyStages(env: StageEnv): Promise<string[]> {
  const out: string[] = [];
  for (const s of env.ledger.listStreams()) {
    if (!LIVE.has(s.status) || !savedPr(env.ledger, s.id)) continue;
    try {
      const line = await syncVerifyStage(env, s);
      if (line) out.push(line);
    } catch (err) {
      // The forge refused: the next pass tries again, since nothing was recorded.
      env.ledger.logEvent("stream.verify_stage_failed", { stream: s.id, error: (err as Error).message.split(LINE_BREAK)[0] }, "supervisor");
    }
  }
  return out;
}
