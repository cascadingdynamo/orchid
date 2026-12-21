import { withViaOrchid } from "../attribution/attribution.js";
import type { OrchidConfig } from "../config.js";
import type { PullRequestInfo, PullRequests } from "../forge/pulls.js";
import type { ForgeSetting } from "../forge/forge.js";
import { cleanupMerged, ledgerRecorder } from "../git/branches.js";
import { sameTree } from "../git/gate-read.js";
import type { CiSource } from "../github/ci.js";
import type { Ledger } from "../ledger/ledger.js";
import { baseOf, ciNotGreen, remoteOf, syncBase } from "../streams/merge.js";
import { verifiedBase } from "../authority/real-base.js";
import { shellGit, type Shell } from "../update/update.js";
import type { ReleaseConfig } from "./config.js";
import { scopeProblem } from "./scope.js";
import { settleProposal } from "./propose.js";
import { publishAdvice, type ReleasePublisher } from "./publisher.js";
import { inReleaseTree } from "./tree.js";
import { GIT_OUTPUT, LINE_BREAK } from "../text/lines.js";

/**
 * Releases where main is protected (issue #55, ADR #47): the version commit cannot be pushed to
 * main, so it lands the way everything else does. `orchid release` puts it on `release/<tag>`,
 * opens a PR and records a pending release in the ledger; the land loop merges that PR once its
 * required checks are green, then tags the release commit on main and pushes only the tag.
 */

export interface PendingRelease {
  tag: string;
  version: string;
  branch: string;
  base: string;
  /** The green commit the release was cut from. */
  from: string;
  pr: number;
  url: string;
  /** The release commit Orchid made: the only head it merges, and the commit it tags. */
  headSha: string;
  notes: string;
  prerelease: boolean;
  /** Set when a milestone proposal led to it, so the proposal is settled when it finishes. */
  milestone?: string;
  /** open: waiting on CI or the merge; merged: tag and publish left; then released or cancelled. */
  status: "open" | "merged" | "released" | "cancelled";
  /** The last line reported, so each state is reported once. */
  said?: string;
  at: string;
}

const KEY = "release.pending";

export function pendingReleases(ledger: Ledger): PendingRelease[] {
  try {
    return JSON.parse(ledger.getSetting(KEY) ?? "[]") as PendingRelease[];
  } catch {
    return [];
  }
}

function save(ledger: Ledger, list: PendingRelease[]): void {
  ledger.setSetting(KEY, JSON.stringify(list));
}

function inFlight(p: PendingRelease): boolean {
  return p.status === "open" || p.status === "merged";
}

/**
 * The entry for this release in a fresh read of the list. A tag is not an identity: a release
 * whose PR was closed and rerun leaves a cancelled entry with the same tag before the live one,
 * so entries are told apart by their PR, never by tag alone.
 */
export function pendingByPr(list: PendingRelease[], pr: number): PendingRelease | undefined {
  const mine = list.filter((x) => x.pr === pr);
  return mine.find(inFlight) ?? mine.at(-1);
}

/** The release whose PR is open or merged but not yet tagged: only one at a time. */
export function releaseInFlight(ledger: Ledger): PendingRelease | undefined {
  return pendingReleases(ledger).find(inFlight);
}

/** Why a new release may not start yet: one is still waiting on its PR. */
export function inFlightProblem(ledger: Ledger): string | undefined {
  const busy = releaseInFlight(ledger);
  return busy && `Release ${busy.tag} is still waiting on PR #${busy.pr} (${busy.url}); it is tagged once it merges. Close that PR to cancel it, then rerun.`;
}

/** A git step (a fetch, a push): whether it worked, and why not (#364: through the one checked shell git). */
function run(shell: Shell, cwd: string, args: string[]): { ok: boolean; err: string } {
  const r = shellGit(shell, args, cwd, { what: `git ${args.join(" ")}` });
  return { ok: r.ok, err: r.ok ? "" : r.detail || r.why };
}

function must(shell: Shell, cwd: string, args: string[]): string {
  const r = shellGit(shell, args, cwd, { what: `git ${args.join(" ")}` });
  if (!r.ok) throw new Error(r.why);
  return r.out.trim();
}

