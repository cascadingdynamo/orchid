import { execRunner, type CliRunner } from "../forge/cli.js";
import { checkLane, laneFor } from "../streams/lane.js";
import type { Ledger, Task, TaskPatch } from "../ledger/ledger.js";
import { foundBy } from "../direction/record.js";
import { NEXT_RELEASE } from "../direction/goals.js";
import type { Severity } from "../ledger/schema.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * GitHub issues as the intake inbox's front door (design doc, "GitHub issues"). The
 * ledger stays the source of truth: Orchid copies issues into inbox tasks and writes
 * progress back as labels and comments. Agents never change the queue through issues.
 */

export interface Issue {
  number: number;
  title: string;
  state: "open" | "closed";
  /** Why it was closed: completed or not_planned. */
  stateReason?: string | null;
  labels: string[];
  milestone?: string | null;
  url?: string;
  body?: string;
  /** Who filed it (login); owner-filed issues are never dropped as not reproducible. */
  author?: string;
  /** REST id (for sub-issues) and GraphQL node id (for Projects). */
  id?: number;
  nodeId?: string;
}

/** One comment on an issue or pull request. */
export interface IssueComment {
  author: string;
  at: string;
  body: string;
}

export interface Milestone {
  number: number;
  title: string;
  state: "open" | "closed";
  description?: string;
}

export interface PullRequest {
  number: number;
  url: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  /** The commit the merge made on the base branch (a squash or merge commit), once merged. */
  mergeCommitSha?: string;
}

/** What the logged-in gh may do here, from `orchid github doctor`. */
export interface GitHubAccess {
  login: string | null;
  /** Classic token scopes; empty for fine-grained tokens and GitHub App logins, which list none. */
  scopes: string[];
  canWrite: boolean;
  hasIssues: boolean;
  /** Projects need the `project` scope (classic) or Projects permission. */
  projects: boolean | "unknown";
  problems: string[];
}

/** Whether a forge CLI's failure (gh, glab, tea) means the thing does not exist (HTTP 404), not that the forge can't be reached. */
export function isNotFound(err: unknown): boolean {
  return /\b404\b|Not Found/i.test(String((err as { stderr?: string })?.stderr ?? (err as Error)?.message ?? err));
}

/** IssueSource.get for every forge: not found is undefined; another failure throws when `strict`, else is undefined. */
export async function getIssue(fetch: () => Promise<Issue>, strict = false): Promise<Issue | undefined> {
  try {
    return await fetch();
  } catch (err) {
    if (strict && !isNotFound(err)) throw err;
    return undefined;
  }
}

export interface IssueSource {
  /** Issues carrying `label`, open and recently closed. */
  list(label: string): Promise<Issue[]>;
  addLabels(number: number, labels: string[]): Promise<void>;
  removeLabel(number: number, label: string): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  create(title: string, body: string, labels: string[], milestone?: number): Promise<Issue>;
  /**
   * One issue, or undefined when it does not exist. Any other failure is undefined too, unless
   * `strict`: then it throws, so a caller can tell "can't reach the forge" from "no such issue".
   */
  get(number: number, opts?: { strict?: boolean }): Promise<Issue | undefined>;
  /** Change an issue: close (with a reason) or reopen, retitle, rewrite the body, move it to a milestone. */
  update(number: number, patch: { state?: "open" | "closed"; stateReason?: "completed" | "not_planned"; title?: string; body?: string; milestone?: number | null }): Promise<void>;
  listMilestones(): Promise<Milestone[]>;
  createMilestone(title: string, description: string): Promise<Milestone>;
  /** Make `child` a sub-issue of `parent` (both issue numbers). */
  addSubIssue(parent: number, child: number): Promise<void>;
  /** The newest pull request from `branch`, if any. */
  findPullRequest(branch: string): Promise<PullRequest | undefined>;
  /** The last `limit` comments on an issue, oldest first. */
  comments(number: number, limit: number): Promise<IssueComment[]>;
  access(): Promise<GitHubAccess>;
}

/** GitHub and Gitea comment rows (Gitea copies GitHub's shape). */
export interface RawComment {
  user?: { login?: string } | null;
  created_at: string;
  body?: string | null;
}

export const fromRawComment = (c: RawComment): IssueComment => ({ author: c.user?.login ?? "unknown", at: c.created_at, body: c.body ?? "" });

/**
 * The last `limit` comments on GitHub issue or pull request `number` (they share the issues
 * endpoint), read page by page because GitHub lists them oldest first.
 */
