import { spawnGit } from "../git/daemon-git.js";
import { commitAt, isAncestor as gateIsAncestor, mergeBase } from "../git/gate-read.js";
import { UNRESOLVED_BASE } from "../git/base-branch.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { clearLanding } from "./work-state.js";

/**
 * Whether a task's work is in a branch, and whether it is on the default branch yet. The issue
 * sync closes an issue only for work that landed, and a stream's PR says "Closes #n" only for
 * tasks whose work it carries (first self-run: #17, #19 and #45 closed as completed while their
 * branches were not on main; #62 was named in a PR that held none of its work).
 */

/** Git facts the checks need. Each answer is undefined when this checkout cannot tell. */
export interface WorkProbe {
  /** Whether commit `sha` is in `branch`'s history. */
  onBranch(sha: string, branch: string): boolean | undefined;
  /** Whether commit `sha` is on the default branch the forge holds. */
  onBase(sha: string): boolean | undefined;
  /** Where `branch` left the default branch now (their merge base). */
  forkPoint?(branch: string): string | undefined;
  /** Whether `sha` is strictly ahead of `start`: made after it, on top of it. */
  ahead?(sha: string, start: string): boolean | undefined;
}

/** 0 yes, 1 no; undefined when git can't say (a commit or ref this checkout doesn't have, or git failing), which the probe's callers read as unknown. */
function isAncestor(root: string, sha: string, ref: string): boolean | undefined {
  const r = gateIsAncestor(root, sha, ref);
  return r.ok ? r.out : undefined;
}

/** Whether `ref` names a commit: undefined when git can't say. */
function refExists(root: string, ref: string): boolean | undefined {
  const r = commitAt(root, ref);
  return r.ok ? r.out !== undefined : undefined;
}

/**
 * The probe for a checkout. It fetches `remote`'s `base` once, on first use, so a pass that asks
 * about many tasks fetches only once; without the remote it reads the local `base`.
 */
export function gitWorkProbe(root: string, remote: string, base: string): WorkProbe {
  let baseRef: string | null | undefined;
  let fetched = false;
  const resolveBase = () => {
    if (baseRef !== undefined) return baseRef;
    // Offline or no such remote: the last fetched copy, else the local branch, stands in. The
    // fetch's exit isn't read; the refs are, after it.
    if (!fetched) spawnGit(["-C", root, "fetch", "-q", remote, base], { cwd: root, stdio: "ignore", timeout: 60_000 });
    fetched = true;
    const remoteRef = `refs/remotes/${remote}/${base}`;
    const [atRemote, atLocal] = [refExists(root, remoteRef), refExists(root, `refs/heads/${base}`)];
    // A base ref git can't read leaves the base unknown for this pass (null is "no base"): not kept, so the next pass asks again.
    if (atRemote === undefined || (!atRemote && atLocal === undefined)) return undefined;
    baseRef = atRemote ? remoteRef : atLocal ? `refs/heads/${base}` : null;
    return baseRef;
  };
  return {
    onBranch: (sha, branch) => (refExists(root, `refs/heads/${branch}`) === true ? isAncestor(root, sha, `refs/heads/${branch}`) : undefined),
    onBase: (sha) => {
      const ref = resolveBase();
      return ref ? isAncestor(root, sha, ref) : undefined;
    },
    forkPoint: (branch) => {
      const ref = resolveBase();
      if (!ref || refExists(root, `refs/heads/${branch}`) !== true) return undefined;
      const r = mergeBase(root, [ref], `refs/heads/${branch}`);
      return r.ok ? r.out : undefined;
    },
    ahead: (sha, start) => {
      if (sha === start) return false;
      return isAncestor(root, start, sha);
    },
  };
}

/** The commits the task's runs were made on, newest first. */
export function taskCommits(ledger: Ledger, taskId: string): string[] {
  const shas = ledger
    .listRuns({ task_id: taskId, limit: 500 })
    .map((r) => r.commit_sha)
    .filter((s): s is string => !!s);
  return [...new Set(shas.reverse())];
}

/** The remote that holds the default branch, and the default branch streams land on. */
export const remoteOf = (config: { release?: { remote?: string } }) => config.release?.remote ?? "origin";
/** The default branch streams land on: merge.base, else the base loadConfig resolved (src/git/base-branch.ts), else release.branch. */
export const baseOf = (config: { merge?: { base?: string }; base?: string; release?: { branch?: string } }) => config.merge?.base ?? config.base ?? config.release?.branch ?? UNRESOLVED_BASE;