/**
 * Whether `git <args>` said yes (0) or its named no (`no`, with nothing on stderr). Any other end
 * throws: a git that failed is never "not an ancestor" or "no such tag" (#364).
 */
function yes(shell: Shell, cwd: string, args: string[], no = 1): { yes: boolean; out: string } {
  const r = shellGit(shell, args, cwd, { answers: [no], what: `git ${args.join(" ")}` });
  if (!r.ok) throw new Error(r.why);
  return { yes: r.status === 0, out: r.out.trim() };
}

export interface OpenReleasePr {
  root: string;
  roadmap?: string;
  shell: Shell;
  config: ReleaseConfig;
  plan: { tag: string; version: string; notes: string; prerelease: boolean; changelogSection?: string };
  pulls: PullRequests;
  ledger: Ledger;
  milestone?: string;
  /** Writes the version files and changelog into a checkout and returns the files it changed. */
  write: (dir: string) => string[];
  /** Runs release.checks in the tree the commit is made in; returns why the release stops, or undefined. */
  check?: (dir: string) => string | undefined;
  commitMessage: string;
  /** attribution.orchid: end the PR description and the release notes with "via Orchid". */
  viaOrchid?: boolean;
  /** The forge orchid.config.json names, for main's real head (src/authority/real-base.ts). */
  github?: { repo: string };
  forge?: ForgeSetting;
  now?: Date;
}

/**
 * Commit the release on `release/<tag>` from the green commit at HEAD, in a release tree
 * (src/release/tree.ts) where release.checks run first, so the main checkout stays untouched;
 * push that branch and open its PR. A PR already open from that branch (a run that stopped
 * before recording it) is taken over, not opened twice, but only when its head is the commit
 * Orchid would make: the same tree on the same parent.
 */
export async function openReleasePr(o: OpenReleasePr): Promise<PullRequestInfo & { headSha: string }> {
  const { root, shell, config, plan, pulls, ledger } = o;
  const busy = inFlightProblem(ledger);
  if (busy) throw new Error(busy);
  const branch = `release/${plan.tag}`;
  const base = config.branch;
  const from = must(shell, root, ["rev-parse", "HEAD"]);
  // The release is cut only from main as the forge has it (#89): HEAD must be its head or behind
  // it, and main here not past it, so a release PR never carries work that has not landed.
  const real = await verifiedBase(root, { github: o.github, forge: o.forge, merge: { base }, release: { remote: config.remote, branch: base } }, pulls, ledger);
  if ("problem" in real) throw new Error(real.problem);
  if (from !== real.sha && !yes(shell, root, ["merge-base", "--is-ancestor", from, real.sha]).yes) throw new Error(`HEAD is at ${from.slice(0, 7)}, which is not on the forge's ${base} (${real.sha.slice(0, 7)}). Release from ${base} as it is on the forge.`);
  const found = await pulls.find(branch);
  let pr: PullRequestInfo | undefined = found?.state === "open" && found.base === base && found.headSha ? found : undefined;
  // The release commit as Orchid makes it, the checks run on it. Whatever is already on the
  // branch is used only if it is that commit: the same tree on the same parent.
  const built = commitOnScratch(o, from);
  const problem = scopeProblem(o, plan.tag, from);
  if (problem) throw new Error(problem);
  let headSha = built;
  if (pr) {
    // An open PR left by a run that stopped before recording it is taken over, not opened twice.
    const differs = releaseDifference(o, branch, built, pr.headSha!, from);
    if (differs === UNFETCHED || differs === UNREAD) throw new Error(unreadable(o, branch, differs, `PR #${pr.number}'s head, ${pr.headSha!.slice(0, 7)}`));
    if (differs) throw new Error(`PR #${pr.number} from ${branch} can't be taken over: its head, ${pr.headSha!.slice(0, 7)}, ${differs}. Close the PR and delete the branch, then rerun.`);
    headSha = pr.headSha!;
  } else {
    // A list git can't give is not "no such branch": that would push over whatever is there.
    const tip = must(shell, root, ["ls-remote", config.remote, `refs/heads/${branch}`]).split(/\s/)[0];
    if (tip && tip !== built) {
      // Left by a run that pushed and stopped before opening the PR: the same release commit is
      // reused; anything else is not Orchid's to overwrite.
      const differs = releaseDifference(o, branch, built, tip, from);
      if (differs === UNFETCHED || differs === UNREAD) throw new Error(unreadable(o, branch, differs, `the branch's head, ${tip.slice(0, 7)}`));
      if (differs) throw new Error(`${config.remote} already has a branch ${branch} with no PR, and Orchid won't reuse it: the branch's head, ${tip.slice(0, 7)}, ${differs}. Delete the branch on the forge, then rerun.`);
      headSha = tip;
    } else if (!tip) {
      const pushed = run(shell, root, ["push", "-q", config.remote, `${built}:refs/heads/${branch}`]);
      if (!pushed.ok) throw new Error(`Could not push ${branch} to ${config.remote}: ${pushed.err.split(GIT_OUTPUT).at(-1)}`);
    }
    const body = withViaOrchid([`Release ${plan.tag}. Orchid merges this once the required checks are green, then tags the release commit on ${base} and publishes the release.`, (plan.changelogSection ?? plan.notes).trim()].join("\n\n"), { orchid: !!o.viaOrchid });
    pr = await pulls.create({ head: branch, base, title: `release: ${plan.tag}`, body });
  }
  const list = pendingReleases(ledger);
  list.push({ tag: plan.tag, version: plan.version, branch, base, from, pr: pr.number, url: pr.url, headSha, notes: withViaOrchid(plan.notes, { orchid: !!o.viaOrchid }), prerelease: plan.prerelease, milestone: o.milestone, status: "open", at: (o.now ?? new Date()).toISOString() });
  save(ledger, list);
  ledger.logEvent("release.pr_opened", { tag: plan.tag, pr: pr.number, url: pr.url, sha: headSha, milestone: o.milestone ?? null }, "supervisor");
  return { ...pr, headSha };
}