export async function ghComments(api: (args: string[]) => Promise<string>, repo: string, number: number, limit: number): Promise<IssueComment[]> {
  const all: RawComment[] = [];
  for (let page = 1; page <= 10; page++) {
    const rows = JSON.parse(await api(["-X", "GET", `repos/${repo}/issues/${number}/comments`, "-f", "per_page=100", "-f", `page=${page}`])) as RawComment[];
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all.slice(-limit).map(fromRawComment);
}

export const QUEUED_LABEL = "orchid:queued";
/** On the issue of a task that is done but not on the default branch yet. */
export const WAITING_LABEL = "orchid:waiting-to-land";
/** Decision records filed with `orchid adr add`. */
export const ADR_LABEL = "adr";
/** The epic tracking issue of a roadmap phase (record.ts files them). */
export const EPIC_LABEL = "orchid:epic";
/**
 * Issues that record or group work rather than being work: decision records (`orchid adr add`
 * files them with the project's label too) and epics. The intake never makes tasks of them
 * (first self-run: ADR issues came back as tasks).
 */
export const NOT_TASK_LABELS: ReadonlySet<string> = new Set([ADR_LABEL, EPIC_LABEL, "epic"]);
/**
 * What an issue edited on GitHub may change on its task: never its stream (#317), which is set only
 * through assignStream (src/direction/record.ts). A guard test reads this list.
 */
type GithubTaskPatch = Pick<TaskPatch, "title" | "lane" | "severity" | "priority" | "milestone">;

const STATUS_LABELS: Partial<Record<Task["status"], string>> = { running: "orchid:running", blocked: "orchid:blocked" };

/** The `gh` CLI's REST access, through the forge helper (src/forge/cli.ts), which supplies the login. */
export class GhIssueSource implements IssueSource {
  constructor(
    private readonly repo: string,
    private readonly gh = "gh",
    private readonly run: CliRunner = execRunner,
  ) {}

  private api(args: string[]): Promise<string> {
    return this.run(this.gh, ["api", ...args]);
  }

  async list(label: string): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let page = 1; page <= 10; page++) {
      const raw = await this.api(["-X", "GET", `repos/${this.repo}/issues`, "-f", `labels=${label}`, "-f", "state=all", "-f", "per_page=100", "-f", `page=${page}`, "-f", "sort=updated"]);
      const rows = JSON.parse(raw) as RawIssue[];
      for (const r of rows) {
        if (r.pull_request) continue;
        out.push(fromRaw(r));
      }
      if (rows.length < 100) break;
    }
    return out;
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    await this.api(["-X", "POST", `repos/${this.repo}/issues/${number}/labels`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`])]);
  }

  async removeLabel(number: number, label: string): Promise<void> {
    try {
      await this.api(["-X", "DELETE", `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(label)}`]);
    } catch {
      // Not there; nothing to remove.
    }
  }

  async comment(number: number, body: string): Promise<void> {
    await this.api(["-X", "POST", `repos/${this.repo}/issues/${number}/comments`, "-f", `body=${body}`]);
  }

  async create(title: string, body: string, labels: string[], milestone?: number): Promise<Issue> {
    const raw = await this.api([
      "-X",
      "POST",
      `repos/${this.repo}/issues`,
      "-f",
      `title=${title}`,
      "-f",
      `body=${body}`,
      ...labels.flatMap((l) => ["-f", `labels[]=${l}`]),
      ...(milestone ? ["-F", `milestone=${milestone}`] : []),
    ]);
    const r = JSON.parse(raw) as { number: number; id: number; node_id: string; title: string; html_url: string };
    return { number: r.number, id: r.id, nodeId: r.node_id, title: r.title, state: "open", labels, url: r.html_url, body };
  }

  async get(number: number, opts: { strict?: boolean } = {}): Promise<Issue | undefined> {
    return getIssue(async () => fromRaw(JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}/issues/${number}`])) as RawIssue), opts.strict);
  }

  async update(number: number, patch: { state?: "open" | "closed"; stateReason?: "completed" | "not_planned"; title?: string; body?: string; milestone?: number | null }): Promise<void> {
    const args: string[] = [];
    if (patch.state) args.push("-f", `state=${patch.state}`);
    if (patch.stateReason) args.push("-f", `state_reason=${patch.stateReason}`);
    if (patch.title !== undefined) args.push("-f", `title=${patch.title}`);
    if (patch.body !== undefined) args.push("-f", `body=${patch.body}`);
    if (patch.milestone !== undefined) args.push(...(patch.milestone === null ? ["-F", "milestone=null"] : ["-F", `milestone=${patch.milestone}`]));
    if (args.length) await this.api(["-X", "PATCH", `repos/${this.repo}/issues/${number}`, ...args]);
  }

  async listMilestones(): Promise<Milestone[]> {
    const rows = JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}/milestones`, "-f", "state=all", "-f", "per_page=100"])) as Milestone[];
    return rows.map((m) => ({ number: m.number, title: m.title, state: m.state, description: m.description ?? undefined }));
  }

  async createMilestone(title: string, description: string): Promise<Milestone> {
    const m = JSON.parse(await this.api(["-X", "POST", `repos/${this.repo}/milestones`, "-f", `title=${title}`, "-f", `description=${description}`])) as Milestone;
    return { number: m.number, title: m.title, state: m.state };
  }

  async addSubIssue(parent: number, child: number): Promise<void> {
    const c = await this.get(child);
    if (!c?.id) throw new Error(`Issue #${child} not found`);
    try {
      await this.api(["-X", "POST", `repos/${this.repo}/issues/${parent}/sub_issues`, "-F", `sub_issue_id=${c.id}`]);
    } catch (err) {
      // Already a sub-issue of it: GitHub answers 422.
      if (!/422|already/i.test(String((err as Error).message))) throw err;
    }
  }

  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    const owner = this.repo.split("/")[0];
    const rows = JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}/pulls`, "-f", `head=${owner}:${branch}`, "-f", "state=all", "-f", "per_page=5"])) as {
      number: number;
      html_url: string;
      body: string | null;
      state: "open" | "closed";
      merged_at: string | null;
      merge_commit_sha?: string | null;
    }[];
    const r = rows[0];
    return r ? { number: r.number, url: r.html_url, body: r.body ?? "", state: r.state, merged: !!r.merged_at, ...(r.merged_at && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}) } : undefined;
  }

  comments(number: number, limit: number): Promise<IssueComment[]> {
    return ghComments((args) => this.api(args), this.repo, number, limit);
  }

  async access(): Promise<GitHubAccess> {
    const problems: string[] = [];
    let login: string | null = null;
    let scopes: string[] = [];
    try {
      const stdout = await this.run(this.gh, ["api", "-i", "user"]);
      const header = /^x-oauth-scopes:\s*(.*)$/im.exec(stdout)?.[1] ?? "";
      scopes = header.split(",").map((x) => x.trim()).filter(Boolean);
      login = /"login":\s*"([^"]+)"/.exec(stdout)?.[1] ?? null;
    } catch (err) {
      problems.push(`gh is not logged in or not installed (${(err as Error).message.split(LINE_BREAK)[0]}). Run: gh auth login`);
      return { login, scopes, canWrite: false, hasIssues: false, projects: false, problems };
    }
    let canWrite = false;
    let hasIssues = false;
    try {
      const repo = JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}`])) as { has_issues: boolean; permissions?: { push?: boolean; triage?: boolean } };
      canWrite = !!(repo.permissions?.push || repo.permissions?.triage);
      hasIssues = repo.has_issues;
      if (!canWrite) problems.push(`${login ?? "This login"} cannot write issues in ${this.repo}.`);
      if (!hasIssues) problems.push(`Issues are turned off in ${this.repo} (Settings → General → Features).`);
    } catch (err) {
      problems.push(`Cannot read ${this.repo}: ${(err as Error).message.split(LINE_BREAK)[0]}`);
    }
    const projects = scopes.length ? scopes.includes("project") : ("unknown" as const);
    if (projects === false) problems.push("No `project` scope, so the Projects board is off. Add it with: gh auth refresh -s project");
    return { login, scopes, canWrite, hasIssues, projects, problems };
  }
}

