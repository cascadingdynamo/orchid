import { existsSync } from "node:fs";
import path from "node:path";
import { commitAt, currentBranch, firstReflogEntry, localBranches, symbolicTarget } from "./gate-read.js";
import { heldBase, passedBase, readKept, writeKept, type KeptBase, type KeptSource } from "./base-kept.js";
import { joinStamps, resolveGitDirs, stampRefs, StampCache } from "../fs/stamp-cache.js";

export { BASE_ENV, BASE_PIN, heldBase, holdBase, passedBase, keptText, readKept, releaseHeldBase, type KeptBase } from "./base-kept.js";

/**
 * The base branch: the one branch streams land on (#497). It is resolved here and every caller
 * reads the answer (baseOf in src/streams/landed.ts, from the config loadConfig resolved) instead
 * of assuming a name. In order:
 *
 * 1. The owner's config: `merge.base`, else `release.branch`.
 * 2. In the daemon's process: the base it resolved at its start, never resolved again until it
 *    restarts.
 * 3. The kept answer, `.orchid/base-branch.json` (src/git/base-kept.ts), else the base the daemon
 *    passed to its sessions (ORCHID_BASE) for their hooks.
 * 4. Read from git, in order: the forge's default branch as the remote's HEAD records it
 *    (`refs/remotes/<remote>/HEAD`, read locally: no network); a new repository's branch (an
 *    unborn HEAD); the only local branch; the branch the first commit was made on, as the reflog
 *    says ("commit (initial)"). Without such evidence the answer is unsure: never kept, and a
 *    problem (baseBranchProblem) that lists the branches and asks the owner to name one, so
 *    nothing lands until they do.
 *    A project that ran on main before (a ledger, main exists) keeps main and is told once how
 *    to change it: an upgrade never moves where work lands.
 *
 * Orchid never renames a branch or rewrites history: a config naming a branch the repository
 * doesn't have is reported (baseBranchProblem) for the owner to change.
 */

/**
 * The name used only when nothing above answers (not a git repository, a detached HEAD with no
 * evidence), and the old default a project that ran before #497 keeps. Nothing lands on a branch
 * that doesn't exist: baseBranchProblem says what to do.
 */
export const UNRESOLVED_BASE = "main";

/** Where the base branch came from. */
export type BaseSource = "merge.base" | "release.branch" | "daemon" | KeptSource | "unsure" | "none";

export interface BaseBranch {
  branch: string;
  source: BaseSource;
  /** The remote whose HEAD was read (release.remote). */
  remote: string;
  /** For "kept-main" and "unsure": what git says otherwise, for the message. */
  git?: string;
  /** For "unsure" (and "kept-main" when git was unsure): the branch HEAD is on, and the local branches to choose from. */
  on?: string;
  candidates?: string[];
}

/** What the owner's config says, as written in orchid.config.json (not the defaults filled in). */
export interface ConfiguredBase {
  merge?: { base?: unknown };
  release?: { branch?: unknown; remote?: unknown };
}

const named = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The base branch for the repository at `root` (its main checkout), with where the answer came from. Writes nothing. */
export function resolveBaseBranch(root: string, configured: ConfiguredBase = {}, env: NodeJS.ProcessEnv = process.env): BaseBranch {
  const remote = named(configured.release?.remote) ?? "origin";
  const mergeBase = named(configured.merge?.base);
  if (mergeBase) return { branch: mergeBase, source: "merge.base", remote };
  const releaseBranch = named(configured.release?.branch);
  if (releaseBranch) return { branch: releaseBranch, source: "release.branch", remote };
  const held = heldBase(root);
  if (held) return { branch: held, source: "daemon", remote };
  const kept = readKept(root);
  if (kept) return { ...kept, remote };
  const passed = passedBase(root, env);
  if (passed) return { branch: passed, source: "daemon", remote };
  return readBaseFromGit(root, remote);
}

/**
 * Keep the answer git gave, where it is sure (not unsure, not from config): the daemon at start
 * and owner commands. Returns whether it was kept now.
 */
export function keepBase(root: string, b: BaseBranch): boolean {
  if (!isKeepable(b.source)) return false;
  try {
    return writeKept(root, { branch: b.branch, source: b.source });
  } catch {
    return false;
  }
}

const isKeepable = (s: BaseSource): s is KeptSource => s === "remote" || s === "first-commit" || s === "unborn" || s === "only-branch" || s === "kept-main";

