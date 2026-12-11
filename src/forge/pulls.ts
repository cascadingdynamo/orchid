import { latestPerCheck, WAITING, type CheckRun } from "../github/ci.js";
import { ghComments, type IssueComment } from "../github/issues.js";
import { execRunner, type CliRunner } from "./cli.js";

/**
 * Pull requests on the forge (merge requests on GitLab), for `orchid stream pr` and
 * `orchid stream merge`. Agents never run gh, glab or tea themselves; Orchid does, through
 * this interface, so a stream reaches main only as a PR with green CI (issue #45, ADR #46).
 */
export interface PullRequestInfo {
  number: number;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  /** The branch it comes from and the branch it goes into. */
  head: string;
  base: string;
  /** The commit at the PR's head, whose checks decide whether it may merge. */
  headSha?: string;
  /** The commit the merge made on the base branch (a squash or merge commit), once merged. */
  mergeCommitSha?: string;
  labels?: string[];
}

export interface PullRequests {
  /** The newest PR from `branch`, open or not. */
  find(branch: string): Promise<PullRequestInfo | undefined>;
  get(number: number): Promise<PullRequestInfo | undefined>;
  create(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestInfo>;
  update(number: number, patch: { title?: string; body?: string }): Promise<void>;
  /** Merge it, only if its head is still `sha` (a push after the checks would otherwise slip in). */
  merge(number: number, sha: string): Promise<void>;
  /** The checks branch protection requires on `branch`, or undefined when the forge won't say. */
  requiredChecks(branch: string): Promise<string[] | undefined>;
  /**
   * Who has asked for changes on the PR and not since approved: a review that is not clean.
   * `OPEN_THREADS` in the list means threads the project requires resolved are still open.
   */
  changesRequested(number: number): Promise<string[]>;
  /**
   * Of those, the reviewers the repository's owner let in (#428 review): only their requests may
   * become work Orchid starts by itself. Which reviewers count is each forge's (GitHub: WRITE_ACCESS
   * below). A forge that can't tell leaves it out, and then none do.
   */
  trustedChangesRequested?(number: number): Promise<string[]>;
  /** The last `limit` comments on the PR's conversation, oldest first. */
  comments(number: number, limit: number): Promise<IssueComment[]>;
  /**
   * The commit `branch` is at on the forge, asked of the forge's API: the one source of the base's
   * real head (src/authority/real-base.ts), never git config, a remote URL or refs/remotes.
   * Undefined when the forge has no such branch; throws when it cannot be read.
   */
  branchHead(branch: string): Promise<string | undefined>;
  /**
   * Mark whether the PR's head is ready to land (#339 P4): not ready puts NOT_READY_LABEL on it,
   * ready takes it off. The project's CI may read the label to hold its costly checks until the
   * head is ready; required checks still have to pass on the commit that lands. Optional: a forge
   * without it leaves the PR as it is.
   */
  setReadyToLand?(number: number, ready: boolean): Promise<void>;
}

/**
 * The label Orchid keeps on its own PR while the PR's head is going back for fixes
 * (src/streams/verify-stage.ts). Orchid's CI reads it in .github/ci-plan.json.
 */
export const NOT_READY_LABEL = "orchid: not ready to land";

interface RawGhPull {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha?: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
  labels?: { name: string }[];
}

const ghPull = (r: RawGhPull): PullRequestInfo => ({
  number: r.number,
  url: r.html_url,
  title: r.title,
  body: r.body ?? "",
  state: r.state,
  merged: !!r.merged_at,
  head: r.head.ref,
  base: r.base.ref,
  headSha: r.head.sha,
  ...(r.merged_at && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}),
  labels: r.labels?.map((l) => l.name),
});

/** GitHub through `gh api`. */
export class GhPullRequests implements PullRequests {
  constructor(
    private readonly repo: string,
    private readonly run: CliRunner = execRunner,
    private readonly bin = "gh",
  ) {}

  private async api(args: string[]): Promise<unknown> {
    const out = await this.run(this.bin, ["api", ...args]);
    return out.trim() ? JSON.parse(out) : undefined;
  }