/** The default branch's head in this checkout: the last fetched remote copy, else the local branch. */
export function baseHead(root: string, config: Parameters<typeof baseOf>[0] & Parameters<typeof remoteOf>[0]): string | undefined {
  const base = baseOf(config);
  for (const ref of [`refs/remotes/${remoteOf(config)}/${base}`, `refs/heads/${base}`]) {
    const r = commitAt(root, ref);
    // A ref git can't read is not skipped for the next: unknown, as no base is.
    if (!r.ok) return undefined;
    if (r.out) return r.out;
  }
  return undefined;
}

/**
 * The ref finished work stands on: the remote's copy of the base where the forge decides what is on
 * it (`prs`: streams land through PRs), else local main once it holds everything the remote's copy
 * does. Without PRs Orchid lands on local main, so the remote's copy may be behind, or not exist.
 */
export function landedRef(root: string, config: Parameters<typeof baseOf>[0] & Parameters<typeof remoteOf>[0], prs: boolean): string {
  const remote = `refs/remotes/${remoteOf(config)}/${baseOf(config)}`;
  const local = `refs/heads/${baseOf(config)}`;
  const there = commitAt(root, remote);
  if (there.ok && !there.out) return local;
  if (prs || !there.ok) return remote;
  const on = gateIsAncestor(root, there.out!, local);
  return on.ok && on.out ? local : remote;
}

const runBaseKey = (runId: number) => `run.onbase:${runId}`;

/**
 * Note, when a run is recorded, whether its commit was on the default branch already (the last
 * fetched remote copy, else the local branch; no fetch, so a run never waits on the network). A
 * commit that was on main before the task ran is not the task's work: a stream with no commits
 * of its own that is fast-forwarded to a new main, then gets a red run, must not count as landed.
 */
export function noteRunBase(ledger: Ledger, runId: number, sha: string | null | undefined, root: string, config: Parameters<typeof baseOf>[0] & Parameters<typeof remoteOf>[0]): void {
  if (!sha) return;
  const base = baseOf(config);
  const remoteRef = `refs/remotes/${remoteOf(config)}/${base}`;
  const ref = refExists(root, remoteRef) ? remoteRef : refExists(root, `refs/heads/${base}`) ? `refs/heads/${base}` : undefined;
  const on = ref ? isAncestor(root, sha, ref) : undefined;
  if (on !== undefined) ledger.setSetting(runBaseKey(runId), on ? "1" : "0");
}

/** Commits of the task's runs that were on the default branch already when the run was recorded. */
function preexisting(ledger: Ledger, taskId: string): Set<string> {
  const before = new Set<string>();
  const after = new Set<string>();
  for (const r of ledger.listRuns({ task_id: taskId, limit: 500 })) {
    if (!r.commit_sha) continue;
    const flag = ledger.getSetting(runBaseKey(r.id));
    (flag === "1" ? before : after).add(r.commit_sha);
  }
  // One run that saw the commit off main is enough to call it the task's own.
  return new Set([...before].filter((s) => !after.has(s)));
}

const startKey = (stream: string) => `stream.start:${stream}`;

/**
 * Where the stream's branch began: its merge base with the default branch the first time Orchid
 * looked (recorded then, so main merged into the branch later does not move it). Undefined when
 * this checkout cannot tell.
 */
export function streamStart(ledger: Ledger, stream: string, probe?: WorkProbe): string | undefined {
  const saved = ledger.getSetting(startKey(stream));
  if (saved) return saved;
  const branch = ledger.getStream(stream)?.branch;
  const start = branch ? probe?.forkPoint?.(branch) : undefined;
  if (start) ledger.setSetting(startKey(stream), start);
  return start;
}

/**
 * The commits the task made: its runs' commits strictly ahead of where its stream began, less
 * those main already had when the run was recorded (`noteRunBase`). A run records HEAD, so a run
 * before the task's first commit (a TDD red run) names the branch point, which is on main already
 * and says nothing about the task's work.
 */
export function ownCommits(ledger: Ledger, task: Task, probe?: WorkProbe): string[] {
  const old = preexisting(ledger, task.id);
  const all = taskCommits(ledger, task.id).filter((sha) => !old.has(sha));
  const start = task.stream_id && probe?.ahead ? streamStart(ledger, task.stream_id, probe) : undefined;
  return start ? all.filter((sha) => probe!.ahead!(sha, start) !== false) : all;
}

