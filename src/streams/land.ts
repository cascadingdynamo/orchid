import { modeBadge, UNSANDBOXED_BADGE } from "../authority/sandbox.js";
import { createHash } from "node:crypto";
import { isProtectedPath, ownerFiles, protectedChange, protectedUnder } from "../authority/index.js";
import { blobAt, treeDiff, type Entry } from "../git/gate-read.js";
import type { CiSource } from "../github/ci.js";
import { actorRuns, trace } from "../actors/index.js";
import { cleanupMerged, ledgerRecorder, placesInUse, type TidyReport } from "../git/branches.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { consumeAnswer, isYes } from "../ledger/answers.js";
import { planDeparture, type ProjectChecks } from "../ledger/spec.js";
import type { OrchidConfig } from "../config.js";
import { afterMerged, baseOf, currentPr, mainFirst, mergeStreamPr, missingLinks, openStreamPr, prLinks, prRequired, remoteOf, streamTasks, syncBase, type MergeEnv, type MergeOutcome } from "./merge.js";
import { awaitingMerge } from "./next.js";
import { changedAgainstBase, preMergeHold, REFETCH, unknownChanges } from "./pre-merge.js";
import { isSpikeStream, spikeNeverLands } from "./spike.js";
import { checkConflicts } from "./conflicts.js";
import { isClosedDbError } from "../db/ticks.js";
import { clearWait, recordWait, type Wait, type WaitKind } from "./pressure.js";
import { LINE_BREAK } from "../text/lines.js";
import { cancelledByOrchid, clearStage, noRunnerWait, syncVerifyStages } from "./verify-stage.js";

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
export function ownerHold(ledger: Ledger, checks: ProjectChecks, stream: string, pr: { number: number; url: string; headSha: string; base: string }, risky: Task[]): { hold?: string; question?: number; kind?: WaitKind } {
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
    return { hold: `It has high-risk work, so it waits for the owner's yes (question #${q.id}).`, question: q.id, kind: "owner" };
  }
  const q = consumeAnswer(ledger, saved.question);
  if (isYes(q)) return {};
  if (!q || q.status === "open") return { hold: `It has high-risk work and waits for the owner's yes (question #${saved.question}).`, question: saved.question, kind: "owner" };
  // A no is the owner asking for changes: a new push asks again, but what to change is the owner's
  // call, so it is never finishing work Orchid starts by itself (#428 review).
  return { hold: `The owner said no to merging it (question #${saved.question}). A new push asks again.`, kind: "changes-held" };
}


/**
 * The protected files (src/authority/paths.ts) a branch changes against its base, with why each
 * is protected, and a digest of those changes. Empty when it changes none; `problem` says why
 * the changed files can't be known (#293) and `fix` what to do. `baseSha` is the forge's head of the
 * base, never a local ref: those are agent-writable. A symlink or submodule link at a folder a
 * protected path could lie under (`.claude`) holds too: what lands there is out of Orchid's sight.
 */