interface RawIssue {
  number: number;
  id: number;
  node_id: string;
  title: string;
  body?: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  labels: { name: string }[];
  milestone?: { title: string } | null;
  html_url: string;
  pull_request?: unknown;
  user?: { login?: string } | null;
}

function fromRaw(r: RawIssue): Issue {
  return {
    number: r.number,
    id: r.id,
    nodeId: r.node_id,
    title: r.title,
    body: r.body ?? "",
    state: r.state,
    stateReason: r.state_reason,
    labels: r.labels.map((l) => l.name),
    milestone: r.milestone?.title ?? null,
    url: r.html_url,
    author: r.user?.login ?? undefined,
  };
}

/** In-memory issues for tests. */
export class FakeIssueSource implements IssueSource {
  readonly issues = new Map<number, Issue>();
  /** Comments Orchid wrote, and any a test adds with an author. */
  readonly posted: { number: number; body: string; author?: string; at?: string }[] = [];
  private nextNumber = 1;

  add(issue: Partial<Issue> & { title: string }): Issue {
    const number = issue.number ?? this.nextNumber;
    const full: Issue = { number, nodeId: `I_${number}`, state: "open", labels: [], milestone: null, ...issue };
    this.nextNumber = Math.max(this.nextNumber, full.number + 1);
    this.issues.set(full.number, full);
    return full;
  }
  async list(label: string): Promise<Issue[]> {
    return [...this.issues.values()].filter((i) => i.labels.includes(label)).map((i) => ({ ...i, labels: [...i.labels] }));
  }
  async addLabels(number: number, labels: string[]): Promise<void> {
    const i = this.issues.get(number)!;
    for (const l of labels) if (!i.labels.includes(l)) i.labels.push(l);
  }
  async removeLabel(number: number, label: string): Promise<void> {
    const i = this.issues.get(number)!;
    i.labels = i.labels.filter((l) => l !== label);
  }
  async comment(number: number, body: string): Promise<void> {
    this.posted.push({ number, body });
  }
  async comments(number: number, limit: number): Promise<IssueComment[]> {
    return this.posted
      .filter((c) => c.number === number)
      .slice(-limit)
      .map((c) => ({ author: c.author ?? "orchid", at: c.at ?? "", body: c.body }));
  }
  async create(title: string, body: string, labels: string[], milestone?: number): Promise<Issue> {
    const m = milestone ? this.milestones.find((x) => x.number === milestone)?.title : undefined;
    return this.add({ title, body, labels: [...labels], milestone: m ?? null });
  }
  readonly milestones: Milestone[] = [];
  readonly subIssues: { parent: number; child: number }[] = [];
  readonly pulls = new Map<string, PullRequest>();
  readonly updates: { number: number; patch: Record<string, unknown> }[] = [];
  accessResult: GitHubAccess = { login: "owner", scopes: ["repo", "project"], canWrite: true, hasIssues: true, projects: true, problems: [] };
  async get(number: number): Promise<Issue | undefined> {
    const i = this.issues.get(number);
    return i ? { ...i, labels: [...i.labels] } : undefined;
  }
  async update(number: number, patch: { state?: "open" | "closed"; stateReason?: "completed" | "not_planned"; title?: string; body?: string; milestone?: number | null }): Promise<void> {
    const i = this.issues.get(number)!;
    this.updates.push({ number, patch });
    if (patch.state) i.state = patch.state;
    if (patch.stateReason) i.stateReason = patch.stateReason;
    if (patch.state === "open") i.stateReason = null;
    if (patch.title !== undefined) i.title = patch.title;
    if (patch.body !== undefined) i.body = patch.body;
    if (patch.milestone !== undefined) i.milestone = patch.milestone === null ? null : (this.milestones.find((m) => m.number === patch.milestone)?.title ?? null);
  }
  async listMilestones(): Promise<Milestone[]> {
    return this.milestones.map((m) => ({ ...m }));
  }
  async createMilestone(title: string, description: string): Promise<Milestone> {
    const m: Milestone = { number: this.milestones.length + 1, title, state: "open", description };
    this.milestones.push(m);
    return { ...m };
  }
  async addSubIssue(parent: number, child: number): Promise<void> {
    if (!this.subIssues.some((x) => x.parent === parent && x.child === child)) this.subIssues.push({ parent, child });
  }
  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    return this.pulls.get(branch);
  }
  async access(): Promise<GitHubAccess> {
    return this.accessResult;
  }
}