/** Orchid could not fetch the release branch to compare it. */
const UNFETCHED = Symbol("unfetched");
/** Orchid fetched the release branch but could not read the commit the PR or remote names. */
const UNREAD = Symbol("unread");

/** A comparison that could not be made: nothing is wrong with the branch yet, so nothing is to be deleted. */
function unreadable(o: OpenReleasePr, branch: string, why: typeof UNFETCHED | typeof UNREAD, what: string): string {
  const remote = o.config.remote;
  if (why === UNFETCHED) return `Orchid could not fetch ${branch} from ${remote} to compare ${what}, with the release commit it would make. Rerun once ${remote} is reachable.`;
  return `Orchid fetched ${branch} from ${remote} but could not read ${what}, to compare it with the release commit it would make. The branch may have moved since the head was read: rerun to compare again.`;
}

/**
 * How `candidate`, on the remote's `branch`, differs from the release commit `built` (the same
 * tree on `from` as its only parent), as a phrase that follows "its head, <sha>,"; undefined when
 * it is that commit; UNFETCHED when the branch could not be fetched, UNREAD when the commit could not be read. The
 * parent is checked before the tree: when main has moved on since the PR was opened, the tree
 * differs too, and the older base is the cause to name (#195).
 */
function releaseDifference(o: OpenReleasePr, branch: string, built: string, candidate: string, from: string): string | typeof UNFETCHED | typeof UNREAD | undefined {
  const { root, shell, config } = o;
  if (candidate === built) return undefined;
  const short = (sha: string) => sha.slice(0, 7);
  const base = config.branch;
  if (!run(shell, root, ["fetch", "-q", config.remote, `refs/heads/${branch}`]).ok) return UNFETCHED;
  const listed = shellGit(shell, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], root);
  if (!listed.ok) return UNREAD;
  const parents = shellGit(shell, ["rev-parse", `${candidate}^@`], root);
  if (!parents.ok) return UNREAD;
  const list = parents.out.split(GIT_OUTPUT).filter(Boolean);
  if (list.length !== 1) return `is a commit with ${list.length} parents; the release commit Orchid makes has one, ${base} at ${short(from)}`;
  const parent = list[0]!;
  if (parent !== from) {
    if (yes(shell, root, ["merge-base", "--is-ancestor", parent, from]).yes) return `is built on an older ${base} (${short(parent)}); ${base} has moved on to ${short(from)} since`;
    return `is built on ${short(parent)}, which is not on ${base} (${short(from)})`;
  }
  // By tree ids, never `git diff --quiet`: Orchid's diff skips submodule links, so a branch adding
  // one at .claude would compare equal and be merged unheld (#317).
  const same = sameTree(root, built, candidate);
  if (!same.ok) return UNREAD;
  if (!same.out) return `has different files from the release commit Orchid would make now on ${base} (${short(from)})`;
  return undefined;
}