export function protectedFilesChanged(root: string, config: OrchidConfig, headSha: string, baseSha: string): { files: { path: string; why: string }[]; stat: string; digest: string; problem?: string; fix?: string } {
  const changed = changedAgainstBase(root, config, headSha, baseSha);
  const unknown = unknownChanges(config, headSha, changed);
  if (unknown) return { files: [], stat: "", digest: "", problem: unknown.why, fix: unknown.fix };
  const { from, names } = changed;
  if (!from) return { files: [], stat: "", digest: "" };
  // The roadmap where the config puts it, as Orchid reads it (#343).
  const owner = ownerFiles(config, root);
  // A change git can't show is never read as empty: that would digest nothing, and one yes would
  // then cover a different later change (#308). Only protected paths are read (#308): an
  // unprotected submodule bump or large file never holds the PR.
  const cantShow = (paths: string[]) => ({ files: [], stat: "", digest: "", problem: `git could not show what ${headSha.slice(0, 7)} changes in ${paths.join(", ")}`, fix: REFETCH });
  const files: { path: string; why: string }[] = [];
  for (const p of names) {
    const under = protectedUnder(p, owner);
    if (under) {
      // Only a link on the branch matters: one the branch takes away leaves the folder to the tree.
      const after = blobAt(root, headSha, p);
      if (!after.ok) return { files: [], stat: "", digest: "", problem: after.why, fix: after.fix };
      if (after.out.kind === "other") {
        files.push({ path: p, why: `${p} is ${after.out.what} on the branch, so ${under} could be anything.` });
        continue;
      }
    }
    if (!isProtectedPath(p, owner)) continue;
    const before = blobAt(root, from, p, "base");
    if (!before.ok) return { files: [], stat: "", digest: "", problem: before.why, fix: before.fix };
    const after = blobAt(root, headSha, p);
    if (!after.ok) return { files: [], stat: "", digest: "", problem: after.why, fix: after.fix };
    const why = notRegular(p, before.out, after.out) ?? protectedChange(p, textOf(before.out), textOf(after.out), owner);
    if (why) files.push({ path: p, why });
  }
  if (!files.length) return { files: [], stat: "", digest: "" };
  const paths = files.map((f) => f.path);
  // diff-tree, as changedFiles reads: `git diff` here skips submodule links (--ignore-submodules=all),
  // so a gitlink's new commit would digest as nothing and one yes would cover any later target.
  // --full-index --binary: a binary file's change binds its full blob ids and contents, not
  // "Binary files differ" between abbreviated ids.
  const diff = treeDiff(root, from, headSha, paths, "patch");
  if (!diff.ok) return { ...cantShow(paths), problem: diff.why, fix: diff.fix };
  const stat = treeDiff(root, from, headSha, paths, "stat");
  if (!stat.ok) return { ...cantShow(paths), problem: stat.why, fix: stat.fix };
  return { files, stat: stat.out.trim(), digest: createHash("sha256").update(diff.out).digest("hex").slice(0, 16) };
}

/**
 * Whether a branch seems to change protected files, against the local base refs: for a notice
 * only, never for a hold, since an agent can move those refs. When it can't tell, it says yes.
 */
export function seemsToChangeProtected(root: string, config: OrchidConfig, headSha: string): boolean {
  const changed = changedAgainstBase(root, config, headSha);
  if (unknownChanges(config, headSha, changed) || !changed.base) return true;
  const found = protectedFilesChanged(root, config, headSha, changed.base);
  return found.problem !== undefined || found.files.length > 0;
}

const textOf = (e: Entry) => (e.kind === "file" ? e.text : undefined);

/**
 * Why a protected path that is not a regular file on either side holds: a submodule link, a folder
 * or a symlink there is read by no rule, so it is never let through as unchanged (#308).
 */
function notRegular(p: string, before: Entry, after: Entry): string | undefined {
  if (after.kind === "other") return before.kind === "file" ? `${p} is no longer a regular file: on the branch it is ${after.what}.` : `${p} is not a regular file: on the branch it is ${after.what}.`;
  if (before.kind === "other") return `${p} is not a regular file on the base: there it is ${before.what}.`;
  return undefined;
}

const protectedKey = (stream: string) => `land.protected:${stream}`;

/**
 * A PR that changes protected files (Claude Code's settings, the owner keys of the config, the
 * purpose, git's config, the ledger) waits for the owner: one question per PR, asked again only
 * when those changes differ, with Decline recommended. Undefined when it changes none or the owner
 * said yes, else why the merge waits. When its changed files can't be known it waits, with no
 * question, and says why (#293).
 */