  async find(branch: string): Promise<PullRequestInfo | undefined> {
    const owner = this.repo.split("/")[0];
    const rows = (await this.api(["-X", "GET", `repos/${this.repo}/pulls`, "-f", `head=${owner}:${branch}`, "-f", "state=all", "-f", "per_page=5"])) as RawGhPull[];
    return rows[0] ? ghPull(rows[0]) : undefined;
  }

  async get(number: number): Promise<PullRequestInfo | undefined> {
    try {
      return ghPull((await this.api(["-X", "GET", `repos/${this.repo}/pulls/${number}`])) as RawGhPull);
    } catch {
      return undefined;
    }
  }

  async create(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestInfo> {
    return ghPull((await this.api(["-X", "POST", `repos/${this.repo}/pulls`, "-f", `head=${pr.head}`, "-f", `base=${pr.base}`, "-f", `title=${pr.title}`, "-f", `body=${pr.body}`])) as RawGhPull);
  }

  async update(number: number, patch: { title?: string; body?: string }): Promise<void> {
    const args: string[] = [];
    if (patch.title !== undefined) args.push("-f", `title=${patch.title}`);
    if (patch.body !== undefined) args.push("-f", `body=${patch.body}`);
    if (args.length) await this.api(["-X", "PATCH", `repos/${this.repo}/pulls/${number}`, ...args]);
  }

  async merge(number: number, sha: string): Promise<void> {
    await this.api(["-X", "PUT", `repos/${this.repo}/pulls/${number}/merge`, "-f", `sha=${sha}`, "-f", "merge_method=merge"]);
  }

  async changesRequested(number: number): Promise<string[]> {
    const rows = (await this.api(["-X", "GET", `repos/${this.repo}/pulls/${number}/reviews`, "-f", "per_page=100"])) as { user: { login: string } | null; state: string }[];
    return latestReviewers(rows.map((r) => ({ who: r.user?.login ?? "someone", state: r.state })), "CHANGES_REQUESTED", ["COMMENTED", "PENDING"]);
  }

  async trustedChangesRequested(number: number): Promise<string[]> {
    const rows = (await this.api(["-X", "GET", `repos/${this.repo}/pulls/${number}/reviews`, "-f", "per_page=100"])) as { user: { login: string } | null; state: string; author_association?: string }[];
    return latestReviewers(rows.filter((r) => r.user && WRITE_ACCESS.has(r.author_association ?? "")).map((r) => ({ who: r.user!.login, state: r.state })), "CHANGES_REQUESTED", ["COMMENTED", "PENDING"]);
  }

  async requiredChecks(branch: string): Promise<string[] | undefined> {
    try {
      const r = (await this.api(["-X", "GET", `repos/${this.repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`])) as { contexts?: string[]; checks?: { context: string }[] };
      const names = [...(r.contexts ?? []), ...(r.checks ?? []).map((c) => c.context)];
      return names.length ? [...new Set(names)] : undefined;
    } catch {
      // Not protected, or this login may not read protection: the config's list stands in.
      return undefined;
    }
  }

  async branchHead(branch: string): Promise<string | undefined> {
    let r: { object?: { sha?: string; type?: string } } | undefined;
    try {
      r = (await this.api(["-X", "GET", `repos/${this.repo}/git/ref/heads/${branch}`])) as typeof r;
    } catch (err) {
      if (/HTTP 404|Not Found/i.test(String((err as { stderr?: string }).stderr ?? (err as Error).message))) return undefined;
      throw err;
    }
    // A prefix match returns a list: only the exact ref counts.
    return !Array.isArray(r) && r?.object?.type === "commit" ? r.object.sha : undefined;
  }

  comments(number: number, limit: number): Promise<IssueComment[]> {
    return ghComments((args) => this.run(this.bin, ["api", ...args]), this.repo, number, limit);
  }

  async setReadyToLand(number: number, ready: boolean): Promise<void> {
    if (!ready) {
      // GitHub makes the label the first time it is used.
      await this.api(["-X", "POST", `repos/${this.repo}/issues/${number}/labels`, "-f", `labels[]=${NOT_READY_LABEL}`]);
      return;
    }
    try {
      await this.api(["-X", "DELETE", `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(NOT_READY_LABEL)}`]);
    } catch (err) {
      // Not on the PR: it is ready already.
      if (!/HTTP 404|Not Found|Label does not exist/i.test(String((err as { stderr?: string }).stderr ?? (err as Error).message))) throw err;
    }
  }
}

/** In-memory PRs for tests. `merge` marks the PR merged and calls `onMerge`, if set. */
export class FakePullRequests implements PullRequests {
  readonly prs: PullRequestInfo[] = [];
  readonly calls: string[] = [];
  /** What branch protection requires, by branch. */
  readonly protection = new Map<string, string[]>();
  /** Comments per PR number, oldest first. */
  readonly conversation = new Map<number, IssueComment[]>();
  /** The head commit each branch's PR reports; default: whatever `headOf` returns. */
  headOf: (branch: string) => string | undefined = () => undefined;
  onMerge?: (pr: PullRequestInfo) => void;

