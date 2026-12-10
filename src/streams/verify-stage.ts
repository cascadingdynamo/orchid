import type { CheckRun, CiSource } from "../github/ci.js";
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
  /** For a candidate, the head it was seen at; for a head sent back, the head whose runs Orchid cancelled. */
  sha?: string;
  /** Runs Orchid cancelled on `sha`; kept while that head is a candidate, until they ran again. */
  cancelled?: number[];
  /** The cancelled runs are settled: started again, or other runs of that head reported instead. */
  settled?: boolean;
  /** Required checks no runner took on `sha` that Orchid reran, each once per head (#260). Kept across stage changes. */
  noRunner?: { sha: string; rerun: string[] };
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

/** The no-runner reruns recorded for the stream's PR `pr` (#260), whatever its stage record holds. */
function readNoRunner(ledger: Ledger, stream: string, pr: number): StageRecord["noRunner"] {
  try {
    const v = JSON.parse(ledger.getSetting(stageKey(stream)) ?? "null") as Partial<StageRecord> | null;
    const n = v?.pr === pr ? v.noRunner : undefined;
    return n && typeof n.sha === "string" && Array.isArray(n.rerun) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** A merged or closed stream's PR has no stage. */
export function clearStage(ledger: Ledger, stream: string): void {
  ledger.setSetting(stageKey(stream), undefined);
  ledger.setSetting(`land.stage_failed:${stream}`, undefined);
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
  if (last?.pr === saved.number && last.stage === want.stage) {
    return want.stage === "candidate" && last.cancelled?.length && !last.settled && last.sha ? settleCancelled(env, stream, last) : undefined;
  }
  const pr = await pulls.get(saved.number);
  if (!pr || pr.state !== "open" || pr.head !== stream.branch) {
    clearStage(ledger, stream.id);
    return undefined;
  }
  const labelled = (pr.labels ?? []).includes(NOT_READY_LABEL);
  const noRunner = readNoRunner(ledger, stream.id, pr.number);
  const rec: StageRecord = { pr: pr.number, stage: want.stage, ...(want.stage === "candidate" && pr.headSha ? { sha: pr.headSha } : {}), ...(noRunner ? { noRunner } : {}) };
  const did: string[] = [];
  const failKey = `land.stage_failed:${stream.id}`;
  try {
    if (want.stage === "working") {
      if (!labelled && pulls.setReadyToLand) {
        await pulls.setReadyToLand(pr.number, false);
        did.push(`labelled "${NOT_READY_LABEL}"`);
      }
      // P5: only the head that was sent back. Findings name their head; unfinished work sends back
      // the head this PR was a candidate at. A newer head (a fix pushed before its task was marked
      // done) is the next candidate, and its runs are left alone.
      const sentBack = want.head ? want.head === pr.headSha : last?.pr === pr.number && last.stage === "candidate" && last.sha === pr.headSha;
      if (ci.cancelRuns && pr.headSha && sentBack) {
        const cancelled = await ci.cancelRuns({ sha: pr.headSha, branch: stream.branch, pr: pr.number });
        rec.sha = pr.headSha;
        rec.cancelled = cancelled.map((r) => r.id);
        if (cancelled.length) did.push(`cancelled ${cancelled.map((r) => `${r.name} (${r.id})`).join(", ")} on ${pr.headSha.slice(0, 7)}`);
      }
    } else {
      const unlabelled = labelled && !!pulls.setReadyToLand;
      if (unlabelled) {
        await pulls.setReadyToLand!(pr.number, true);
        did.push(`took "${NOT_READY_LABEL}" off`);
      }
      // A head Orchid cancelled that lands after all (a finding withdrawn, no new push). Where no
      // label came off, its cancelled runs start again now. Where one did, the project's CI may
      // start a run on that (GitHub's unlabeled event, GitLab's merge request pipeline) or may not:
      // the ids stay on the record and a later pass starts them again unless another run of the
      // head is going or has reported (settleCancelled). Either way each id is tried once.
      const cancelled = last?.pr === pr.number && last.stage === "working" && last.sha === pr.headSha ? (last.cancelled ?? []) : [];
      if (cancelled.length) {
        rec.cancelled = cancelled;
        if (!unlabelled) {
          did.push(...(await rerunOnce(ci, cancelled, pr.headSha!)));
          rec.settled = true;
        }
      }
    }
  } catch (err) {
    // The forge refused: nothing is recorded, so the next pass tries again. Logged once per PR
    // head and error, not every pass.
    const error = (err as Error).message.split(LINE_BREAK)[0]!;
    const sig = JSON.stringify([pr.number, pr.headSha ?? null, error]);
    if (ledger.getSetting(failKey) !== sig) {
      ledger.setSetting(failKey, sig);
      ledger.logEvent("stream.verify_stage_failed", { stream: stream.id, pr: pr.number, sha: pr.headSha ?? null, error }, "supervisor");
    }
    return undefined;
  }
  ledger.setSetting(failKey, undefined);
  ledger.setSetting(stageKey(stream.id), JSON.stringify(rec));
  const line = `PR #${pr.number} for ${stream.id} is ${want.stage === "candidate" ? "a landing candidate" : "not ready to land"}: ${want.why}${did.length ? `; ${did.join("; ")}` : ""}.`;
  ledger.logEvent("stream.verify_stage", { stream: stream.id, pr: pr.number, stage: want.stage, why: want.why, sha: pr.headSha ?? null, did }, "supervisor");
  return line;
}

/** Start cancelled runs again, each tried once, and say what happened. */
async function rerunOnce(ci: CiSource, ids: number[], sha: string): Promise<string[]> {
  if (!ci.rerunRuns) return [`could not start again ${ids.join(", ")}: this forge has no call for it, so rerun them on the forge`];
  const started = await ci.rerunRuns(ids);
  const refused = ids.filter((id) => !started.includes(id));
  return [...(started.length ? [`started again ${started.join(", ")} on ${sha.slice(0, 7)}`] : []), ...(refused.length ? [`could not start again ${refused.join(", ")}: rerun them on the forge`] : [])];
}

/**
 * A candidate whose head Orchid cancelled earlier, after its label came off: once no run of that
 * head is going, and some check has only cancelled runs (or none reported at all), nothing else
 * will run it, so the cancelled runs start again, once. A new head, or checks that reported from
 * another run, settle it without a rerun.
 */
async function settleCancelled(env: StageEnv, stream: Stream, rec: StageRecord): Promise<string | undefined> {
  const { ledger, pulls, ci } = env;
  const pr = await pulls.get(rec.pr);
  const done = (did: string[]) => {
    ledger.setSetting(stageKey(stream.id), JSON.stringify({ ...rec, settled: true }));
    if (!did.length) return undefined;
    ledger.logEvent("stream.verify_stage", { stream: stream.id, pr: rec.pr, stage: rec.stage, why: "its cancelled runs were not started again by anything else", sha: rec.sha ?? null, did }, "supervisor");
    return `PR #${rec.pr} for ${stream.id}: ${did.join("; ")}.`;
  };
  if (!pr || pr.state !== "open" || pr.headSha !== rec.sha) return done([]);
  const runs = await ci.checkRuns(rec.sha!);
  if (runs.some((r) => r.status !== "completed")) return undefined;
  const byName = new Map<string, string[]>();
  for (const r of runs) byName.set(r.name, [...(byName.get(r.name) ?? []), r.conclusion ?? ""]);
  const stale = !runs.length || [...byName.values()].some((c) => c.every((x) => x === "cancelled"));
  return done(stale ? await rerunOnce(ci, rec.cancelled!, rec.sha!) : []);
}

/**
 * Why the head's CI is not green, when Orchid itself cancelled its runs (the head went back for
 * fixes) and they have not run again: said plainly, so a cancelled check never reads as a failure.
 */
export function cancelledByOrchid(ledger: Ledger, stream: string, sha: string): string | undefined {
  const rec = readStage(ledger, stream);
  if (!rec?.cancelled?.length || rec.sha !== sha || rec.settled) return undefined;
  return `Orchid cancelled CI on ${sha.slice(0, 7)} when it went back for fixes, so its checks did not finish. Rerun them on the forge, or push a new commit`;
}

/**
 * A required check no runner took on the head of one of Orchid's own PRs (#260): the job was
 * cancelled before any step started (the forge's step data, CheckRun.started), which is runner
 * capacity, not a verification result. On a landing candidate, and only when nothing else holds
 * CI (ciWait), Orchid reruns exactly that job (CiSource.rerunJobs), once per head and check,
 * recorded on #445's stage record. If no runner takes
 * it after that, or the forge can't rerun it, it is an infrastructure blocker, said with the check
 * and the commit, never "CI failed". A head sent back for fixes is not rerun; runs Orchid
 * cancelled itself are said by cancelledByOrchid, which the land pass asks first. Returns what to
 * say, or undefined.
 */
export async function noRunnerWait(env: StageEnv, stream: Stream, pr: { number: number; headSha: string }, runs: CheckRun[]): Promise<{ text: string; blocker?: string } | undefined> {
  const { ledger, ci } = env;
  const sha = pr.headSha;
  if (!runs.length || verifyStage(ledger, stream).stage !== "candidate") return undefined;
  const short = sha.slice(0, 7);
  const names = [...new Set(runs.map((r) => r.name))];
  const before = readNoRunner(ledger, stream.id, pr.number);
  const done = before?.sha === sha ? before.rerun : [];
  const fresh = names.filter((n) => !done.includes(n));
  const parts: string[] = [];
  const blocked: string[] = names.filter((n) => done.includes(n)).map((n) => `${n} on ${short}, even after Orchid reran it once`);
  if (fresh.length) {
    const ids = [...new Set(runs.filter((r) => fresh.includes(r.name) && r.id !== undefined).map((r) => r.id!))];
    const started = ids.length && ci.rerunJobs ? await ci.rerunJobs(ids) : [];
    // Recorded whatever the forge said: each check is rerun once per head.
    const raw = readStage(ledger, stream.id);
    ledger.setSetting(stageKey(stream.id), JSON.stringify({ ...(raw?.pr === pr.number ? raw : { pr: pr.number }), noRunner: { sha, rerun: [...done, ...fresh] } }));
    const rerun = fresh.filter((n) => runs.some((r) => r.name === n && r.id !== undefined && started.includes(r.id)));
    const refused = fresh.filter((n) => !rerun.includes(n));
    if (rerun.length) parts.push(`Orchid reran ${rerun.join(", ")} once for this commit`);
    blocked.push(...refused.map((n) => `${n} on ${short}, and Orchid could not rerun it`));
    ledger.logEvent("stream.verify_stage", { stream: stream.id, pr: pr.number, stage: "candidate", why: "no runner took a required check", sha, did: [...(rerun.length ? [`reran ${rerun.join(", ")} on ${short}`] : []), ...(refused.length ? [`could not rerun ${refused.join(", ")}`] : [])] }, "supervisor");
  }
  const blocker = blocked.length ? `no runner was available for ${blocked.join("; ")}` : undefined;
  if (blocker) parts.push(`infrastructure blocker: ${blocker}. Rerun it on the forge when runners are free; it is not a failed check`);
  return { text: parts.join(". "), ...(blocker ? { blocker } : {}) };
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
      // Reading the PR failed: the next pass tries again. Logged once per error, not every pass.
      const error = (err as Error).message.split(LINE_BREAK)[0]!;
      const key = `land.stage_failed:${s.id}`;
      const sig = JSON.stringify([savedPr(env.ledger, s.id)?.number ?? null, null, error]);
      if (env.ledger.getSetting(key) !== sig) {
        env.ledger.setSetting(key, sig);
        env.ledger.logEvent("stream.verify_stage_failed", { stream: s.id, error }, "supervisor");
      }
    }
  }
  return out;
}