export function protectedHold(ledger: Ledger, root: string, config: OrchidConfig, stream: string, pr: { number?: number; headSha: string; baseSha: string }): { hold?: string; question?: number; kind?: WaitKind } {
  const found = protectedFilesChanged(root, config, pr.headSha, pr.baseSha);
  if (found.problem) return { hold: `Orchid can't tell whether it changes protected files, because ${found.problem}, so it waits. ${found.fix ?? REFETCH}`, kind: "setup" };
  if (!found.files.length) return {};
  // Without a PR (a local landing) it is the stream's own.
  const prNumber = pr.number ?? 0;
  let saved: { question: number; pr: number; digest: string } | undefined;
  try {
    saved = JSON.parse(ledger.getSetting(protectedKey(stream)) ?? "null") ?? undefined;
  } catch {
    saved = undefined;
  }
  const list = found.files.map((f) => f.path).join(", ");
  if (!saved || saved.pr !== prNumber || saved.digest !== found.digest) {
    const q = ledger.askQuestion({
      agent_id: `land:${stream}`,
      kind: "confirm",
      subject: `protected:${stream}:${prNumber}`,
      unblocks: `merging stream ${stream}`,
      text: `${pr.number ? `PR #${pr.number} for stream` : "Stream"} ${stream} changes protected files: ${found.files.map((f) => `${f.path} (${f.why})`).join("; ")}.\n${found.stat.slice(0, 1500)}\nLand it with these changes?`,
      recommend: "reject",
      why: "These files hold Claude Code's permissions, Orchid's gates or your purpose: an agent changing them can give itself more power. Approve only if you asked for this change.",
    });
    ledger.setSetting(protectedKey(stream), JSON.stringify({ question: q.id, pr: prNumber, digest: found.digest }));
    ledger.logEvent("stream.protected_held", { stream, pr: pr.number ?? null, files: found.files.map((f) => f.path), question: q.id }, "supervisor");
    return { hold: `It changes protected files (${list}), so it waits for the owner's yes (question #${q.id}).`, question: q.id, kind: "owner" };
  }
  const q = consumeAnswer(ledger, saved.question);
  if (isYes(q)) return {};
  if (!q || q.status === "open") return { hold: `It changes protected files (${list}) and waits for the owner's yes (question #${saved.question}).`, question: saved.question, kind: "owner" };
  return { hold: `The owner said no to landing its changes to protected files (${list}) (question #${saved.question}). Take them out of the branch.`, kind: "changes-held" };
}

/** Mark the stream merged and do what follows: free waiters, fetch main, clean up its branch. */
export async function finishMerge(env: LandEnv, stream: string): Promise<string[]> {
  markMerged(env, stream);
  return [await syncBase(env.root, env.config, env.pulls, env.ledger), ...cleanUpMerged(env, stream)];
}

type MergedEnv = Pick<LandEnv, "ledger" | "root" | "config">;

/** Mark the stream merged and free what waited on it. */
export function markMerged({ ledger, root }: MergedEnv, stream: string): void {
  if (ledger.getStream(stream)!.status !== "merged") ledger.updateStream(stream, { status: "merged" });
  afterMerged(ledger, stream, root);
  clearStage(ledger, stream);
}

