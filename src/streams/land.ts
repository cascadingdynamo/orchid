import type { CiSource } from "../github/ci.js";
import { actorRuns, trace } from "../actors/index.js";
import { cleanupMerged, ledgerRecorder, type TidyReport } from "../git/branches.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { consumeAnswer, isYes } from "../ledger/answers.js";
import { spikeHold } from "../maintenance/ratchet.js";
import type { OrchidConfig } from "../config.js";
import { afterMerged, baseOf, currentPr, mergeStreamPr, missingLinks, openStreamPr, prLinks, prRequired, remoteOf, streamTasks, syncBase, type MergeEnv, type MergeOutcome } from "./merge.js";
import { awaitingMerge } from "./next.js";

/**
 * Orchid lands its own work (first self-run: the owner had to merge every PR by hand). A
 * finished stream's PR is merged through the forge once its required checks are green and its
 * review is clean, by the daemon's pass or by `orchid stream merge`, with no question per PR.
 * Only high-risk work (a task with risk high) waits for the owner's yes, asked once per head
 * commit. Agents still never run gh: this runs inside Orchid.
 */

export type LandEnv = Omit<MergeEnv, "config"> & { ci: CiSource; config: OrchidConfig };

export interface LandOutcome extends MergeOutcome {
  /** The question asking the owner about high-risk work, when one is open. */
  asked?: number;
  /** What happened after the merge: main fetched, branch and worktree cleaned up. */
  after: string[];
}

/** Tasks whose risk tier means the owner approves the landing. */
export function highRiskTasks(ledger: Ledger, stream: string): Task[] {
  return streamTasks(ledger, stream).filter((t) => t.risk === "high");
}

const approvalKey = (stream: string) => `land.approval:${stream}`;

/**
 * The owner's say on landing the stream's high-risk work at commit `sha`: a question is asked
 * once per head commit (a new push needs a new yes). Undefined when approved, else the reason
 * the merge waits, with the question it waits on.
 */
export function ownerHold(ledger: Ledger, stream: string, pr: { number: number; url: string; headSha: string; base: string }, risky: Task[]): { hold?: string; question?: number } {
  let saved: { question: number; sha: string } | undefined;
  try {
    saved = JSON.parse(ledger.getSetting(approvalKey(stream)) ?? "null") ?? undefined;
  } catch {
    saved = undefined;
  }
  if (!saved || saved.sha !== pr.headSha) {
    const q = ledger.askQuestion({
      agent_id: `land:${stream}`,
      kind: "confirm",
      subject: `landing:${stream}`,
      unblocks: `merging stream ${stream}`,
      text: `PR #${pr.number} for stream ${stream} is ready to merge into ${pr.base}: checks are green and the review is clean. It has high-risk work (${risky.map((t) => `${t.id}: ${t.title}`).join("; ")}), so it waits for your yes. Approve to merge it now.`,
      recommend: "approve",
      why: "Checks are green and the review is clean.",
    });
    ledger.setSetting(approvalKey(stream), JSON.stringify({ question: q.id, sha: pr.headSha }));
    ledger.logEvent("stream.land_asked", { stream, pr: pr.number, question: q.id }, "supervisor");
    return { hold: `It has high-risk work, so it waits for the owner's yes (question #${q.id}).`, question: q.id };
  }
  const q = consumeAnswer(ledger, saved.question);
  if (isYes(q)) return {};
  if (!q || q.status === "open") return { hold: `It has high-risk work and waits for the owner's yes (question #${saved.question}).`, question: saved.question };
  return { hold: `The owner said no to merging it (question #${saved.question}). A new push asks again.` };
}

