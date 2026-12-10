import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { commitAt, currentBranch, firstReflogEntry, localBranches, symbolicTarget } from "./gate-read.js";

/**
 * The base branch: the one branch streams land on and releases are cut from (#497). It is
 * resolved here, once, and every caller reads the answer (baseOf in src/streams/landed.ts, from
 * the config loadConfig resolved) instead of assuming a name. In order:
 *
 * 1. The owner's config: `merge.base`, else `release.branch` (one names the other's default, as
 *    landing and releases gate on the same branch).
 * 2. The forge's default branch, as the remote's HEAD records it (`refs/remotes/<remote>/HEAD`,
 *    which `git clone` and `git remote set-head` write). Read locally: no network.
 * 3. The repository's own branch: the one its first commit was made on, as git's reflog records
 *    it ("commit (initial)"), else the one HEAD is on, an unborn HEAD's too (a fresh `git init`
 *    names its branch before any commit). git picked that name (init.defaultBranch, else git's own
 *    default), so a `master` repository lands on master and a `trunk` one on trunk, and a main
 *    checkout switched to a feature branch still lands on the branch it started on.
 *
 * Orchid never renames a branch or rewrites history to match: a config naming a branch the
 * repository doesn't have is reported (baseBranchProblem) for the owner to change.
 */

/**
 * The name used only when nothing above answers: not a git repository, or a detached HEAD with no
 * config and no remote HEAD. Nothing lands then anyway; baseBranchProblem says what to do.
 */
export const UNRESOLVED_BASE = "main";

/** Where the base branch came from. */
export type BaseSource = "merge.base" | "release.branch" | "remote" | "head" | "none";

export interface BaseBranch {
  branch: string;
  source: BaseSource;
  /** The remote whose HEAD was read (release.remote). */
  remote: string;
}

/** What the owner's config says, as written in orchid.config.json (not the defaults filled in). */
export interface ConfiguredBase {
  merge?: { base?: unknown };
  release?: { branch?: unknown; remote?: unknown };
}

const named = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * Where the answer of steps 2 and 3 is kept once read: Orchid's own state (.orchid/, which agents
 * can't write), never the owner's config. Every process after the first reads it, so the daemon,
 * its hooks and the CLI land on one branch, and a remote HEAD or checkout that moves later (or an
 * agent pointing origin/HEAD at its stream, #89) does not move it. The daemon checks it at start.
 */
export const BASE_PIN = path.join(".orchid", "base-branch.json");

/** The kept answer, or undefined when none is kept or it can't be read. */
export function pinnedBase(root: string): { branch: string; source: "remote" | "head" } | undefined {
  try {
    const kept = JSON.parse(readFileSync(path.join(root, BASE_PIN), "utf8")) as { branch?: unknown; source?: unknown };
    if (typeof kept.branch === "string" && kept.branch && !kept.branch.startsWith("-") && (kept.source === "remote" || kept.source === "head")) return { branch: kept.branch, source: kept.source };
  } catch {
    // None kept yet, or unreadable: read git again.
  }
  return undefined;
}

/** Keep `found` for later processes, where Orchid's state folder already exists (a project, not any folder). */
function pin(root: string, found: { branch: string; source: "remote" | "head" }): void {
  const dir = path.join(root, ".orchid");
  if (!existsSync(dir)) return;
  try {
    const file = path.join(root, BASE_PIN);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(found) + "\n");
    renameSync(tmp, file);
  } catch {
    // A process that can't write Orchid's state (an agent's sandbox) reads git again next time.
  }
}

/** The base branch for the repository at `root` (its main checkout), with where the answer came from. */
export function resolveBaseBranch(root: string, configured: ConfiguredBase = {}): BaseBranch {
  const remote = named(configured.release?.remote) ?? "origin";
  const mergeBase = named(configured.merge?.base);
  if (mergeBase) return { branch: mergeBase, source: "merge.base", remote };
  const releaseBranch = named(configured.release?.branch);
  if (releaseBranch) return { branch: releaseBranch, source: "release.branch", remote };
  const kept = pinnedBase(root);
  if (kept) return { ...kept, remote };
  const read = readBaseFromGit(root, remote);
  if (!read) return { branch: UNRESOLVED_BASE, source: "none", remote };
  pin(root, read);
  return { ...read, remote };
}