export interface SyncResult {
  added: string[];
  /** Tasks made from a decision record or an epic, dropped. */
  dropped: string[];
  promoted: string[];
  closed: string[];
  wroteBack: string[];
}

export const issueTaskId = (n: number) => `GH-${n}`;

const milestoneSource = (issue: number) => `github.milestoneSource:${issue}`;
export const usesLocalMilestone = (ledger: Ledger, issue: number) => ledger.getSetting(milestoneSource(issue)) === "local";

/** On older ledgers only Orchid's reserved inbox bucket is unambiguously local.
 * Once the forge has supplied a milestone, including one named like the bucket, it wins. */
function keepLocalMilestone(ledger: Ledger, task: Task, issue: Issue): boolean {
  const key = milestoneSource(issue.number);
  const source = ledger.getSetting(key);
  if (source === "forge") return false;
  if (source !== "local" && !ledger.getSetting(`github.created:${issue.number}`)) return false;
  const local = !issue.milestone && (source === "local" || (task.status === "inbox" && task.milestone === NEXT_RELEASE));
  if (!local || !source) ledger.setSetting(key, local ? "local" : "forge");
  return local;
}

/**
 * A `lane:<x>` label's lane and a `severity:<x>` label's severity. A lane no slot or pacing rule
 * knows (not built in, not in orchid.config.json's `lanes`) is no lane (#315): the task takes
 * laneFor's default instead, and `unknownLane` says what was dropped, for the log.
 */
