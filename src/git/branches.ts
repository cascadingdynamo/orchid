import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { ORCHESTRATOR_DIR, worktreesRoot } from "./admin.js";
import { agentPlaceOf, mirrorDir, spawnGit } from "./daemon-git.js";
import type { PullRequests } from "../forge/pulls.js";
import type { Ledger } from "../ledger/ledger.js";
import { GitWorktreeSource, placeKey } from "./worktrees.js";
import { gitState } from "./git-state.js";
import { commitAt, ignoredSecrets, hasObject, isAncestor, remoteUrl, type Checked } from "./gate-read.js";
import { GIT_OUTPUT } from "../text/lines.js";

/**
 * Branch upkeep (owner, 2026-12-04: merged branches piled up). A branch whose work is on the
 * base branch is deleted, locally and on the remote, with its worktree when that is clean. A
 * branch that is not on the base is never deleted: after `days` with no commit it is archived
 * as `refs/archive/<name>` (pushed to the remote and kept locally), and only then is the name
 * removed. Every step reports what it did and what it left, and why. Nothing is beyond undoing:
 * each removed name is recorded with its tip first, and `orchid branch restore` brings it back.
 */

export interface BranchPlace {
  root: string;
  remote: string;
  base: string;
  /** Whether a session may still work in a place (placesInUse). Without it Orchid's own places are kept. */
  inUse?: (dir: string) => boolean;
}

export interface TidyReport {
  /** One line per thing done: "deleted ...", "archived ...", "removed worktree ...". */
  done: string[];
  /** One line per thing left alone, with the reason. */
  left: string[];
  /** Each branch name removed, with the commit it pointed at: what a restore needs. */
  removed: RemovedBranch[];
}

export interface RemovedBranch {
  name: string;
  tip: string;
  /** Set when the work was kept under refs/archive/ rather than being on the base. */
  archived?: string;
}

/** Called with each branch before its name is removed, so the record exists before the deletion. */
export type RecordRemoval = (b: RemovedBranch) => void;

const short = (tip: string) => tip.slice(0, 7);

function git(root: string, args: string[]): { ok: boolean; out: string; status: number | null } {
  const r = spawnGit(["-C", root, ...args], { cwd: root, encoding: "utf8", timeout: 120_000 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), status: r.status };
}

/**
 * A read upkeep decides on (#322 review): a ref, whether a commit is on the base, whether there is
 * a remote. One git fails is not "absent" or "not on it": the upkeep stops and keeps what it would
 * have deleted, saying why (BranchReadError, caught at each entry point).
 */
class BranchReadError extends Error {}
const must = <T>(r: Checked<T>): T => {
  if (!r.ok) throw new BranchReadError(r.why);
  return r.out;
};

/** The commit `ref` names; a full id this repository hasn't fetched is undefined, as an absent ref is. */
const sha = (root: string, ref: string) => (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(ref) && !must(hasObject(root, ref)) ? undefined : must(commitAt(root, ref)));

/** The base the remote holds (after a fetch), else the local one. */
function baseRef(p: BranchPlace): string | undefined {
  const remote = `refs/remotes/${p.remote}/${p.base}`;
  if (sha(p.root, remote)) return remote;
  return sha(p.root, `refs/heads/${p.base}`) ? `refs/heads/${p.base}` : undefined;
}

/** Whether `commit` is in `ref`'s history. */
const contains = (p: BranchPlace, ref: string, commit: string) => must(isAncestor(p.root, commit, ref));

const hasRemote = (p: BranchPlace) => must(remoteUrl(p.root, p.remote)) !== undefined;

/** `run`, or what upkeep left when git could not read what it decides on. */
function orKept(run: () => TidyReport, what: string): TidyReport {
  try {
    return run();
  } catch (err) {
    if (!(err instanceof BranchReadError)) throw err;
    return { done: [], left: [`${what}: kept, because ${err.message}.`], removed: [] };
  }
}

/** The branch's tip on the remote, from `ls-remote` (fresh, unlike the remote-tracking ref). */
function remoteTip(p: BranchPlace, branch: string): string | undefined {
  if (!hasRemote(p)) return undefined;
  const r = git(p.root, ["ls-remote", "--heads", p.remote, `refs/heads/${branch}`]);
  return r.ok && r.out ? r.out.split(/\s+/)[0] : undefined;
}

function worktreeOf(root: string, branch: string) {
  try {
    return new GitWorktreeSource(root).list().find((w) => w.branch === branch);
  } catch {
    return undefined;
  }
}

