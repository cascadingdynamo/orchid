import { spawnGit } from "../git/daemon-git.js";
import { IDENTITY_FIX, NO_IDENTITY_SAID } from "../git/unborn.js";
import { pinScratchWorktree, scratchDir, unpinScratchWorktree } from "../git/scratch.js";
import { rmSync } from "node:fs";
import path from "node:path";
import type { PullRequestInfo } from "../forge/pulls.js";
import { DEFAULT_ATTRIBUTION, withViaOrchid } from "../attribution/attribution.js";
import { baseOf, remoteOf, type MergeEnv } from "./merge.js";
import { revertKey } from "./landed.js";
import { GIT_OUTPUT } from "../text/lines.js";

/**
 * Undoing a landed stream, the git way (owner: nothing Orchid does may be beyond undoing). A
 * revert of what the stream's PR brought goes on a branch of its own and lands like any other
 * stream: a PR, required checks, then the merge. Nothing is pushed to the base directly.
 */

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnGit(["-C", cwd, ...args], { cwd: cwd, encoding: "utf8", timeout: 120_000 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** The stream's last merge through Orchid: its PR, the commit merged, and where the base was before. */
function lastMerge(env: MergeEnv, stream: string): { pr: number; sha: string; before?: string } | undefined {
  const e = env.ledger.listEvents({ kind: "stream.pr_merged", limit: 100_000 }).filter((x) => x.payload.stream === stream).at(-1);
  if (!e) return undefined;
  return { pr: Number(e.payload.pr), sha: String(e.payload.sha), before: e.payload.before ? String(e.payload.before) : undefined };
}

/**
 * The git revert that undoes the merge: of its merge commit, or of the range it fast-forwarded.
 * Without a commit of its own per reverted commit, so empty commits in the range don't stop it.
 */
function revertArgs(root: string, baseRef: string, m: { sha: string; before?: string }): string[] | undefined {
  for (const line of git(root, ["rev-list", "--first-parent", "--parents", "-n", "500", baseRef]).out.split(GIT_OUTPUT)) {
    const [commit, first, ...others] = line.split(" ");
    if (first && others.includes(m.sha)) return ["revert", "--no-commit", "-m", "1", commit!];
  }
  if (m.before && git(root, ["merge-base", "--is-ancestor", m.before, m.sha]).ok && git(root, ["merge-base", "--is-ancestor", m.sha, baseRef]).ok) return ["revert", "--no-commit", `${m.before}..${m.sha}`];
  return undefined;
}

/**
 * Open a PR that reverts the merged stream's PR, from a branch `revert/<stream>` made in a
 * scratch worktree (the main checkout is not touched). The revert is a new stream, finished,
 * so it lands through the same pass once its checks are green.
 */
export async function revertStream(env: MergeEnv, stream: string): Promise<{ pr: PullRequestInfo; stream: string }> {
  const { ledger, root, config, pulls } = env;
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  if (s.status !== "merged") throw new Error(`Stream ${stream} is ${s.status}, not merged: there is nothing on ${baseOf(config)} to revert.`);
  const merged = lastMerge(env, stream);
  if (!merged) throw new Error(`Orchid has no record of merging ${stream}'s PR, so it cannot tell which commits to revert. Revert its PR on the forge.`);
  const id = `${stream.slice(0, 25)}-revert`;
  const branch = `revert/${stream}`;
  if (ledger.getStream(id)) throw new Error(`A revert of ${stream} already exists: stream ${id}.`);
  const remote = remoteOf(config);
  const base = baseOf(config);
  git(root, ["fetch", "-q", remote, base]);
  const baseRef = `refs/remotes/${remote}/${base}`;
  const args = revertArgs(root, baseRef, merged);
  if (!args) throw new Error(`Could not find what PR #${merged.pr} brought into ${remote}/${base}. Revert it on the forge.`);
  // In Orchid's scratch folder, and pinned to this repository: git there never reads a git folder
  // an agent points the worktree at (#239).
  const dir = path.join(scratchDir("orchid-revert-"), "wt");
  if (!git(root, ["worktree", "add", "-q", "-b", branch, dir, baseRef]).ok) {
    rmSync(path.dirname(dir), { recursive: true, force: true });
    throw new Error(`Could not make branch ${branch}: does it exist already?`);
  }
  pinScratchWorktree(root, dir);
  try {
    const r = git(dir, args);
    if (!r.ok) {
      git(dir, ["revert", "--abort"]);
      throw new Error(`Reverting PR #${merged.pr} conflicts with later work on ${base}, so nothing was opened. ${r.err.split(GIT_OUTPUT)[0] ?? ""}`.trim());
    }
    const commit = git(dir, ["commit", "-q", "-m", `Revert ${stream} (PR #${merged.pr})`, "-m", `Reverts what PR #${merged.pr} brought into ${base} (${args.at(-1)}).`]);
    if (!commit.ok && NO_IDENTITY_SAID.test(commit.err)) throw new Error(`Could not commit the revert of PR #${merged.pr}: git has no name and email to commit with. ${IDENTITY_FIX}`);
    if (!commit.ok) throw new Error(`Reverting PR #${merged.pr} changes nothing on ${base}: its work is already gone.`);
    const push = git(root, ["push", "-q", remote, `refs/heads/${branch}:refs/heads/${branch}`]);
    if (!push.ok) throw new Error(`Could not push ${branch} to ${remote}: ${push.err.split(GIT_OUTPUT).at(-1)}`);
  } catch (err) {
    git(root, ["worktree", "remove", "--force", dir]);
    git(root, ["branch", "-D", branch]);
    throw err;
  } finally {
    unpinScratchWorktree(dir);
    rmSync(path.dirname(dir), { recursive: true, force: true });
    git(root, ["worktree", "prune"]);
  }
  const title = `Revert ${s.display_name || stream} (PR #${merged.pr})`;
  const pr = await pulls.create({ head: branch, base, title, body: withViaOrchid(`Reverts PR #${merged.pr}, which landed stream ${stream}. Opened with orchid stream revert ${stream}.`, config.attribution ?? DEFAULT_ATTRIBUTION) });
  ledger.addStream({ id, branch, lane: s.lane, display_name: `Revert ${s.display_name || stream}` });
  ledger.addTask({ id: `${id}-task`.slice(0, 64), title, status: "done", stream_id: id, priority: 1 });
  ledger.setSetting(`github.pr:${id}`, JSON.stringify({ number: pr.number, url: pr.url }));
  ledger.setSetting(revertKey(id), JSON.stringify({ of: stream, pr: pr.number, url: pr.url }));
  ledger.logEvent("stream.revert_opened", { stream, revert: id, pr: pr.number, url: pr.url });
  return { pr, stream: id };
}
