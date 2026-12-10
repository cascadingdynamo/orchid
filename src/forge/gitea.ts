import type { CheckRun, CiSource } from "../github/ci.js";
import { fromRawComment, getIssue, isNotFound, type GitHubAccess, type Issue, type IssueComment, type IssueSource, type Milestone, type PullRequest, type RawComment } from "../github/issues.js";
import type { ReleasePublisher } from "../release/publisher.js";
import { execRunner, firstLine, type CliRunner } from "./cli.js";
import { latestReviewers, NOT_READY_LABEL, type PullRequestInfo, type PullRequests } from "./pulls.js";

/**
 * Gitea and Forgejo (Codeberg included) through `tea api`. tea prefixes /api/v1/ and sends
 * -f/-F fields as a JSON body, so GET parameters go in the endpoint's query string. Labels are
 * set by id, so names are looked up (and made if missing). There are no sub-issues or Projects
 * board: epics list their tasks in a comment instead, and the board is off.
 */
class Tea {
  private labelIds?: Map<string, number>;
  constructor(
    readonly repo: string,
    readonly host: string | undefined,
    private readonly login: string | undefined,
    private readonly run: CliRunner,
    private readonly bin: string,
  ) {}

  async api(method: string, endpoint: string, fields: Record<string, string | number | boolean | number[] | null | undefined> = {}): Promise<unknown> {
    const args = ["api", "-X", method];
    if (this.login) args.push("--login", this.login);
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      if (typeof v === "string") args.push("-f", `${k}=${v}`);
      else args.push("-F", `${k}=${JSON.stringify(v)}`);
    }
    args.push(endpoint);
    const out = await this.run(this.bin, args);
    return out.trim() ? JSON.parse(out) : undefined;
  }

  r(rest = "") {
    return `repos/${this.repo}${rest}`;
  }

  /** The last `limit` comments on an issue or pull request (they share the endpoint), oldest first. */
  async comments(number: number, limit: number): Promise<IssueComment[]> {
    const all: RawComment[] = [];
    for (let page = 1; page <= 20; page++) {
      const rows = (await this.api("GET", this.r(`/issues/${number}/comments?limit=50&page=${page}`))) as RawComment[];
      all.push(...rows);
      if (rows.length < 50) break;
    }
    return all.slice(-limit).map(fromRawComment);
  }

  async labels(names: string[], make: boolean): Promise<number[]> {
    if (!this.labelIds || names.some((n) => !this.labelIds!.has(n))) {
      this.labelIds = new Map();
      for (let page = 1; page <= 10; page++) {
        const rows = (await this.api("GET", this.r(`/labels?limit=50&page=${page}`))) as { id: number; name: string }[];
        for (const l of rows) this.labelIds.set(l.name, l.id);
        if (rows.length < 50) break;
      }
    }
    const ids: number[] = [];
    for (const n of names) {
      let id = this.labelIds.get(n);
      if (id === undefined && make) {
        id = ((await this.api("POST", this.r("/labels"), { name: n, color: "#a855f7" })) as { id: number }).id;
        this.labelIds.set(n, id);
      }
      if (id !== undefined) ids.push(id);
    }
    return ids;
  }
}

interface RawTeaIssue {
  number: number;
  id: number;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  labels: { name: string }[] | null;
  milestone?: { title: string } | null;
  html_url: string;
  pull_request?: unknown;
}

const teaIssue = (r: RawTeaIssue): Issue => ({
  number: r.number,
  id: r.id,
  title: r.title,
  body: r.body ?? "",
  state: r.state,
  labels: (r.labels ?? []).map((l) => l.name),
  milestone: r.milestone?.title ?? null,
  url: r.html_url,
});

export interface TeaOptions {
  host?: string;
  /** tea's login name, when it has several. Default: tea's default login. */
  login?: string;
  run?: CliRunner;
  bin?: string;
}

const tea = (repo: string, o: TeaOptions) => new Tea(repo, o.host, o.login, o.run ?? execRunner, o.bin ?? "tea");

export class TeaIssueSource implements IssueSource {
  private readonly t: Tea;
  constructor(repo: string, options: TeaOptions = {}) {
    this.t = tea(repo, options);
  }

  comments(number: number, limit: number): Promise<IssueComment[]> {
    return this.t.comments(number, limit);
  }