/**
 * After a stream's PR merged: delete its worktree (only if clean), its local branch and its
 * remote branch, each only if its tip is on the base. Anything else is left and reported.
 */
export function cleanupMerged(p: BranchPlace, branch: string, record?: RecordRemoval): TidyReport {
  return orKept(() => cleanup(p, branch, record), branch);
}

function cleanup(p: BranchPlace, branch: string, record?: RecordRemoval): TidyReport {
  const report: TidyReport = { done: [], left: [], removed: [] };
  if (branch === p.base) return report;
  const local = sha(p.root, `refs/heads/${branch}`);
  const tip = remoteTip(p, branch);
  if (!local && !tip) return report;
  if (hasRemote(p)) git(p.root, ["fetch", "-q", p.remote, p.base]);
  const base = baseRef(p);
  if (!base) {
    report.left.push(`${branch}: kept, because ${p.base} could not be read to check the branch is on it.`);
    return report;
  }
  if (local && !contains(p, base, local)) {
    report.left.push(`${branch}: kept, because it has commits that are not on ${p.base}.`);
    return report;
  }
  let localGone = !local;
  let noted = false;
  const note = (tip: string) => {
    if (noted) return;
    noted = true;
    const b = { name: branch, tip };
    record?.(b);
    report.removed.push(b);
  };
  const wt = local ? worktreeOf(p.root, branch) : undefined;
  if (wt && (wt.main || (placeKey(wt.path) ?? wt.path) === placeKey(p.root))) {
    report.left.push(`${branch}: kept the local branch, because the main checkout has it checked out.`);
  } else if (wt && gitState(wt.path).clean !== true) {
    // A tree git can't read may hold uncommitted work: kept, never removed as clean (#322 review).
    const state = gitState(wt.path);
    report.left.push(
      state.clean === false
        ? `${branch}: kept its worktree ${wt.path} and the local branch, because the worktree has uncommitted changes. Commit or move them, then remove it.`
        : `${branch}: kept its worktree ${wt.path} and the local branch, because git can't tell whether it has uncommitted changes${state.problem ? ` (${state.problem})` : ""}. Check it with \`git status\`, then remove it.`,
    );
  } else {
    // Orchid's places are clones (src/git/admin.ts), not linked worktrees: `git worktree remove`
    // always refused them (#622). One goes only when nothing in it would be lost (cloneKeeps).
    if (wt && isClone(wt.path)) {
      const keep = cloneKeeps(p, wt.path);
      const clone = keep ? undefined : agentPlaceOf(wt.path);
      if (!clone) report.left.push(`${branch}: kept its worktree ${wt.path}, because ${keep ?? "it is not one of Orchid's places"}.`);
      else {
        rmSync(clone.place, { recursive: true, force: true });
        rmSync(mirrorDir(clone), { recursive: true, force: true });
        report.done.push(`removed worktree ${wt.path}`);
      }
    } else if (wt) {
      const removed = git(p.root, ["worktree", "remove", wt.path]);
      if (removed.ok) report.done.push(`removed worktree ${wt.path}`);
      else report.left.push(`${branch}: could not remove worktree ${wt.path}.`);
    }
    if (local && (!wt || !worktreeOf(p.root, branch))) {
      note(local);
      localGone = git(p.root, ["branch", "-D", branch]).ok;
      (localGone ? report.done : report.left).push(localGone ? `deleted local branch ${branch} (was at ${short(local)})` : `${branch}: could not delete the local branch.`);
    }
  }
  if (tip) {
    if (!sha(p.root, tip) || !contains(p, base, tip)) report.left.push(`${branch}: kept the branch on ${p.remote}, because it has commits that are not on ${p.base}.`);
    else {
      note(local ?? tip);
      if (git(p.root, ["push", "-q", p.remote, "--delete", branch]).ok) report.done.push(`deleted ${p.remote}/${branch} (was at ${short(tip)})`);
      else report.left.push(`${branch}: could not delete it on ${p.remote}.`);
    }
  }
  if (localGone && !tip) git(p.root, ["update-ref", "-d", `refs/remotes/${p.remote}/${branch}`]);
  return report;
}