/**
 * The stream's tasks whose work is in its branch: done or being verified, and, when the task's
 * runs name commits this checkout knows, with one of them on the branch. A planned or ready task
 * that was only routed to the stream is not in it, so its issue must not be closed by the PR.
 */
export function tasksInBranch(ledger: Ledger, stream: string, probe?: WorkProbe): Task[] {
  const branch = ledger.getStream(stream)?.branch;
  return ledger
    .listTasks()
    .filter((t) => t.stream_id === stream && (t.status === "done" || t.status === "verifying"))
    .filter((t) => {
      if (!probe || !branch) return true;
      const answers = ownCommits(ledger, t, probe).map((sha) => probe.onBranch(sha, branch));
      // No commit recorded, or none this checkout knows: the status is all there is to go on.
      return !answers.some((a) => a !== undefined) || answers.includes(true);
    });
}

export type Landing = { landed: true; commit?: string } | { landed: false; branch?: string; pr?: number };

/**
 * Whether a done task's work is on the default branch: its stream merged, its stream's PR
 * merged, or one of its own commits (`ownCommits`) is on the remote default branch. Without a probe the ledger and
 * the forge decide alone; with one, commits the checkout knows must agree.
 */
export function taskLanding(ledger: Ledger, task: Task, o: { probe?: WorkProbe; pr?: { number: number; merged: boolean; mergeCommitSha?: string } } = {}): Landing {
  const stream = task.stream_id ? ledger.getStream(task.stream_id) : undefined;
  if (stream?.status === "merged") return { landed: true, ...(o.pr?.merged && o.pr.mergeCommitSha ? { commit: o.pr.mergeCommitSha } : {}) };
  const own = ownCommits(ledger, task, o.probe);
  const onBase = o.probe ? own.map((sha) => o.probe!.onBase(sha)) : [];
  if (onBase.includes(true)) return { landed: true, commit: own[onBase.indexOf(true)] };
  // Runs were recorded, but each on a commit main already had: the task made no commit of its own.
  const noneOwn = own.length === 0 && taskCommits(ledger, task.id).length > 0;
  const knownOff = noneOwn || (onBase.length > 0 && onBase.every((a) => a === false));
  // A squash merge puts new commits on main, so the task's own commits never reach it: the
  // stream's merged PR is the proof, with the commit the forge made.
  if (o.pr?.merged && stream?.branch && !noneOwn) return { landed: true, ...(o.pr.mergeCommitSha ? { commit: o.pr.mergeCommitSha } : {}) };
  if (!stream?.branch) return knownOff ? { landed: false } : { landed: true };
  return { landed: false, branch: stream.branch, pr: o.pr?.number };
}

export const revertKey = (revertStream: string) => `revert.of:${revertStream}`;

/**
 * Once a revert stream has landed, the work it undid is not done any more: the reverted
 * stream's done tasks go back to planned, out of that (merged) stream so they start a new one,
 * each with a note naming the revert PR. The issue sync reopens their issues, citing it.
 */
export function afterRevertLanded(ledger: Ledger, revertStream: string): string[] {
  let r: { of: string; pr: number; url: string } | undefined;
  try {
    r = JSON.parse(ledger.getSetting(revertKey(revertStream)) ?? "null") ?? undefined;
  } catch {
    r = undefined;
  }
  if (!r) return [];
  const reopened: string[] = [];
  for (const t of ledger.streamTasks(r!.of).filter((x) => x.status === "done")) {
    ledger.setSetting(`task.reverted:${t.id}`, JSON.stringify({ pr: r.pr, url: r.url, stream: r.of }));
    ledger.updateTask(t.id, { status: "planned", stream_id: null });
    clearLanding(ledger, t.id);
    ledger.logEvent("task.reopened_by_revert", { task: t.id, stream: r.of, pr: r.pr, url: r.url, note: `Reverted in PR #${r.pr} (${r.url}); planned again.` });
    reopened.push(t.id);
  }
  return reopened;
}

/** Why a task was reopened by a revert, if it was: the revert PR. */
export function revertedBy(ledger: Ledger, taskId: string): { pr: number; url: string } | undefined {
  try {
    return JSON.parse(ledger.getSetting(`task.reverted:${taskId}`) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}