function commitOnScratch(o: OpenReleasePr, from: string): string {
  const { root, shell } = o;
  return inReleaseTree({ shell, root, from, write: o.write }, (dir, changed) => {
    if (!changed.length) throw new Error("The release changes no files, so there is nothing to land through a PR.");
    const failed = o.check?.(dir);
    if (failed) throw new Error(failed);
    must(shell, dir, ["add", "--", ...changed]);
    must(shell, dir, ["commit", "-q", "-m", o.commitMessage]);
    return must(shell, dir, ["rev-parse", "HEAD"]);
  });
}

export interface CompleteEnv {
  ledger: Ledger;
  root: string;
  shell: Shell;
  config: OrchidConfig;
  pulls: PullRequests;
  ci: CiSource;
  publisher?: ReleasePublisher;
}

/**
 * Move each pending release on: merge its PR once the required checks are green on the release
 * commit, then tag that commit on main, push only the tag and publish. Safe to run every pass
 * and after a restart: each step is recorded and checks what is already done. Returns the lines
 * worth reporting, each state once.
 */
export async function completeReleases(env: CompleteEnv): Promise<string[]> {
  const out: string[] = [];
  for (const pr of pendingReleases(env.ledger).filter(inFlight).map((p) => p.pr)) {
    const list = pendingReleases(env.ledger);
    const p = pendingByPr(list, pr);
    if (!p || !inFlight(p)) continue;
    let line: string;
    try {
      line = await advance(env, p, () => save(env.ledger, list));
    } catch (err) {
      line = `Release ${p.tag} (PR #${p.pr}) stopped: ${(err as Error).message.split(LINE_BREAK)[0]} Orchid tries again on the next pass.`;
    }
    if (line !== p.said) {
      p.said = line;
      out.push(line);
    }
    save(env.ledger, list);
  }
  return out;
}

function pendingScope(env: CompleteEnv, p: PendingRelease, target: string): string | undefined {
  return scopeProblem({ root: env.root, config: env.config.release, roadmap: env.config.roadmap, ledger: env.ledger }, p.tag, target);
}

async function advance(env: CompleteEnv, p: PendingRelease, persist: () => void): Promise<string> {
  const { ledger, pulls } = env;
  if (p.status === "open") {
    const pr = await pulls.get(p.pr);
    if (!pr) return `Release ${p.tag} waits: PR #${p.pr} could not be read on the forge.`;
    if (!pr.merged && pr.state === "closed") {
      p.status = "cancelled";
      const line = `Release PR #${p.pr} for ${p.tag} was closed without merging, so ${p.tag} is cancelled. Run orchid release to start again.`;
      if (p.milestone) settleProposal(ledger, p.milestone, "failed", line);
      ledger.logEvent("release.cancelled", { tag: p.tag, pr: p.pr }, "supervisor");
      return line;
    }
    if (!pr.merged) {
      const real = await verifiedBase(env.root, env.config, pulls, ledger);
      if ("problem" in real) return `Release ${p.tag} waits: ${real.problem}`;
      if (pr.headSha !== p.headSha) return `Release ${p.tag} waits: PR #${p.pr} is at ${pr.headSha?.slice(0, 7) ?? "an unknown commit"}, not the release commit ${p.headSha.slice(0, 7)}. Orchid merges only the commit it made: close the PR and run orchid release again.`;
      const notGreen = await ciNotGreen({ pulls, ci: env.ci, config: env.config }, p.base, p.headSha);
      if (notGreen) return `Release ${p.tag} waits on PR #${p.pr}: CI on ${p.headSha.slice(0, 7)} is not green (${notGreen}).`;
      const problem = pendingScope(env, p, p.headSha);
      if (problem) return problem;
      // The owner's yes for the release (orchid release, or the milestone question) covers
      // merging it: no high-risk hold, and the forge merges only this exact commit.
      await pulls.merge(p.pr, p.headSha);
      ledger.logEvent("release.pr_merged", { tag: p.tag, pr: p.pr, sha: p.headSha }, "supervisor");
    }
    p.status = "merged";
    persist();
  }
  return tagAndPublish(env, p);
}