// Reads of git kept while no ref, reflog or HEAD file changed (src/fs/stamp-cache.ts): a CLI or hook
// process with no kept answer reads the reflogs once, not on every loadConfig.
const reads = new StampCache<BaseBranch>("base branch reads");

/** Step 4, read from git now. */
export function readBaseFromGit(root: string, remote: string): BaseBranch {
  const ranBefore = existsSync(path.join(root, ".orchid", "orchid.db"));
  const dirs = resolveGitDirs(root);
  return reads.get(`${root}\0${remote}\0${ranBefore}`, () => joinStamps(stampRefs(dirs, ["refs/heads", "refs/remotes", "logs"])), () => {
    const found = fromGit(root, remote);
    // An upgrade never moves where an existing project's work lands: it landed on main before,
    // also when git now has no evidence (unsure) of the main line.
    if (ranBefore && found.source !== "none" && (found.source === "unsure" || found.branch !== UNRESOLVED_BASE) && branchExists(root, UNRESOLVED_BASE)) {
      return { branch: UNRESOLVED_BASE, source: "kept-main", remote, ...(found.source === "unsure" ? { candidates: found.candidates } : { git: found.branch }) };
    }
    return found;
  });
}

function fromGit(root: string, remote: string): BaseBranch {
  const prefix = `refs/remotes/${remote}/`;
  const remoteHead = symbolicTarget(root, `${prefix}HEAD`);
  if (remoteHead.ok && remoteHead.out?.startsWith(prefix) && remoteHead.out.length > prefix.length) return { branch: remoteHead.out.slice(prefix.length), source: "remote", remote };
  const head = currentBranch(root);
  const on = head.ok && head.out?.startsWith("refs/heads/") ? head.out : undefined;
  const short = (ref: string) => ref.slice("refs/heads/".length);
  const listed = localBranches(root);
  // Branches git can't list are no evidence: unsure, never "no branches".
  if (!listed.ok) return on ? { branch: short(on), source: "unsure", remote, on: short(on), candidates: [] } : { branch: UNRESOLVED_BASE, source: "none", remote };
  const branches = listed.out;
  if (on && !branches.includes(on)) return { branch: short(on), source: "unborn", remote };
  if (on && branches.length === 1) return { branch: short(on), source: "only-branch", remote };
  const first = branches.length <= 64 ? branches.filter((r) => startedOn(root, r)) : [];
  if (first.length === 1) return { branch: short(first[0]!), source: "first-commit", remote };
  if (!on) return { branch: UNRESOLVED_BASE, source: "none", remote };
  // No evidence which branch is the main line: a problem that asks, never kept. Commands that need
  // a base meanwhile (orchid check) compare with main while it exists, else HEAD's branch.
  const branch = branchExists(root, UNRESOLVED_BASE) ? UNRESOLVED_BASE : short(on);
  return { branch, source: "unsure", remote, on: short(on), candidates: candidates(branches.map(short)) };
}

/** Names a main line usually has, listed first when present. */
const USUAL = ["main", "master", "trunk", "develop"];

/** The local branches, the usual main-line names first. */
const candidates = (names: string[]) => [...USUAL.filter((n) => names.includes(n)), ...names.filter((n) => !USUAL.includes(n)).sort()];

/** Whether `ref`'s reflog starts with the repository's first commit. */
function startedOn(root: string, ref: string): boolean {
  const first = firstReflogEntry(root, ref);
  return first.ok && first.out !== undefined && /^commit \(initial\)/.test(first.out);
}

function branchExists(root: string, name: string): boolean {
  const at = commitAt(root, `refs/heads/${name}`);
  return at.ok && !!at.out;
}

/** How the answer reads to the owner: "Orchid will land work on master (the branch this new repository is on)." */
export function describeBase(b: BaseBranch): string {
  const why: Record<BaseSource, string> = {
    "merge.base": "merge.base in orchid.config.json",
    "release.branch": "release.branch in orchid.config.json",
    daemon: "as Orchid found it at start",
    remote: `the default branch of ${b.remote}`,
    "first-commit": "the branch this repository's first commit was made on",
    unborn: "the branch this new repository is on",
    "only-branch": "this repository's only branch",
    "kept-main": "where it landed before",
    unsure: "for now",
    none: "no branch found",
  };
  return `Orchid will land work on ${b.branch} (${why[b.source]}).`;
}