/** Mark the stream merged and do what follows: free waiters, fetch main, clean up its branch. */
export function finishMerge(env: LandEnv, stream: string): string[] {
  const { ledger, root, config } = env;
  const s = ledger.getStream(stream)!;
  ledger.updateStream(stream, { status: "merged" });
  afterMerged(ledger, stream, root);
  const after = [syncBase(root, config)];
  if (config.branches.cleanup && actorRuns(ledger, config, "branchCleanup") && s.branch) {
    const r: TidyReport = cleanupMerged({ root, remote: remoteOf(config), base: baseOf(config) }, s.branch, ledgerRecorder(ledger, "branchCleanup"));
    if (r.done.length) after.push(`Cleaned up: ${r.done.join("; ")}.${r.removed.length ? ` Undo with orchid branch restore ${s.branch}.` : ""}`);
    if (r.done.length) trace(ledger, "branchCleanup", r.done.join("; "));
    after.push(...r.left);
    if (r.done.length || r.left.length) ledger.logEvent("branches.cleaned", { stream, branch: s.branch, done: r.done, left: r.left }, "supervisor");
  }
  return after;
}

/**
 * Land one stream: the spike ratchets, then every merge check, then (for high-risk work) the
 * owner's yes, then the merge through the forge and what follows it. `owner` is true when the
 * owner runs it themselves, which is their yes.
 */
export async function landStream(env: LandEnv, stream: string, o: { owner?: boolean } = {}): Promise<LandOutcome> {
  const spike = spikeHold(env.ledger, env.config, stream);
  if (spike.block) return { merged: false, problems: [spike.block], warnings: spike.notes, after: [] };
  const risky = o.owner ? [] : highRiskTasks(env.ledger, stream);
  let asked: number | undefined;
  const r = await mergeStreamPr(env, stream, (pr) => {
    if (!risky.length) return undefined;
    const held = ownerHold(env.ledger, stream, pr, risky);
    asked = held.question;
    return held.hold;
  });
  const out: LandOutcome = { ...r, warnings: [...spike.notes, ...r.warnings], asked, after: [] };
  if (!r.merged) return out;
  out.after = finishMerge(env, stream);
  return out;
}

export interface LandReport {
  stream: string;
  /** merged, opened (a PR was opened for it), or waiting (with the reasons). */
  action: "merged" | "opened" | "waiting";
  pr?: number;
  lines: string[];
}

/**
 * The daemon's pass: every finished stream (all tasks done, waiting to merge) gets its PR opened
 * if it has none, its links written if they are missing, and is merged once it may be. Where
 * streams don't land through PRs this does nothing. Reports only what changed since last pass.
 */
export async function landReady(env: LandEnv): Promise<LandReport[]> {
  const { ledger, root, config, pulls } = env;
  if (!prRequired(root, config).on) return [];
  const out: LandReport[] = [];
  for (const s of ledger.listStreams()) {
    if (!s.branch || !awaitingMerge(ledger, s) || !streamTasks(ledger, s.id).length) continue;
    let report: LandReport;
    try {
      let pr = await currentPr(ledger, pulls, s.id);
      const missing = pr?.state === "open" ? missingLinks(pr.body, prLinks(ledger, root, env.orchidDir, s.id, config)) : [];
      // No PR yet, or one whose links are missing (a task finished after it was opened).
      if (!pr || missing.length) {
        const opened = await openStreamPr(env, s.id);
        pr = opened.pr;
        if (opened.created) {
          out.push({ stream: s.id, action: "opened", pr: pr.number, lines: [`Opened PR #${pr.number} for ${s.id}; it merges once its checks are green.`, ...opened.warnings] });
          continue;
        }
      }
      const r = await landStream(env, s.id);
      report = r.merged
        ? { stream: s.id, action: "merged", pr: r.pr?.number, lines: [`Merged PR #${r.pr?.number} for ${s.id} into ${baseOf(config)}.`, ...r.after] }
        : { stream: s.id, action: "waiting", pr: r.pr?.number, lines: r.problems };
    } catch (err) {
      report = { stream: s.id, action: "waiting", lines: [(err as Error).message.split("\n")[0]!] };
    }
    // A stream waiting on the same things is reported once, not every pass.
    const key = `land.last:${s.id}`;
    const sig = JSON.stringify(report.lines);
    if (report.action === "waiting" && ledger.getSetting(key) === sig) continue;
    ledger.setSetting(key, sig);
    if (report.action === "waiting") ledger.logEvent("stream.land_waiting", { stream: s.id, pr: report.pr ?? null, why: report.lines }, "supervisor");
    out.push(report);
  }
  return out;
}