/**
 * The merged release commit as it is on main: itself after a merge or fast-forward, else the
 * commit the forge says its merge made (a squash). Matching trees instead could pick another
 * commit that happens to hold the same files.
 */
async function releaseCommitOnMain(env: CompleteEnv, p: PendingRelease, mainRef: string): Promise<string | undefined> {
  const { shell, root } = env;
  if (yes(shell, root, ["merge-base", "--is-ancestor", p.headSha, mainRef]).yes) return p.headSha;
  const merged = (await env.pulls.get(p.pr))?.mergeCommitSha;
  return merged && yes(shell, root, ["merge-base", "--is-ancestor", merged, mainRef]).yes ? merged : undefined;
}

async function tagAndPublish(env: CompleteEnv, p: PendingRelease): Promise<string> {
  const { shell, root, config, ledger } = env;
  // Only a merged release is tagged: a cancelled (or finished) one must never reach the tag.
  if (p.status !== "merged") throw new Error(`Release ${p.tag} (PR #${p.pr}) is ${p.status}, so it is not tagged.`);
  const remote = remoteOf(config);
  const base = baseOf(config);
  // The tag goes only on a commit on main as the forge has it (#89), never on what refs here say.
  const real = await verifiedBase(root, config, env.pulls, ledger);
  if ("problem" in real) return `Release ${p.tag} waits: ${real.problem}`;
  const target = await releaseCommitOnMain(env, p, real.sha);
  if (!target) return `Release ${p.tag}: PR #${p.pr} is merged, but its release commit is not on ${remote}/${base} yet. Orchid looks again on the next pass.`;
  const problem = pendingScope(env, p, target);
  if (problem) return problem;
  // 1: no such tag. A tag git can't read is not "none": the run stops before tagging over it.
  const existing = yes(shell, root, ["rev-parse", "-q", "--verify", `refs/tags/${p.tag}^{commit}`]).out;
  if (existing && existing !== target) throw new Error(`The tag ${p.tag} already exists at ${existing.slice(0, 7)}, not at the release commit ${target.slice(0, 7)}.`);
  if (!existing) must(shell, root, ["tag", "-a", p.tag, "-m", `Release ${p.tag}`, target]);
  const pushed = run(shell, root, ["push", "-q", remote, `refs/tags/${p.tag}`]);
  if (!pushed.ok) throw new Error(`${p.tag} is tagged at ${target.slice(0, 7)} here, but pushing the tag failed (${pushed.err.split(GIT_OUTPUT).at(-1)}).`);
  let url: string | undefined;
  let note = "";
  if (config.release.publish && env.publisher) {
    try {
      url = (await env.publisher.create({ tag: p.tag, name: p.tag, notes: p.notes, prerelease: p.prerelease, target })).url;
    } catch (err) {
      note = ` ${publishAdvice(p.tag, err)}`;
    }
  }
  p.status = "released";
  const line = `Released ${p.tag}: PR #${p.pr} merged, and ${p.tag} is tagged at ${target.slice(0, 7)} and pushed.${url ? ` ${url}` : ""}${note}`;
  if (p.milestone) settleProposal(ledger, p.milestone, "released", line);
  else ledger.logEvent("release.released", { tag: p.tag, pr: p.pr, note: line }, "supervisor");
  await syncBase(root, config, env.pulls, ledger);
  if (config.branches.cleanup) cleanupMerged({ root, remote, base }, p.branch, ledgerRecorder(ledger));
  return line;
}