/**
 * What the owner should know about the base, once, at init and daemon start: for "kept-main",
 * that git names another branch (or can't tell) and how to switch. Undefined otherwise; a kept
 * answer carries neither, so it is said once.
 */
export function baseNotice(b: BaseBranch): string | undefined {
  if (b.source === "kept-main" && b.candidates) {
    return `Orchid keeps landing work on main, as it did before; git can't tell which branch is this repository's main line. To land work on another branch, set "merge": {"base": "<branch>"} in orchid.config.json.`;
  }
  if (b.source === "kept-main" && b.git) {
    return `Orchid keeps landing work on main, as it did before; git names ${b.git} as this repository's main line. To land work on ${b.git}, set "merge": {"base": "${b.git}"} in orchid.config.json.`;
  }
  return undefined;
}

/**
 * Why work can't land on the base branch as resolved, in one plain sentence that says what to
 * change, or undefined when it can. A branch the repository doesn't have, locally or as the
 * remote's copy, is a mismatch (an unborn HEAD on that branch is fine: the first commit makes it).
 * Not a git repository: undefined, other checks say so.
 */
export function baseBranchProblem(root: string, b: BaseBranch): string | undefined {
  const head = currentBranch(root);
  if (!head.ok) return undefined;
  const on = head.out?.startsWith("refs/heads/") ? head.out.slice("refs/heads/".length) : undefined;
  if (b.source === "unsure") {
    const list = (b.candidates ?? []).map((n) => (n === b.on ? `${n} (checked out)` : n));
    const shown = list.length > 12 ? `${list.slice(0, 12).join(", ")} and ${list.length - 12} more` : list.join(", ");
    return `Orchid can't tell which branch is this repository's main line, so it won't land work here yet.${shown ? ` Its branches: ${shown}.` : ""} Name the one work lands on in orchid.config.json as "merge": {"base": "<branch>"}, then start Orchid again.`;
  }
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
  const fetch = `If ${b.branch} is on ${b.remote}, fetch it first (git fetch ${b.remote}).`;
  return on
    ? `${where}, but this repository has no branch ${b.branch}; it is on ${on}. ${fetch} To land work on ${on}, ${fix} in orchid.config.json, then start Orchid again. Orchid never renames branches.`
    : `${where}, but this repository has no branch ${b.branch}. ${fetch} Or name an existing branch in orchid.config.json ("merge": {"base": "<name>"}), then start Orchid again.`;
}

/**
 * When the kept base is no longer what git says now (the remote's default branch changed, say),
 * one sentence that Orchid keeps the kept one and how to change it; else undefined. Orchid never
 * follows such a change on its own: a moved origin/HEAD is also how a ref could be pointed at
 * unmerged work (#89).
 */
export function baseMoved(root: string, b: BaseBranch): string | undefined {
  if (!isKeepable(b.source) || b.source === "kept-main") return undefined;
  const now = fromGit(root, b.remote);
  if (now.source === "none" || now.source === "unsure" || now.branch === b.branch) return undefined;
  return `${describeBase(now).replace("Orchid will land work on", "git now names")} Orchid keeps landing work on ${b.branch}, the branch it found first. To land work on ${now.branch}, set "merge": {"base": "${now.branch}"} in orchid.config.json.`;
}

/**
 * The release branch when the owner names none: main where it exists, locally or as the remote's
 * copy, as before #497 (an explicit merge.base never moved releases); else the base.
 */
export function releaseDefault(root: string, b: BaseBranch): string {
  const dirs = resolveGitDirs(root);
  const hasMain = mains.get(`${root}\0${b.remote}`, () => stampRefs(dirs, ["refs/heads", "refs/remotes"]), () => {
    if (branchExists(root, UNRESOLVED_BASE)) return true;
    const remoteMain = commitAt(root, `refs/remotes/${b.remote}/${UNRESOLVED_BASE}`);
    return remoteMain.ok && !!remoteMain.out;
  });
  return hasMain ? UNRESOLVED_BASE : b.branch;
}

// Whether main exists, kept while no ref file changed: loadConfig asks on every call.
const mains = new StampCache<boolean>("main branch exists");

/** The kept answer's shape, for tests and the watch. */
export type { KeptSource };
export const keptOf = (b: BaseBranch): KeptBase | undefined => (isKeepable(b.source) ? { branch: b.branch, source: b.source } : undefined);