function laneAndSeverity(labels: string[], lanes: Record<string, unknown>): { lane?: string; unknownLane?: string; severity?: Severity } {
  const named = labels.find((l) => l.startsWith("lane:"))?.slice(5);
  let lane: string | undefined;
  let unknownLane: string | undefined;
  if (named !== undefined) {
    try {
      lane = checkLane(named, lanes);
    } catch {
      unknownLane = named;
    }
  }
  const sev = labels.find((l) => l.startsWith("severity:"))?.slice(9);
  return { lane, unknownLane, severity: sev === "critical" || sev === "normal" || sev === "minor" ? sev : undefined };
}

/**
 * One sync pass: issues labelled `label` become inbox tasks; `orchid:queued` promotes them;
 * closed issues finish or drop their task; task progress goes back as a label and a comment.
 */
export async function syncIssues(ledger: Ledger, source: IssueSource, label: string, lanes: Record<string, unknown> = {}): Promise<SyncResult> {
  const result: SyncResult = { added: [], dropped: [], promoted: [], closed: [], wroteBack: [] };
  const issues = await source.list(label);
  for (const issue of issues) {
    const id = issueTaskId(issue.number);
    let task = ledger.getTask(id) ?? ledger.listTasks().find((t) => t.issue === issue.number);
    if (issue.labels.some((l) => NOT_TASK_LABELS.has(l))) {
      // One imported before this rule, not yet started: drop it, and mark the issue as Orchid's
      // to leave alone, so the record pass does not close a decision record as not planned.
      if (task && ["inbox", "planned", "ready"].includes(task.status)) {
        ledger.setSetting(`github.closed:${task.id}`, "not a task");
        ledger.updateTask(task.id, { status: "dropped" });
        ledger.logEvent("task.dropped_not_work", { task: task.id, issue: issue.number, labels: issue.labels }, "github");
        result.dropped.push(task.id);
      }
      continue;
    }
    const { lane, unknownLane, severity } = laneAndSeverity(issue.labels, lanes);
    // Logged once per issue and label, not on every pass.
    if (unknownLane !== undefined && ledger.getSetting(`github.lane_unknown:${issue.number}`) !== unknownLane) {
      ledger.setSetting(`github.lane_unknown:${issue.number}`, unknownLane);
      ledger.logEvent("task.lane_label_unknown", { issue: issue.number, label: `lane:${unknownLane}`.slice(0, 100) }, "github");
    }
    // The body and author, for the task's "Done when" lines, the close checklist and the verify step.
    if (issue.body !== undefined && ledger.getSetting(`github.body:${issue.number}`) !== issue.body) ledger.setSetting(`github.body:${issue.number}`, issue.body);
    if (issue.author && ledger.getSetting(`github.author:${issue.number}`) !== issue.author) ledger.setSetting(`github.author:${issue.number}`, issue.author);
    // The labels, for what kind of task it is (a bug is reproduced before it is planned).
    const labels = JSON.stringify(issue.labels);
    if (ledger.getSetting(`github.labels:${issue.number}`) !== labels) ledger.setSetting(`github.labels:${issue.number}`, labels);
    if (!task) {
      if (issue.state === "closed") continue;
      // A lane:<x> label decides; else an issue labelled bug, or titled as one, is fix work (#241).
      task = ledger.addTask({ id, title: issue.title, status: "inbox", issue: issue.number, lane: laneFor({ lane, labels: issue.labels, wording: [issue.title] }), severity, milestone: issue.milestone ?? undefined });
      const priority = priorityLabel(issue.labels);
      if (priority !== undefined) task = ledger.updateTask(task.id, { priority });
      result.added.push(id);
    } else {
      const patch: GithubTaskPatch = {};
      if (issue.state === "open") {
        if (task.title !== issue.title) patch.title = issue.title;
        if (lane && task.lane !== lane) patch.lane = lane;
        if (severity && task.severity !== severity) patch.severity = severity;
        const priority = priorityLabel(issue.labels);
        if (priority !== undefined && task.priority !== priority) patch.priority = priority;
      }
      if (issue.milestone !== undefined && !keepLocalMilestone(ledger, task, issue) && issue.milestone !== task.milestone) patch.milestone = issue.milestone;
      if (Object.keys(patch).length) {
        task = ledger.updateTask(task.id, patch);
        ledger.logEvent("task.edited_on_github", { task: task.id, issue: issue.number, fields: Object.keys(patch) }, "github");
      }
    }
    if (issue.state === "open" && task.status === "inbox" && issue.labels.includes(QUEUED_LABEL)) {
      task = ledger.updateTask(task.id, { status: "planned" });
      ledger.logEvent("task.promoted", { task: task.id, via: "github label" }, "github");
      result.promoted.push(task.id);
    }
    // An issue Orchid closed itself stays closed until the task reopens; then the record pass reopens it.
    if (issue.state === "closed" && task.status !== "done" && task.status !== "dropped" && !ledger.getSetting(`github.closed:${task.id}`)) {
      // A merged PR with "Closes #n" closes the issue as completed.
      const to = issue.stateReason === "not_planned" ? "dropped" : "done";
      task = ledger.updateTask(task.id, { status: to });
      ledger.logEvent("task.closed_on_github", { task: task.id, issue: issue.number, status: to }, "github");
      result.closed.push(task.id);
    }

    // Write back: one status label and one comment per change of status.
    const reported = ledger.getSetting(`github.status:${task.id}`);
    if (issue.state === "open" && reported !== task.status && ["running", "blocked", "verifying"].includes(task.status)) {
      const want = STATUS_LABELS[task.status];
      for (const l of Object.values(STATUS_LABELS)) if (l !== want && issue.labels.includes(l)) await source.removeLabel(issue.number, l);
      if (want && !issue.labels.includes(want)) await source.addLabels(issue.number, [want]);
      const stream = task.stream_id ? ` in stream ${task.stream_id}` : "";
      const text: Record<string, string> = {
        running: `Orchid started work on this${stream}.`,
        verifying: `The work${stream} is built and in review.`,
        blocked: `Orchid paused this${stream}: it is waiting on a question.`,
      };
      await source.comment(issue.number, text[task.status]!);
      ledger.setSetting(`github.status:${task.id}`, task.status);
      result.wroteBack.push(task.id);
    }
  }
  return result;
}