/** A clone has a .git folder of its own; a linked worktree has a .git file. */
function isClone(dir: string): boolean {
  try {
    return lstatSync(path.join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Why the clone at `dir` must stay, or undefined when removing it loses nothing: it is one of
 * Orchid's stream places (by its real path, never through a link), no unfinished agent works in it,
 * and it has no stash, no ref whose commit no ref of the main repository holds, and no ignored
 * `.env` or `.env.*` file. Uncommitted work was ruled out before (gitState).
 */
function cloneKeeps(p: BranchPlace, dir: string): string | undefined {
  let real: string;
  try {
    if (lstatSync(dir).isSymbolicLink()) return "it is a link, not one of Orchid's own places";
    real = realpathSync.native(dir);
  } catch {
    return "Orchid could not read where it really is";
  }
  const area = (() => {
    try {
      return realpathSync.native(worktreesRoot(p.root));
    } catch {
      return undefined;
    }
  })();
  if (!area || path.dirname(real) !== area || path.basename(real) === ORCHESTRATOR_DIR) return `it really is ${real}, which is not one of Orchid's stream places`;
  if (!p.inUse || p.inUse(dir)) return "a session may still work there. It goes at the next cleanup once that session ends";
  // The clone's own refs, read as data: Orchid's git there sees only its branches (daemon-git.ts syncMirror).
  const refs = cloneRefs(path.join(real, ".git"));
  if (refs.some((r) => r.ref === "refs/stash")) return "it has stashed changes. Apply or drop them (git stash list), then remove it";
  // A detached head's commits are on no ref.
  const head = gitState(real).commit;
  if (head) refs.push({ ref: "HEAD", commit: head });
  // Every commit its reflogs name too: a detached commit left behind is only there.
  const logged = cloneReflog(path.join(real, ".git"));
  const gone = notInRoot(p.root, [...refs.map((r) => r.commit), ...logged]);
  const lost = refs.filter((r) => gone.has(r.commit)).map((r) => r.ref.replace(/^refs\/(heads|tags)\//, ""));
  if (lost.length) return `${lost.join(", ")} there ${lost.length > 1 ? "have" : "has"} commits that are nowhere else. Push or merge them, then remove it`;
  if (logged.some((c) => gone.has(c))) return "its reflog has commits that are nowhere else (git reflog shows them). Put them on a branch and push or merge it, then remove it";
  const secrets = must(ignoredSecrets(real));
  if (secrets.length) return `it has ${secrets.slice(0, 3).join(", ")}${secrets.length > 3 ? ` and ${secrets.length - 3} more` : ""}, which git ignores and may hold secrets. Move ${secrets.length > 1 ? "them" : "it"}, then remove it`;
  return undefined;
}

/**
 * Every ref of the git folder `gitdir` but remote-tracking ones, with the commit (or tag) id it
 * names: loose files under refs/ and packed-refs lines, each read as a plain file, never through a
 * link. Anything else there throws: Orchid can't tell what it holds.
 */
function cloneRefs(gitdir: string): { ref: string; commit: string }[] {
  const out: { ref: string; commit: string }[] = [];
  const id = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
  const walk = (dir: string, ref: string, depth: number): void => {
    if (depth > 12) throw new BranchReadError(`${dir} is nested deeper than Orchid reads refs`);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const name = `${ref}/${e.name}`;
      if (name === "refs/remotes") continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), name, depth + 1);
      else if (e.isFile()) {
        const v = readRegularFile(path.join(dir, e.name), 4096).trim();
        if (id.test(v)) out.push({ ref: name, commit: v });
        else if (!v.startsWith("ref: ")) throw new BranchReadError(`${path.join(dir, e.name)} holds no commit Orchid can read`);
      } else throw new BranchReadError(`${path.join(dir, e.name)} is not a plain file`);
    }
  };
  if (existsSync(path.join(gitdir, "refs"))) walk(path.join(gitdir, "refs"), "refs", 0);
  if (existsSync(path.join(gitdir, "packed-refs"))) {
    for (const line of readRegularFile(path.join(gitdir, "packed-refs"), PROJECT_FILE_MAX).split(GIT_OUTPUT)) {
      const [sha, ref] = line.split(" ");
      if (sha && ref && id.test(sha) && !ref.startsWith("refs/remotes/") && !out.some((r) => r.ref === ref)) out.push({ ref, commit: sha });
    }
  }
  return out;
}

/** The commits the reflogs under `gitdir`/logs name, each file read as a plain file, never through a link. */
function cloneReflog(gitdir: string): string[] {
  const out = new Set<string>();
  const id = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
  const walk = (dir: string, depth: number): void => {
    if (depth > 12) throw new BranchReadError(`${dir} is nested deeper than Orchid reads reflogs`);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) walk(at, depth + 1);
      else if (e.isFile()) {
        for (const line of readRegularFile(at, PROJECT_FILE_MAX).split(GIT_OUTPUT)) for (const c of line.split(" ", 2)) if (id.test(c) && !/^0+$/.test(c)) out.add(c);
      } else throw new BranchReadError(`${at} is not a plain file`);
    }
  };
  if (existsSync(path.join(gitdir, "logs"))) walk(path.join(gitdir, "logs"), 0);
  return [...out];
}