/** Steps 2 and 3, read from git now: the daemon compares this with the kept answer at start. */
export function readBaseFromGit(root: string, remote: string): { branch: string; source: "remote" | "head" } | undefined {
  const prefix = `refs/remotes/${remote}/`;
  const remoteHead = symbolicTarget(root, `${prefix}HEAD`);
  if (remoteHead.ok && remoteHead.out?.startsWith(prefix) && remoteHead.out.length > prefix.length) return { branch: remoteHead.out.slice(prefix.length), source: "remote" };
  const head = currentBranch(root);
  const on = head.ok && head.out?.startsWith("refs/heads/") ? head.out : undefined;
  // The branch git made the first commit on, while its reflog still says so: a main checkout that
  // was switched to a feature branch still lands on the branch the repository started on.
  const first = on && startedOn(root, on) ? on : initialBranch(root);
  const branch = first ?? on;
  return branch ? { branch: branch.slice("refs/heads/".length), source: "head" } : undefined;
}

const INITIAL = /^commit \(initial\)/;

/** Whether `ref`'s reflog starts with the repository's first commit. A branch with no reflog (unborn) is HEAD's own. */
function startedOn(root: string, ref: string): boolean {
  const first = firstReflogEntry(root, ref);
  return first.ok && (first.out === undefined || INITIAL.test(first.out));
}

/** The one local branch whose reflog starts with the first commit, or undefined (none, several, or too many branches to look at). */
function initialBranch(root: string): string | undefined {
  const listed = localBranches(root);
  if (!listed.ok || listed.out.length > 64) return undefined;
  const found = listed.out.filter((r) => {
    const first = firstReflogEntry(root, r);
    return first.ok && first.out !== undefined && INITIAL.test(first.out);
  });
  return found.length === 1 ? found[0] : undefined;
}

/** How the answer reads to the owner: "Orchid will land work on master (the branch this repository is on)." */
export function describeBase(b: BaseBranch): string {
  const why: Record<BaseSource, string> = {
    "merge.base": "merge.base in orchid.config.json",
    "release.branch": "release.branch in orchid.config.json",
    remote: `the default branch of ${b.remote}`,
    head: "this repository's own branch",
    none: "no branch found",
  };
  return `Orchid will land work on ${b.branch} (${why[b.source]}).`;
}

/**
 * Why work can't land on the base branch as resolved, in one plain sentence that says what to
 * change, or undefined when it can. A configured branch the repository doesn't have, locally or
 * as the remote's copy, is a mismatch (an unborn HEAD on that branch is fine: the first commit
 * makes it). Not a git repository: undefined, other checks say so.
 */
export function baseBranchProblem(root: string, b: BaseBranch): string | undefined {
  const head = currentBranch(root);
  if (!head.ok) return undefined;
  const on = head.out?.startsWith("refs/heads/") ? head.out.slice("refs/heads/".length) : undefined;
  if (b.source === "none") {
    return `This repository's HEAD is detached, so Orchid can't tell which branch to land work on. Check out that branch (git switch <name>), or name it in orchid.config.json as "merge": {"base": "<name>"}, then start Orchid again.`;
  }
  if (on === b.branch) return undefined;
  for (const ref of [`refs/heads/${b.branch}`, `refs/remotes/${b.remote}/${b.branch}`]) {
    const at = commitAt(root, ref);
    // A ref git can't read is not a mismatch to report: other checks say what is wrong.
    if (!at.ok || at.out) return undefined;
  }
  const where = b.source === "merge.base" || b.source === "release.branch" ? `${b.source} in orchid.config.json names ${b.branch}` : `${describeBase(b).slice(0, -1)}`;
  const fix = b.source === "release.branch" ? `set "release": {"branch": "${on}"}` : `set "merge": {"base": "${on}"}`;
  return on
    ? `${where}, but this repository has no branch ${b.branch}; it is on ${on}. To land work on ${on}, ${fix} in orchid.config.json, then start Orchid again. Orchid never renames branches.`
    : `${where}, but this repository has no branch ${b.branch}. Create it or name an existing branch in orchid.config.json ("merge": {"base": "<name>"}), then start Orchid again.`;
}

/**
 * When the kept base (BASE_PIN) is no longer what git says now (the remote's default branch
 * changed, say), one sentence that Orchid keeps the kept one and how to change it; else undefined.
 * Orchid never follows such a change on its own: a moved origin/HEAD is also how a ref could be
 * pointed at unmerged work (#89).
 */
export function baseMoved(root: string, b: BaseBranch): string | undefined {
  if (b.source !== "remote" && b.source !== "head") return undefined;
  const now = readBaseFromGit(root, b.remote);
  if (!now || now.branch === b.branch) return undefined;
  return `${describeBase({ ...now, remote: b.remote }).replace("Orchid will land work on", "git now names")} Orchid keeps landing work on ${b.branch}, the branch it found first. To land work on ${now.branch}, set "merge": {"base": "${now.branch}"} in orchid.config.json.`;
}
