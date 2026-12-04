import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Ledger, Task } from "../ledger/ledger.js";
import type { Severity } from "../ledger/schema.js";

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
}

export interface IssueSource {
  /** Issues carrying `label`, open and recently closed. */
  list(label: string): Promise<Issue[]>;
  addLabels(number: number, labels: string[]): Promise<void>;
  removeLabel(number: number, label: string): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  create(title: string, body: string, labels: string[]): Promise<Issue>;
}

export const QUEUED_LABEL = "orchid:queued";
const STATUS_LABELS: Partial<Record<Task["status"], string>> = { running: "orchid:running", blocked: "orchid:blocked" };

/** The `gh` CLI's REST access. `gh` handles the login, so Orchid stores no GitHub token. */
export class GhIssueSource implements IssueSource {
  private readonly run = promisify(execFile);
  constructor(private readonly repo: string, private readonly gh = "gh") {}

  private async api(args: string[]): Promise<string> {
    const { stdout } = await this.run(this.gh, ["api", ...args], { maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  }

  async list(label: string): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let page = 1; page <= 10; page++) {
      const raw = await this.api(["-X", "GET", `repos/${this.repo}/issues`, "-f", `labels=${label}`, "-f", "state=all", "-f", "per_page=100", "-f", `page=${page}`, "-f", "sort=updated"]);
      const rows = JSON.parse(raw) as {
        number: number;
        title: string;
        state: "open" | "closed";
        state_reason?: string | null;
        labels: { name: string }[];
        milestone?: { title: string } | null;
        html_url: string;
        pull_request?: unknown;
      }[];
      for (const r of rows) {
        if (r.pull_request) continue;
        out.push({ number: r.number, title: r.title, state: r.state, stateReason: r.state_reason, labels: r.labels.map((l) => l.name), milestone: r.milestone?.title ?? null, url: r.html_url });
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

  async create(title: string, body: string, labels: string[]): Promise<Issue> {
    const raw = await this.api(["-X", "POST", `repos/${this.repo}/issues`, "-f", `title=${title}`, "-f", `body=${body}`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`])]);
    const r = JSON.parse(raw) as { number: number; title: string; html_url: string };
    return { number: r.number, title: r.title, state: "open", labels, url: r.html_url };
  }
}

/** In-memory issues for tests. */
export class FakeIssueSource implements IssueSource {
  readonly issues = new Map<number, Issue>();
  readonly comments: { number: number; body: string }[] = [];
  private nextNumber = 1;

  add(issue: Partial<Issue> & { title: string }): Issue {
    const full: Issue = { number: this.nextNumber++, state: "open", labels: [], milestone: null, ...issue };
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
    this.comments.push({ number, body });
  }
  async create(title: string, body: string, labels: string[]): Promise<Issue> {
    void body;
    return this.add({ title, labels: [...labels] });
  }
}

export interface SyncResult {
  added: string[];
  promoted: string[];
  closed: string[];
  wroteBack: string[];
}

export const issueTaskId = (n: number) => `GH-${n}`;

function laneAndSeverity(labels: string[]): { lane?: string; severity?: Severity } {
  const lane = labels.find((l) => l.startsWith("lane:"))?.slice(5);
  const sev = labels.find((l) => l.startsWith("severity:"))?.slice(9);
  return { lane, severity: sev === "critical" || sev === "normal" || sev === "minor" ? sev : undefined };
}

/**
 * One sync pass: issues labelled `label` become inbox tasks; `orchid:queued` promotes them;
 * closed issues finish or drop their task; task progress goes back as a label and a comment.
 */
export async function syncIssues(ledger: Ledger, source: IssueSource, label: string): Promise<SyncResult> {
  const result: SyncResult = { added: [], promoted: [], closed: [], wroteBack: [] };
  const issues = await source.list(label);
  for (const issue of issues) {
    const id = issueTaskId(issue.number);
    let task = ledger.getTask(id) ?? ledger.listTasks().find((t) => t.issue === issue.number);
    const { lane, severity } = laneAndSeverity(issue.labels);
    if (!task) {
      if (issue.state === "closed") continue;
      task = ledger.addTask({ id, title: issue.title, status: "inbox", issue: issue.number, lane, severity, milestone: issue.milestone ?? undefined });
      result.added.push(id);
    } else if (issue.state === "open") {
      const patch: Partial<Task> = {};
      if (task.title !== issue.title) patch.title = issue.title;
      if (lane && task.lane !== lane) patch.lane = lane;
      if (severity && task.severity !== severity) patch.severity = severity;
      if (Object.keys(patch).length) task = ledger.updateTask(task.id, patch);
    }
    if (issue.state === "open" && task.status === "inbox" && issue.labels.includes(QUEUED_LABEL)) {
      task = ledger.updateTask(task.id, { status: "planned" });
      ledger.logEvent("task.promoted", { task: task.id, via: "github label" }, "github");
      result.promoted.push(task.id);
    }
    if (issue.state === "closed" && task.status !== "done" && task.status !== "dropped") {
      // A merged PR with "Closes #n" closes the issue as completed.
      const to = issue.stateReason === "not_planned" ? "dropped" : "done";
      task = ledger.updateTask(task.id, { status: to });
      ledger.logEvent("task.closed_on_github", { task: task.id, issue: issue.number, status: to }, "github");
      result.closed.push(task.id);
    }

    // Write back: one status label and one comment per change of status.
    const reported = ledger.getSetting(`github.status:${task.id}`);
    if (issue.state === "open" && reported !== task.status && ["running", "blocked", "done", "verifying"].includes(task.status)) {
      const want = STATUS_LABELS[task.status];
      for (const l of Object.values(STATUS_LABELS)) if (l !== want && issue.labels.includes(l)) await source.removeLabel(issue.number, l);
      if (want && !issue.labels.includes(want)) await source.addLabels(issue.number, [want]);
      const stream = task.stream_id ? ` in stream ${task.stream_id}` : "";
      const text: Record<string, string> = {
        running: `Orchid started work on this${stream}.`,
        verifying: `The work${stream} is finished and being verified.`,
        blocked: `Orchid paused this${stream}: it is waiting on a question.`,
        done: `Orchid finished this${stream}; its tests passed on the final commit.`,
      };
      await source.comment(issue.number, text[task.status]!);
      ledger.setSetting(`github.status:${task.id}`, task.status);
      result.wroteBack.push(task.id);
    }
  }
  return result;
}

/** Owner promotion of an agent-filed inbox item: it becomes a GitHub issue, already queued. */
export async function publishPromoted(ledger: Ledger, source: IssueSource, label: string, taskId: string): Promise<number | undefined> {
  const task = ledger.getTask(taskId);
  if (!task || task.issue) return task?.issue ?? undefined;
  const labels = [label, QUEUED_LABEL, `lane:${task.lane}`, ...(task.severity !== "normal" ? [`severity:${task.severity}`] : [])];
  const issue = await source.create(task.title, `Filed in Orchid as ${task.id}${task.parent ? ` (follow-up to ${task.parent})` : ""}.`, labels);
  ledger.updateTask(task.id, { issue: issue.number });
  return issue.number;
}