/**
 * Of `commits`, those the main repository at `root` has on no ref: missing from its store, or not
 * reachable from any ref (`rev-list --not --all` lists a tip itself only then). Two git runs in all.
 */
function notInRoot(root: string, commits: string[]): Set<string> {
  const unique = [...new Set(commits)];
  if (!unique.length) return new Set();
  const run = (args: string[], input: string) => {
    const r = spawnGit(["-C", root, ...args], { cwd: root, encoding: "utf8", timeout: 120_000, input, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new BranchReadError(`git ${args[0]} failed in ${root}`);
    return String(r.stdout ?? "");
  };
  const missing = new Set(run(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${unique.join("\n")}\n`).split(GIT_OUTPUT).filter((l) => l.endsWith(" missing")).map((l) => l.split(" ")[0]!));
  const present = unique.filter((c) => !missing.has(c));
  const unreachable = present.length ? new Set(run(["rev-list", ...present, "--not", "--all"], "").split(GIT_OUTPUT).filter(Boolean)) : new Set<string>();
  return new Set([...missing, ...present.filter((c) => unreachable.has(c))]);
}

/** Whether an agent that has not finished works in `dir`: by its own place, or its task's stream's. */
export function placesInUse(ledger: Ledger): (dir: string) => boolean {
  return (dir) => {
    const key = placeKey(dir) ?? dir;
    return ledger.listAgents({ active: true }).some((a) => {
      const stream = a.stream_id ?? (a.task_id ? ledger.getTask(a.task_id)?.stream_id : undefined);
      return [a.worktree_path, stream ? ledger.getStream(stream)?.worktree : undefined].some((w) => w && (placeKey(w) ?? w) === key);
    });
  };
}

/** The branches of streams that are not merged or dropped: tidying never touches them. */
export function liveBranches(ledger: Ledger): Set<string> {
  return new Set(ledger.listStreams().flatMap((s) => (s.branch && s.status !== "merged" && s.status !== "dropped" ? [s.branch] : [])));
}

/**
 * The branches Orchid made: every stream's branch the ledger knows (revert branches are streams
 * too), with whether its stream merged. Tidying touches no other branch: gh-pages, release
 * branches and other people's PR heads are not Orchid's to remove.
 */
export function orchidBranches(ledger: Ledger): Map<string, { merged: boolean }> {
  const out = new Map<string, { merged: boolean }>();
  for (const s of ledger.listStreams()) {
    if (!s.branch) continue;
    out.set(s.branch, { merged: (out.get(s.branch)?.merged ?? false) || s.status === "merged" });
  }
  return out;
}

/** Of `names`, those with an open pull request on the forge, or whose lookup failed (unknown is kept). */
export async function openPrBranches(pulls: PullRequests, names: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const name of names) {
    try {
      if ((await pulls.find(name))?.state === "open") out.add(name);
    } catch {
      out.add(name);
    }
  }
  return out;
}

export interface TidyOptions {
  record?: RecordRemoval;
  /** The branches Orchid made (`orchidBranches`); no other branch is touched. */
  owned: ReadonlyMap<string, { merged: boolean }>;
  /** Branches with an open pull request (`openPrBranches`): left alone. */
  openPr?: ReadonlySet<string>;
  /** Archive unmerged branches with no commit for this many days. */
  days: number;
  now?: number;
  /** Branches never touched: the ones live streams use. */
  keep?: ReadonlySet<string>;
  /** Say what would be done, change nothing. */
  dryRun?: boolean;
  /** Branches archived here only, never pushed: spike branches (src/streams/spike.ts, #136). */
  localOnly?: ReadonlySet<string>;
}

/**
 * The daily pass and `orchid branches tidy`, over Orchid's own branches only: a stream's branch
 * whose stream merged and whose tip is on the base is deleted (as after a merge); any other idle
 * for `days` is archived as refs/archive/<name>, then its name removed. A branch with no commits
 * of its own is on the base too, so being on the base alone never counts as merged. Branches
 * checked out in a worktree, with an open PR, of live streams, and the base are left alone.
 */
export function tidyBranches(p: BranchPlace, o: TidyOptions): TidyReport {
  return orKept(() => tidy(p, o), "Every branch");
}

function tidy(p: BranchPlace, o: TidyOptions): TidyReport {
  const report: TidyReport = { done: [], left: [], removed: [] };
  const remote = hasRemote(p);
  if (remote) git(p.root, ["fetch", "-q", "--prune", p.remote]);
  const base = baseRef(p);
  if (!base) return { done: [], left: [`Nothing tidied: ${p.base} could not be read.`], removed: [] };
  const list = (prefix: string) => {
    const r = git(p.root, ["for-each-ref", "--format=%(refname)", prefix]);
    if (!r.ok) throw new BranchReadError(`git could not list ${prefix}`);
    return r.out
      .split(GIT_OUTPUT)
      .filter(Boolean)
      .map((r) => r.slice(prefix.length))
      .filter((n) => n && n !== "HEAD");
  };
  const names = new Set([...list("refs/heads/"), ...(remote ? list(`refs/remotes/${p.remote}/`) : [])]);
  let checkedOut: Set<string>;
  try {
    checkedOut = new Set(new GitWorktreeSource(p.root).list().flatMap((w) => (w.branch ? [w.branch] : [])));
  } catch {
    checkedOut = new Set();
  }
  const cutoff = (o.now ?? Date.now()) - o.days * 24 * 60 * 60 * 1000;
  for (const name of [...names].sort()) {
    if (name === p.base || o.keep?.has(name) || !o.owned.has(name)) continue;
    if (o.openPr?.has(name)) {
      report.left.push(`${name}: has an open pull request, so kept.`);
      continue;
    }
    const local = sha(p.root, `refs/heads/${name}`);
    const tracked = remote ? sha(p.root, `refs/remotes/${p.remote}/${name}`) : undefined;
    const tips = [local, tracked].filter((x): x is string => !!x);
    const onBase = tips.every((t) => contains(p, base, t));
    // No commits of its own (just made, or never worked on): nothing to delete as merged or to archive.
    if (onBase && !o.owned.get(name)!.merged) continue;
    if (onBase) {
      if (checkedOut.has(name)) {
        report.left.push(`${name}: merged, but checked out in a worktree, so kept.`);
        continue;
      }
      if (o.dryRun) {
        report.done.push(`would delete merged branch ${name}`);
        continue;
      }
      const r = cleanupMerged(p, name, o.record);
      report.done.push(...r.done);
      report.left.push(...r.left);
      report.removed.push(...r.removed);
      continue;
    }
    // Unmerged: archive once idle, never delete.
    let tip = local ?? tracked!;
    if (local && tracked && local !== tracked) {
      if (contains(p, local, tracked)) tip = local;
      else if (contains(p, tracked, local)) tip = tracked;
      else {
        report.left.push(`${name}: the local branch and ${p.remote}/${name} have each moved on, so left as is.`);
        continue;
      }
    }
    const when = Number(git(p.root, ["log", "-1", "--format=%ct", tip]).out) * 1000;
    if (!(when < cutoff)) continue;
    const idle = Math.floor(((o.now ?? Date.now()) - when) / 86_400_000);
    if (checkedOut.has(name)) {
      report.left.push(`${name}: no commits for ${idle} days, but checked out in a worktree, so kept.`);
      continue;
    }
    if (o.dryRun) {
      report.done.push(`would archive ${name} (no commits for ${idle} days) as refs/archive/${name}`);
      continue;
    }
    const here = !!o.localOnly?.has(name);
    const archived = writeArchive(p, name, tip, remote && !here);
    if (!archived.ok) {
      report.left.push(`${name}: ${archived.problem}, so kept${archived.wrote ? " the branch" : ""}.`);
      continue;
    }
    const archive = archived.ref;
    const removed = { name, tip, archived: archive };
    o.record?.(removed);
    report.removed.push(removed);
    if (local) git(p.root, ["branch", "-D", name]);
    if (tracked) {
      if (git(p.root, ["push", "-q", p.remote, "--delete", name]).ok) git(p.root, ["update-ref", "-d", `refs/remotes/${p.remote}/${name}`]);
      else report.left.push(`${name}: archived, but could not delete it on ${p.remote}.`);
    }
    report.done.push(`archived ${name} (no commits for ${idle} days) as ${archive}${here ? " here only" : remote ? ` on ${p.remote}` : ""}`);
  }
  return report;
}

/** Write refs/archive/<name> at `tip`, here and (with a remote) on the remote. The branch itself is not touched. */
function writeArchive(p: BranchPlace, name: string, tip: string, remote: boolean): { ok: true; ref: string } | { ok: false; problem: string; wrote: boolean } {
  const ref = `refs/archive/${name}`;
  if (!git(p.root, ["update-ref", ref, tip]).ok) return { ok: false, problem: `could not write ${ref}`, wrote: false };
  if (remote && !git(p.root, ["push", "-q", p.remote, `${tip}:${ref}`]).ok) return { ok: false, problem: `could not push ${ref} to ${p.remote}`, wrote: true };
  return { ok: true, ref };
}

/**
 * Archive a branch now and keep it (Not now, #86): its tip is saved as refs/archive/<name>, here
 * and on the remote, and the branch stays where it is. Later tidying treats it like any other
 * idle unmerged branch. `local` keeps the archive here only (a finished spike, src/streams/spike.ts).
 * Returns the archive ref, or why it could not be written.
 */
export function archiveBranch(p: BranchPlace, name: string, o: { local?: boolean } = {}): { ref?: string; tip?: string; problem?: string } {
  const local = sha(p.root, `refs/heads/${name}`);
  const tracked = hasRemote(p) ? sha(p.root, `refs/remotes/${p.remote}/${name}`) : undefined;
  const tip = local ?? tracked;
  if (!tip) return { problem: `${name} does not exist here` };
  const r = writeArchive(p, name, tip, !o.local && hasRemote(p));
  return r.ok ? { ref: r.ref, tip } : { tip, problem: r.problem };
}

/**
 * Bring a removed branch back at `tip` (from the ledger's record), else at refs/archive/<name>
 * (here, or fetched from the remote), and push it. Refuses to move a branch that exists. `local`
 * restores it here only, never pushed: a spike branch (src/streams/spike.ts, #136).
 */
export function restoreBranch(p: BranchPlace, name: string, tip?: string, o: { local?: boolean } = {}): string {
  if (sha(p.root, `refs/heads/${name}`)) throw new Error(`${name} already exists here; nothing to restore.`);
  const archive = `refs/archive/${name}`;
  if (!tip && !sha(p.root, archive) && hasRemote(p)) git(p.root, ["fetch", "-q", p.remote, `${archive}:${archive}`]);
  const at = tip ?? sha(p.root, archive);
  if (!at) throw new Error(`No record of ${name}: it was not removed by Orchid, and there is no ${archive} here or on ${p.remote}.`);
  if (!sha(p.root, at) && hasRemote(p)) git(p.root, ["fetch", "-q", p.remote, at]);
  if (!sha(p.root, at)) throw new Error(`Commit ${short(at)} for ${name} is not in this checkout or on ${p.remote}.`);
  if (!git(p.root, ["branch", name, at]).ok) throw new Error(`Could not create ${name} at ${short(at)}.`);
  if (o.local) return `Restored ${name} at ${short(at)}, here only.`;
  if (hasRemote(p) && !git(p.root, ["push", "-q", p.remote, `refs/heads/${name}:refs/heads/${name}`]).ok) return `Restored ${name} at ${short(at)} here; pushing it to ${p.remote} failed, so push it by hand.`;
  return `Restored ${name} at ${short(at)}${hasRemote(p) ? `, here and on ${p.remote}` : ""}.`;
}

const removedKey = (name: string) => `branch.removed:${name}`;

/** Record removals in the ledger (before each deletion), for restore and for the record. */
export function ledgerRecorder(ledger: Ledger, by = "supervisor"): RecordRemoval {
  return (b) => {
    ledger.setSetting(removedKey(b.name), JSON.stringify({ tip: b.tip, archived: b.archived ?? null, at: new Date().toISOString() }));
    ledger.logEvent("branch.removed", { branch: b.name, tip: b.tip, archived: b.archived ?? null }, by);
  };
}

/** The tip a removed branch had, from the ledger. */
export function removedTip(ledger: Ledger, name: string): string | undefined {
  try {
    return (JSON.parse(ledger.getSetting(removedKey(name)) ?? "null") as { tip?: string } | null)?.tip ?? undefined;
  } catch {
    return undefined;
  }
}