  async list(label: string): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let page = 1; page <= 20; page++) {
      const rows = (await this.t.api("GET", this.t.r(`/issues?type=issues&state=all&labels=${encodeURIComponent(label)}&limit=50&page=${page}`))) as RawTeaIssue[];
      out.push(...rows.filter((r) => !r.pull_request).map(teaIssue));
      if (rows.length < 50) break;
    }
    return out;
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    await this.t.api("POST", this.t.r(`/issues/${number}/labels`), { labels: await this.t.labels(labels, true) });
  }

  async removeLabel(number: number, label: string): Promise<void> {
    const [id] = await this.t.labels([label], false);
    if (id === undefined) return;
    try {
      await this.t.api("DELETE", this.t.r(`/issues/${number}/labels/${id}`));
    } catch {
      // Not there; nothing to remove.
    }
  }

  async comment(number: number, body: string): Promise<void> {
    await this.t.api("POST", this.t.r(`/issues/${number}/comments`), { body });
  }

  async create(title: string, body: string, labels: string[], milestone?: number): Promise<Issue> {
    return teaIssue((await this.t.api("POST", this.t.r("/issues"), { title, body, labels: await this.t.labels(labels, true), milestone })) as RawTeaIssue);
  }

  async get(number: number, opts: { strict?: boolean } = {}): Promise<Issue | undefined> {
    return getIssue(async () => teaIssue((await this.t.api("GET", this.t.r(`/issues/${number}`))) as RawTeaIssue), opts.strict);
  }

  async update(number: number, patch: { state?: "open" | "closed"; stateReason?: "completed" | "not_planned"; title?: string; body?: string; milestone?: number | null }): Promise<void> {
    const fields = { state: patch.state, title: patch.title, body: patch.body, milestone: patch.milestone === null ? 0 : patch.milestone };
    if (Object.values(fields).some((v) => v !== undefined)) await this.t.api("PATCH", this.t.r(`/issues/${number}`), fields);
  }

  async listMilestones(): Promise<Milestone[]> {
    const rows = (await this.t.api("GET", this.t.r("/milestones?state=all&limit=50"))) as { id: number; title: string; state: "open" | "closed"; description?: string | null }[];
    return rows.map((m) => ({ number: m.id, title: m.title, state: m.state, description: m.description ?? undefined }));
  }

  async createMilestone(title: string, description: string): Promise<Milestone> {
    const m = (await this.t.api("POST", this.t.r("/milestones"), { title, description })) as { id: number; title: string };
    return { number: m.id, title: m.title, state: "open" };
  }

  /** No sub-issues: the epic gets a comment that links the task (Gitea shows the reference on both). */
  async addSubIssue(parent: number, child: number): Promise<void> {
    await this.comment(parent, `Task: #${child}`);
  }

  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    const rows = (await this.t.api("GET", this.t.r("/pulls?state=all&sort=recentupdate&limit=50"))) as { number: number; html_url: string; body: string | null; state: "open" | "closed"; merged: boolean; merge_commit_sha?: string | null; head: { ref: string } }[];
    const r = rows.find((p) => p.head?.ref === branch);
    return r ? { number: r.number, url: r.html_url, body: r.body ?? "", state: r.state, merged: !!r.merged, ...(r.merged && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}) } : undefined;
  }

  async access(): Promise<GitHubAccess> {
    const problems: string[] = [];
    let login: string | null = null;
    try {
      login = ((await this.t.api("GET", "user")) as { login: string }).login;
    } catch (err) {
      problems.push(`tea is not logged in or not installed (${firstLine(err)}). Run: tea login add${this.t.host ? ` --url https://${this.t.host}` : ""}`);
      return { login, scopes: [], canWrite: false, hasIssues: false, projects: false, problems };
    }
    let canWrite = false;
    let hasIssues = false;
    try {
      const repo = (await this.t.api("GET", this.t.r())) as { has_issues?: boolean; permissions?: { push?: boolean; admin?: boolean } };
      canWrite = !!(repo.permissions?.push || repo.permissions?.admin);
      hasIssues = repo.has_issues !== false;
      if (!canWrite) problems.push(`${login} cannot write issues in ${this.t.repo}.`);
      if (!hasIssues) problems.push(`Issues are turned off in ${this.t.repo}.`);
    } catch (err) {
      problems.push(`Cannot read ${this.t.repo}: ${firstLine(err)}`);
    }
    problems.push("Gitea and Forgejo have no sub-issues or Projects API, so epics list their tasks in comments and the board is off.");
    return { login, scopes: [], canWrite, hasIssues, projects: false, problems };
  }
}

const TEA_STATE: Record<string, [string, string | null]> = {
  pending: ["in_progress", null],
  success: ["completed", "success"],
  warning: ["completed", "neutral"],
  failure: ["completed", "failure"],
  error: ["completed", "failure"],
};

/**
 * The combined status (Gitea and Forgejo Actions report here), with each status's id and when it
 * was set: should the forge give more than one per context, latestPerCheck keeps the latest (#446).
 */
export class TeaCiSource implements CiSource {
  private readonly t: Tea;
  constructor(repo: string, options: TeaOptions = {}) {
    this.t = tea(repo, options);
  }

  async checkRuns(sha: string): Promise<CheckRun[]> {
    const body = (await this.t.api("GET", this.t.r(`/commits/${sha}/status?limit=50`))) as { statuses: { id?: number; context: string; status: string; target_url?: string | null; created_at?: string | null; updated_at?: string | null }[] | null };
    return (body.statuses ?? []).map((s) => {
      const [status, conclusion] = TEA_STATE[s.status] ?? ["queued", null];
      const at = s.updated_at || s.created_at;
      return { ...(s.id !== undefined ? { id: s.id } : {}), name: s.context, status, conclusion, url: s.target_url ?? undefined, ...(conclusion && at ? { completedAt: at } : {}) };
    });
  }
}

