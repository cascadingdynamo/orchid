import { execFileSync, spawnSync } from "node:child_process";
import type { Ledger, Task } from "../ledger/ledger.js";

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
}

function isAncestor(root: string, sha: string, ref: string): boolean | undefined {
  const r = spawnSync("git", ["-C", root, "merge-base", "--is-ancestor", sha, ref], { stdio: "ignore" });
  // 0 yes, 1 no; anything else means a commit or ref this checkout doesn't have.
  return r.status === 0 ? true : r.status === 1 ? false : undefined;
}

function refExists(root: string, ref: string): boolean {
  return spawnSync("git", ["-C", root, "rev-parse", "--verify", "-q", ref], { stdio: "ignore" }).status === 0;
}

/**
 * The probe for a checkout. It fetches `remote`'s `base` once, on first use, so a pass that asks
 * about many tasks fetches only once; without the remote it reads the local `base`.
 */
export function gitWorkProbe(root: string, remote: string, base: string): WorkProbe {
  let baseRef: string | null | undefined;
  const resolveBase = () => {
    if (baseRef !== undefined) return baseRef;
    try {
      execFileSync("git", ["-C", root, "fetch", "-q", remote, base], { stdio: "ignore", timeout: 60_000 });
    } catch {
      // Offline or no such remote: the last fetched copy, else the local branch, stands in.
    }
    const remoteRef = `refs/remotes/${remote}/${base}`;
    baseRef = refExists(root, remoteRef) ? remoteRef : refExists(root, `refs/heads/${base}`) ? `refs/heads/${base}` : null;
    return baseRef;
  };
  return {
    onBranch: (sha, branch) => (refExists(root, `refs/heads/${branch}`) ? isAncestor(root, sha, `refs/heads/${branch}`) : undefined),
    onBase: (sha) => {
      const ref = resolveBase();
      return ref ? isAncestor(root, sha, ref) : undefined;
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
      const answers = taskCommits(ledger, t.id).map((sha) => probe.onBranch(sha, branch));
      // No commit recorded, or none this checkout knows: the status is all there is to go on.
      return !answers.some((a) => a !== undefined) || answers.includes(true);
    });
}

export type Landing = { landed: true } | { landed: false; branch?: string; pr?: number };

/**
 * Whether a done task's work is on the default branch: its stream merged, its stream's PR
 * merged, or one of its commits is on the remote default branch. Without a probe the ledger and
 * the forge decide alone; with one, commits the checkout knows must agree.
 */
export function taskLanding(ledger: Ledger, task: Task, o: { probe?: WorkProbe; pr?: { number: number; merged: boolean } } = {}): Landing {
  const stream = task.stream_id ? ledger.getStream(task.stream_id) : undefined;
  if (stream?.status === "merged") return { landed: true };
  const onBase = o.probe ? taskCommits(ledger, task.id).map((sha) => o.probe!.onBase(sha)) : [];
  if (onBase.includes(true)) return { landed: true };
  const knownOff = onBase.length > 0 && onBase.every((a) => a === false);
  if (!stream?.branch) return knownOff ? { landed: false } : { landed: true };
  if (o.pr?.merged && !knownOff) return { landed: true };
  return { landed: false, branch: stream.branch, pr: o.pr?.number };
}
