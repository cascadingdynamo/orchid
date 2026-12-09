import { execGit } from "../git/daemon-git.js";
import { modeBadge, UNSANDBOXED_BADGE } from "../authority/sandbox.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { protectedChange } from "../authority/index.js";
import type { CiSource } from "../github/ci.js";
import { actorRuns, trace } from "../actors/index.js";
import { cleanupMerged, ledgerRecorder, type TidyReport } from "../git/branches.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { consumeAnswer, isYes } from "../ledger/answers.js";
import { planDeparture, type ProjectChecks } from "../ledger/spec.js";
import type { OrchidConfig } from "../config.js";
import { afterMerged, baseOf, currentPr, mergeStreamPr, missingLinks, openStreamPr, prLinks, prRequired, remoteOf, streamTasks, syncBase, type MergeEnv, type MergeOutcome } from "./merge.js";
import { awaitingMerge } from "./next.js";
import { changedAgainstBase, preMergeHold } from "./pre-merge.js";
import { isSpikeStream, spikeNeverLands } from "./spike.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Orchid lands its own work (first self-run: the owner had to merge every PR by hand). A
 * finished stream's PR is merged through the forge once its required checks are green and its
 * review is clean, by the daemon's pass or by `orchid stream merge`, with no question per PR.
 * High-risk work (a task with risk high) lands on the owner's approval of its plan, given once
 * at planning (#286 D3); it waits for a new yes, asked once per head commit, only when the work
 * departs from that plan (spec.ts planDeparture). Agents still never run gh: this runs inside Orchid.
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
 * The owner's say on landing the stream's high-risk work at commit `sha`. Their approval of each
 * task's plan covers it while the work keeps to that plan (#286 D3). Otherwise a question is
 * asked once per head commit (a new push needs a new yes), naming what departed. Undefined when
 * approved, else the reason the merge waits, with the question it waits on.
 */
export function ownerHold(ledger: Ledger, checks: ProjectChecks, stream: string, pr: { number: number; url: string; headSha: string; base: string }, risky: Task[]): { hold?: string; question?: number } {
  const departed = risky.flatMap((t) => planDeparture(ledger, checks, t) ?? []);
  if (!departed.length) {
    if (ledger.getSetting(approvalKey(stream)) !== JSON.stringify({ covered: pr.headSha })) {
      ledger.setSetting(approvalKey(stream), JSON.stringify({ covered: pr.headSha }));
      ledger.logEvent("stream.land_covered", { stream, pr: pr.number, sha: pr.headSha, tasks: risky.map((t) => t.id) }, "supervisor");
    }
    return {};
  }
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
      text: `PR #${pr.number} for stream ${stream} is ready to merge into ${pr.base}: checks are green and the review is clean. It has high-risk work (${risky.map((t) => `${t.id}: ${t.title}`).join("; ")}) that your plan approval does not cover: ${departed.join("; ")}. Approve to merge it now.`,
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

function gitOut(root: string, args: string[]): string | undefined {
  try {
    return execGit(["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

/**
 * The protected files (src/authority/paths.ts) a branch changes against its base, with why each
 * is protected, and a digest of those changes. Empty when it changes none.
 */
export function protectedFilesChanged(root: string, config: OrchidConfig, headSha: string): { files: { path: string; why: string }[]; stat: string; digest: string } {
  const { from, names } = changedAgainstBase(root, config, headSha);
  const files = names.flatMap((p) => {
    const why = protectedChange(p, gitOut(root, ["show", `${from}:${p}`]), gitOut(root, ["show", `${headSha}:${p}`]));
    return why ? [{ path: p, why }] : [];
  });
  if (!files.length || !from) return { files: [], stat: "", digest: "" };
  const paths = files.map((f) => f.path);
  const diff = gitOut(root, ["diff", "--no-renames", from, headSha, "--", ...paths]) ?? "";
  const stat = (gitOut(root, ["diff", "--stat", "--no-renames", from, headSha, "--", ...paths]) ?? "").trim();
  return { files, stat, digest: createHash("sha256").update(diff).digest("hex").slice(0, 16) };
}

const protectedKey = (stream: string) => `land.protected:${stream}`;

/**
 * A PR that changes protected files (Claude Code's settings, the owner keys of the config, the
 * purpose, git's config, the ledger) waits for the owner: one question per PR, asked again only
 * when those changes differ, with Decline recommended. Undefined when it changes none or the owner
 * said yes, else why the merge waits.
 */
export function protectedHold(ledger: Ledger, root: string, config: OrchidConfig, stream: string, pr: { number: number; headSha: string }): { hold?: string; question?: number } {
  const found = protectedFilesChanged(root, config, pr.headSha);
  if (!found.files.length) return {};
  let saved: { question: number; pr: number; digest: string } | undefined;
  try {
    saved = JSON.parse(ledger.getSetting(protectedKey(stream)) ?? "null") ?? undefined;
  } catch {
    saved = undefined;
  }
  const list = found.files.map((f) => f.path).join(", ");
  if (!saved || saved.pr !== pr.number || saved.digest !== found.digest) {
    const q = ledger.askQuestion({
      agent_id: `land:${stream}`,
      kind: "confirm",
      subject: `protected:${stream}:${pr.number}`,
      unblocks: `merging stream ${stream}`,
      text: `PR #${pr.number} for stream ${stream} changes protected files: ${found.files.map((f) => `${f.path} (${f.why})`).join("; ")}.\n${found.stat.slice(0, 1500)}\nLand it with these changes?`,
      recommend: "reject",
      why: "These files hold Claude Code's permissions, Orchid's gates or your purpose: an agent changing them can give itself more power. Approve only if you asked for this change.",
    });
    ledger.setSetting(protectedKey(stream), JSON.stringify({ question: q.id, pr: pr.number, digest: found.digest }));
    ledger.logEvent("stream.protected_held", { stream, pr: pr.number, files: found.files.map((f) => f.path), question: q.id }, "supervisor");
    return { hold: `It changes protected files (${list}), so it waits for the owner's yes (question #${q.id}).`, question: q.id };
  }
  const q = consumeAnswer(ledger, saved.question);
  if (isYes(q)) return {};
  if (!q || q.status === "open") return { hold: `It changes protected files (${list}) and waits for the owner's yes (question #${saved.question}).`, question: saved.question };
  return { hold: `The owner said no to landing its changes to protected files (${list}) (question #${saved.question}). Take them out of the branch.` };
}

/** Mark the stream merged and do what follows: free waiters, fetch main, clean up its branch. */
export async function finishMerge(env: LandEnv, stream: string): Promise<string[]> {
  const { ledger, root, config } = env;
  const s = ledger.getStream(stream)!;
  ledger.updateStream(stream, { status: "merged" });
  afterMerged(ledger, stream, root);
  const after = [await syncBase(root, config, env.pulls, ledger)];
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
 * Land one stream: never a spike stream (spike.ts); then every merge check, then the pre-merge blind review of
 * a PR touching a critical area (pre-merge.ts, for everyone, the owner too), then (for high-risk
 * work or protected files) the owner's yes, then the merge through the forge and what follows it.
 * `owner` is true when the owner runs it themselves, which is their yes.
 */
export async function landStream(env: LandEnv, stream: string, o: { owner?: boolean } = {}): Promise<LandOutcome> {
  const spike = spikeNeverLands(env.ledger, stream);
  if (spike) return { merged: false, problems: [spike], warnings: [], after: [] };
  const risky = o.owner ? [] : highRiskTasks(env.ledger, stream);
  let asked: number | undefined;
  const r = await mergeStreamPr(env, stream, (pr) => {
    const review = preMergeHold(env.ledger, env.root, env.config, stream, pr);
    if (review) return review;
    if (!o.owner) {
      const guarded = protectedHold(env.ledger, env.root, env.config, stream, pr);
      if (guarded.hold) {
        asked = guarded.question;
        return guarded.hold;
      }
    }
    if (!risky.length) return undefined;
    const held = ownerHold(env.ledger, env.config, stream, pr, risky);
    asked = held.question;
    return held.hold;
  });
  const out: LandOutcome = { ...r, warnings: r.warnings, asked, after: [] };
  if (!r.merged) return out;
  out.after = await finishMerge(env, stream);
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
 * streams don't land through PRs this does nothing, and a spike stream (spike.ts) is never
 * touched. Reports only what changed since last pass.
 */
export async function landReady(env: LandEnv): Promise<LandReport[]> {
  const { ledger, root, config, pulls } = env;
  if (!prRequired(root, config).on) return [];
  const out: LandReport[] = [];
  for (const s of ledger.listStreams()) {
    if (!s.branch || !awaitingMerge(ledger, s) || !streamTasks(ledger, s.id).length || isSpikeStream(ledger, s)) continue;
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
      if (modeBadge(ledger)) {
        // Restricted mode (no OS sandbox): nothing merges without the owner's yes (docs/guide/sandbox.md).
        report = { stream: s.id, action: "waiting", pr: pr.number, lines: [`${UNSANDBOXED_BADGE}: PR #${pr.number} merges only when you say so (orchid stream merge ${s.id}).`] };
      } else {
        const r = await landStream(env, s.id);
        report = r.merged
          ? { stream: s.id, action: "merged", pr: r.pr?.number, lines: [`Merged PR #${r.pr?.number} for ${s.id} into ${baseOf(config)}.`, ...r.after] }
          : { stream: s.id, action: "waiting", pr: r.pr?.number, lines: r.problems };
      }
    } catch (err) {
      report = { stream: s.id, action: "waiting", lines: [(err as Error).message.split(LINE_BREAK)[0]!] };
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