/** A `priority:<n>` label, if the issue has one. Higher runs first, as in the ledger. */
export function priorityLabel(labels: string[]): number | undefined {
  for (const l of labels) {
    const m = /^priority:(-?\d+)$/i.exec(l);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** Owner promotion of an agent-filed inbox item: it becomes a GitHub issue, already queued. */
export async function publishPromoted(ledger: Ledger, source: IssueSource, label: string, taskId: string): Promise<number | undefined> {
  const task = ledger.getTask(taskId);
  if (!task || task.issue) return task?.issue ?? undefined;
  const labels = [label, QUEUED_LABEL, `lane:${task.lane}`, ...(task.severity !== "normal" ? [`severity:${task.severity}`] : [])];
  const issue = await source.create(task.title, `Filed in Orchid as ${task.id}${task.parent ? ` (follow-up to ${task.parent})` : ""}.`, labels);
  ledger.updateTask(task.id, { issue: issue.number });
  markCreated(ledger, issue, task.id);
  return issue.number;
}

/**
 * Orchid filed this issue (as the owner's forge login), so its author says nothing about who
 * asked. Kept as who the task came from: "owner" for a task the owner added, else "orchid"
 * (issueAuthor in src/streams/verify.ts reads it).
 */
export function markCreated(ledger: Ledger, issue: Issue, taskId?: string): void {
  const by = taskId && foundBy(ledger, taskId) === "owner" ? "owner" : "orchid";
  ledger.setSetting(`github.created:${issue.number}`, by);
  if (taskId) ledger.setSetting(milestoneSource(issue.number), issue.milestone ? "forge" : "local");
}