interface RawTeaPull {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  merged: boolean;
  merge_commit_sha?: string | null;
  labels?: { name: string }[] | null;
  head: { ref: string; sha?: string };
  base: { ref: string };
}

const teaPull = (r: RawTeaPull): PullRequestInfo => ({
  number: r.number,
  url: r.html_url,
  title: r.title,
  body: r.body ?? "",
  state: r.state,
  merged: !!r.merged,
  head: r.head.ref,
  base: r.base.ref,
  headSha: r.head.sha,
  ...(r.merged && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}),
  labels: r.labels?.map((l) => l.name),
});

export class TeaPullRequests implements PullRequests {
  private readonly t: Tea;
  constructor(repo: string, options: TeaOptions = {}) {
    this.t = tea(repo, options);
  }

  /**
   * The list API cannot filter by head branch, so it pages through, newest first, until it finds
   * one (only the first page missed an older open PR, and `stream pr` opened a duplicate).
   */
  async find(branch: string): Promise<PullRequestInfo | undefined> {
    for (let page = 1; page <= 40; page++) {
      const rows = (await this.t.api("GET", this.t.r(`/pulls?state=all&sort=recentupdate&limit=50&page=${page}`))) as RawTeaPull[];
      const r = rows.find((p) => p.head?.ref === branch);
      if (r) return teaPull(r);
      if (rows.length < 50) break;
    }
    return undefined;
  }

  async get(number: number): Promise<PullRequestInfo | undefined> {
    try {
      return teaPull((await this.t.api("GET", this.t.r(`/pulls/${number}`))) as RawTeaPull);
    } catch {
      return undefined;
    }
  }

  async create(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequestInfo> {
    return teaPull((await this.t.api("POST", this.t.r("/pulls"), { head: pr.head, base: pr.base, title: pr.title, body: pr.body })) as RawTeaPull);
  }

  async update(number: number, patch: { title?: string; body?: string }): Promise<void> {
    if (patch.title !== undefined || patch.body !== undefined) await this.t.api("PATCH", this.t.r(`/pulls/${number}`), { title: patch.title, body: patch.body });
  }

  async merge(number: number, sha: string): Promise<void> {
    await this.t.api("POST", this.t.r(`/pulls/${number}/merge`), { Do: "merge", head_commit_id: sha });
  }

  async changesRequested(number: number): Promise<string[]> {
    const rows = (await this.t.api("GET", this.t.r(`/pulls/${number}/reviews`))) as { user?: { login: string } | null; state: string; dismissed?: boolean; stale?: boolean }[];
    return latestReviewers(rows.filter((r) => !r.dismissed).map((r) => ({ who: r.user?.login ?? "someone", state: r.state })), "REQUEST_CHANGES", ["COMMENT", "PENDING", "REQUEST_REVIEW"]);
  }

  async requiredChecks(branch: string): Promise<string[] | undefined> {
    try {
      const p = (await this.t.api("GET", this.t.r(`/branch_protections/${encodeURIComponent(branch)}`))) as { enable_status_check?: boolean; status_check_contexts?: string[] | null };
      return p.enable_status_check && p.status_check_contexts?.length ? p.status_check_contexts : undefined;
    } catch {
      return undefined;
    }
  }

  comments(number: number, limit: number): Promise<IssueComment[]> {
    return this.t.comments(number, limit);
  }

  /** Labels by id: made the first time Orchid marks a PR not ready. Gitea Actions runs on `unlabeled`. */
  async setReadyToLand(number: number, ready: boolean): Promise<void> {
    const [id] = await this.t.labels([NOT_READY_LABEL], !ready);
    if (id === undefined) return;
    if (ready) {
      try {
        await this.t.api("DELETE", this.t.r(`/issues/${number}/labels/${id}`));
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    } else await this.t.api("POST", this.t.r(`/issues/${number}/labels`), { labels: [id] });
  }

  async branchHead(branch: string): Promise<string | undefined> {
    let r: { name?: string; commit?: { id?: string } } | undefined;
    try {
      r = (await this.t.api("GET", this.t.r(`/branches/${encodeURIComponent(branch)}`))) as typeof r;
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
    return r?.name === branch ? r.commit?.id : undefined;
  }
}

export class TeaReleasePublisher implements ReleasePublisher {
  private readonly t: Tea;
  constructor(repo: string, options: TeaOptions = {}) {
    this.t = tea(repo, options);
  }

  async create(r: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }> {
    const out = (await this.t.api("POST", this.t.r("/releases"), { tag_name: r.tag, target_commitish: r.target, name: r.name, body: r.notes, prerelease: r.prerelease })) as { html_url: string };
    return { url: out.html_url };
  }
}