/** Clean up a merged stream's branch and worktree, where `branches.cleanup` is on: what was done and left. */
export function cleanUpMerged({ ledger, root, config }: MergedEnv, stream: string): string[] {
  const s = ledger.getStream(stream)!;
  const after: string[] = [];
  if (config.branches.cleanup && actorRuns(ledger, config, "branchCleanup") && s.branch) {
    const r: TidyReport = cleanupMerged({ root, remote: remoteOf(config), base: baseOf(config), inUse: placesInUse(ledger) }, s.branch, ledgerRecorder(ledger, "branchCleanup"));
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
  if (spike) return { merged: false, problems: [spike], waits: [{ kind: "setup", text: spike }], warnings: [], after: [] };
  const risky = o.owner ? [] : highRiskTasks(env.ledger, stream);
  let asked: number | undefined;
  const r = await mergeStreamPr(env, stream, (pr) => {
    // CI ran on the PR against an older main: main goes into the branch and CI runs again first (#622).
    const behind = mainFirst(env.ledger, env.root, stream, pr.headSha, pr.baseSha);
    if (behind) return { kind: "tasks", text: behind.text };
    const review = preMergeHold(env.ledger, env.root, env.config, stream, pr);
    if (review) return review;
    if (!o.owner) {
      const guarded = protectedHold(env.ledger, env.root, env.config, stream, pr);
      if (guarded.hold) {
        asked = guarded.question;
        return { kind: guarded.kind ?? "setup", text: guarded.hold };
      }
    }
    if (!risky.length) return undefined;
    const held = ownerHold(env.ledger, env.config, stream, pr, risky);
    asked = held.question;
    return held.hold ? { kind: held.kind ?? "owner", text: held.hold } : undefined;
  });
  // CI that is not green because Orchid cancelled the head's runs says so, not "failed" (#339);
  // a required check no runner took is rerun once, then said as an infrastructure blocker (#260).
  const ci = r.ci?.wait;
  const head = r.pr?.state === "open" ? r.pr.headSha : undefined;
  if (ci && head) {
    // Runs Orchid cancelled while queued read as never started, so they count here as well as failed ones,
    // even while another check still runs (#461); the rerun below uses only the gated list.
    const cancelled = ci.kind === "ci-failed" || r.ci!.neverStarted.length ? cancelledByOrchid(env.ledger, stream, head) : undefined;
    const s = env.ledger.getStream(stream);
    const said: { text: string; blocker?: string } | undefined = cancelled ? { text: `${cancelled} (${ci.text})` } : s && r.ci!.noRunner.length ? await noRunnerWait(env, s, { number: r.pr!.number, headSha: head }, r.ci!.noRunner) : undefined;
    if (said?.text) {
      const text = cancelled ? `${said.text}.` : `${ci.text} ${said.text[0]!.toUpperCase()}${said.text.slice(1)}.`;
      r.problems = r.problems.map((p) => (p === ci.text ? text : p));
      ci.text = text;
    }
    if (said?.blocker) ci.blocker = said.blocker;
  }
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
  /** Why it waits, by kind (#319). */
  waits?: Wait[];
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
        const line = `${UNSANDBOXED_BADGE}: PR #${pr.number} merges only when you say so (orchid stream merge ${s.id}).`;
        report = { stream: s.id, action: "waiting", pr: pr.number, lines: [line], waits: [{ kind: "owner", text: line }] };
        recordWait(ledger, env, s.id, pr, report.waits!);
      } else {
        const r = await landStream(env, s.id);
        report = r.merged
          ? { stream: s.id, action: "merged", pr: r.pr?.number, lines: [`Merged PR #${r.pr?.number} for ${s.id} into ${baseOf(config)}.`, ...r.after] }
          : { stream: s.id, action: "waiting", pr: r.pr?.number, lines: r.problems, waits: r.waits };
        // What integration pressure reads (pressure.ts): why this PR waits, by kind, every pass.
        // A closed PR holds nothing: only an open one's wait counts.
        if (!r.merged && r.pr) (r.pr.state === "open" ? recordWait(ledger, env, s.id, r.pr, r.waits) : clearWait(ledger, s.id));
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
  // Which of Orchid's open PRs really conflict, once per pair of heads (conflicts.ts, #429). A
  // failure there is logged and never stops the rest of the pass; a closed ledger ends it.
  try {
    checkConflicts(ledger, root, config);
  } catch (err) {
    if (isClosedDbError(err)) throw err;
    ledger.logEvent("stream.conflicts_failed", { why: (err as Error).message.split(LINE_BREAK)[0] ?? String(err) }, "supervisor");
  }
  // Each of Orchid's PRs is marked ready to land or not, from the waits just recorded, and a head
  // sent back for fixes has its CI runs cancelled (verify-stage.ts, #339). Logged, not reported.
  await syncVerifyStages(env);
  return out;
}