  async find(branch: string): Promise<PullRequestInfo | undefined> {
    this.calls.push(`find ${branch}`);
    const pr = [...this.prs].reverse().find((p) => p.head === branch);
    return pr ? this.fresh(pr) : undefined;
  }
  async get(number: number): Promise<PullRequestInfo | undefined> {
    this.calls.push(`get ${number}`);
    const pr = this.prs.find((p) => p.number === number);
    return pr ? this.fresh(pr) : undefined;
  }
  async create(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestInfo> {
    this.calls.push(`create ${pr.head}`);
    const number = 100 + this.prs.length;
    const full: PullRequestInfo = { ...pr, number, url: `https://forge.test/pr/${number}`, state: "open", merged: false };
    this.prs.push(full);
    return this.fresh(full);
  }
  async update(number: number, patch: { title?: string; body?: string }): Promise<void> {
    this.calls.push(`update ${number}`);
    const pr = this.prs.find((p) => p.number === number);
    if (!pr) throw new Error(`No PR #${number}`);
    Object.assign(pr, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
  }
  async merge(number: number, sha: string): Promise<void> {
    this.calls.push(`merge ${number} ${sha}`);
    const pr = this.prs.find((p) => p.number === number);
    if (!pr) throw new Error(`No PR #${number}`);
    if (this.fresh(pr).headSha !== sha) throw new Error(`Head of #${number} moved`);
    pr.merged = true;
    pr.state = "closed";
    pr.headSha = sha;
    pr.mergeCommitSha ??= sha;
    this.onMerge?.({ ...pr });
  }
  async requiredChecks(branch: string): Promise<string[] | undefined> {
    return this.protection.get(branch);
  }
  /** Reviewers asking for changes, by PR number. */
  readonly reviews = new Map<number, string[]>();
  async changesRequested(number: number): Promise<string[]> {
    return this.reviews.get(number) ?? [];
  }
  /** Reviewers without write access to the repository; everyone else has it. */
  readonly outsiders = new Set<string>();
  async trustedChangesRequested(number: number): Promise<string[]> {
    return (this.reviews.get(number) ?? []).filter((r) => !this.outsiders.has(r));
  }
  async comments(number: number, limit: number): Promise<IssueComment[]> {
    return (this.conversation.get(number) ?? []).slice(-limit);
  }
  /** The forge's branch heads: `headOf`, which a test points at its bare remote. */
  async branchHead(branch: string): Promise<string | undefined> {
    this.calls.push(`head ${branch}`);
    return this.headOf(branch);
  }
  async setReadyToLand(number: number, ready: boolean): Promise<void> {
    this.calls.push(`ready ${number} ${ready}`);
    const pr = this.prs.find((p) => p.number === number);
    if (!pr) throw new Error(`No PR #${number}`);
    const others = (pr.labels ?? []).filter((l) => l !== NOT_READY_LABEL);
    pr.labels = ready ? others : [...others, NOT_READY_LABEL];
  }
  /** An open PR follows its branch; a merged or closed one keeps the head it had. */
  private fresh(pr: PullRequestInfo): PullRequestInfo {
    return { ...pr, headSha: pr.state === "open" ? (this.headOf(pr.head) ?? pr.headSha) : pr.headSha };
  }
}

/** In `changesRequested`: review threads the project requires resolved are still open (GitLab). */
export const OPEN_THREADS = "open review threads";

/**
 * The reviewers whose latest say is `blocking`. Only a review that decides (approve, request
 * changes, dismiss) replaces an earlier one; a comment does not.
 */
/**
 * The GitHub `author_association` values Orchid trusts with a change request (#428 review):
 * - OWNER: the repository's owner;
 * - MEMBER: any member of the organization that owns it, whatever their permission;
 * - COLLABORATOR: anyone invited to the repository, at any permission level, read included.
 * This is not "write access". On a user-owned repository it is enough: MEMBER never appears, and a
 * collaborator is someone the owner invited by name, so a stranger's review never becomes work. On
 * an organization's repository it is wider than write access; #470 confirms the permission there
 * (`repos/{repo}/collaborators/{login}/permission`).
 */
const WRITE_ACCESS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function latestReviewers(reviews: { who: string; state: string }[], blocking: string, ignore: string[]): string[] {
  const last = new Map<string, string>();
  for (const r of reviews) if (!ignore.includes(r.state)) last.set(r.who, r.state);
  return [...last].filter(([, state]) => state === blocking).map(([who]) => who);
}

/** A push the forge refused because the branch is protected: expected for main, never retried. */
export function protectedRejection(text: string): boolean {
  return /protected branch|GH006|GH013|repository rule|must be made through a pull request|pre-receive hook declined|not allowed to push/i.test(text);
}

const PASSING = new Set(["success", "neutral", "skipped"]);

export interface ChecksState {
  green: boolean;
  passed: string[];
  failed: string[];
  /** Checks with a run in progress. Each field reads only the latest result of a check (#446). */
  pending: string[];
  /** Checks whose latest run waits for a CI runner (none in progress yet). */
  queued: string[];
  /** Required checks that have not reported on the commit at all. */
  missing: string[];
  /** Required checks whose latest result is a skip: no evidence that they ran (#339). */
  skipped: string[];
  /**
   * Checks whose latest run was cancelled before any step started (#260): no runner took the job.
   * That is runner capacity, not a result, so they are neither failed nor passed.
   */
  noRunner: string[];
  /**
   * The exact jobs to rerun for `noRunner`: the check's own latest job, or for a joined check
   * (#527) the latest jobs of its parts no runner took, all from the run that decides the check.
   * Rerunning a part starts the joined job again as its dependent; rerunning the joined job alone
   * would not start its parts, and rerunning a superseded run's jobs could cancel the current run.
   */
  noRunnerJobs: CheckRun[];
}

/** A part of a joined check (#525): `<check> · part i of n`. */
const partOf = (name: string, check: string): { i: number; n: number } | undefined => {
  const prefix = `${check} · part `;
  if (!name.startsWith(prefix)) return undefined;
  const m = /^(\d+) of (\d+)$/.exec(name.slice(prefix.length));
  return m ? { i: Number(m[1]), n: Number(m[2]) } : { i: 0, n: 0 };
};

/**
 * The jobs of joined check `name`'s parts no runner took (#527), when that is all that kept it
 * from passing: a job that joins the parts of a split platform fails when any part did not pass,
 * so its own failure says nothing about why. `latest` is one result per check name, the latest
 * (latestPerCheck, the one rule for which result is newest). The joined check's latest result
 * decides, and only parts whose latest result is in that same CI run count (matched by the forge's
 * run id, never by name alone): a superseded run on the same commit never explains away or rescues
 * anything. The parts must be all there, as many as their names say; each part's latest result must
 * have finished and either passed or never started (CheckRun.started === false). One part that
 * really failed, or started and was cancelled, or a part missing, makes the check failed. Undefined then.
 */
function partsNoRunner(joined: CheckRun, latest: Iterable<CheckRun>, passing: (r: CheckRun) => boolean): CheckRun[] | undefined {
  if (joined.runId === undefined) return undefined;
  let count: number | undefined;
  const seen = new Set<number>();
  const stuck: CheckRun[] = [];
  for (const r of latest) {
    const p = partOf(r.name, joined.name);
    if (!p) continue;
    // A part name that does not parse, parts that disagree on how many there are, or a part whose
    // latest result is in another run: not a split of this run that Orchid can read.
    if (!p.n || p.i < 1 || p.i > p.n || (count !== undefined && count !== p.n) || r.runId !== joined.runId) return undefined;
    count = p.n;
    seen.add(p.i);
    if (r.status !== "completed") return undefined;
    if (passing(r)) continue;
    if (!neverRan(r)) return undefined;
    stuck.push(r);
  }
  if (count === undefined || seen.size !== count) return undefined;
  return stuck.length ? stuck : undefined;
}

/** A run cancelled before any of its steps started, as the forge's step data says (never a guess). */
export const neverRan = (r: CheckRun) => r.status === "completed" && r.conclusion === "cancelled" && r.started === false;

/**
 * Whether a commit's checks allow it into main. Only the latest result of each check name counts
 * (#446, latestPerCheck): a rerun that passed after a failure passes, and a rerun that failed after
 * a pass fails. With a required list, each named check must have passed and others are ignored;
 * without one, every check that ran must pass, and at least one must have run. A required check
 * whose latest result is a skip has not passed (#339): CI that holds costly checks for a landing
 * candidate must leave them out, never skip them, and a skip is never evidence that the check ran
 * on the commit that lands.
 */
export function checksState(runs: CheckRun[], required?: string[]): ChecksState {
  const byName = new Map(latestPerCheck(runs).map((r) => [r.name, r]));
  const names = required?.length ? required : [...byName.keys()];
  const s: ChecksState = { green: false, passed: [], failed: [], pending: [], queued: [], missing: [], skipped: [], noRunner: [], noRunnerJobs: [] };
  const passing = (r: CheckRun) => PASSING.has(r.conclusion ?? "") && !(required?.length && r.conclusion === "skipped");
  for (const name of names) {
    const r = byName.get(name);
    if (!r) s.missing.push(name);
    else if (r.status !== "completed") (WAITING.has(r.status) ? s.queued : s.pending).push(name);
    else if (r.conclusion === "skipped" && required?.length) s.skipped.push(name);
    else if (passing(r)) s.passed.push(name);
    // A run that started and was then cancelled or timed out is a real result: only a latest run
    // that never started a step is capacity (#260).
    else if (neverRan(r)) {
      s.noRunner.push(name);
      s.noRunnerJobs.push(r);
    } else {
      // A joined check (#525) fails when a part no runner took: that is capacity too, rerun through its parts (#527).
      const parts = partsNoRunner(r, byName.values(), passing);
      if (parts) {
        s.noRunner.push(name);
        s.noRunnerJobs.push(...parts);
      } else s.failed.push(name);
    }
  }
  s.green = names.length > 0 && s.passed.length === names.length;
  return s;
}

/** "failed: a, b; still running: c; waiting for a CI runner: d; not reported: e; no runner took: f", for refusals. */
export function describeChecks(s: ChecksState): string {
  const parts = [
    s.failed.length ? `failed: ${s.failed.join(", ")}` : "",
    s.pending.length ? `still running: ${s.pending.join(", ")}` : "",
    s.queued.length ? `waiting for a CI runner: ${s.queued.join(", ")}` : "",
    s.missing.length ? `not reported: ${s.missing.join(", ")}` : "",
    s.noRunner.length ? `no runner took: ${s.noRunner.join(", ")}` : "",
    s.skipped.length ? `skipped, which is not a pass: ${s.skipped.join(", ")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : "no checks ran";
}
