import { execRunner } from "../forge/cli.js";
import { checkLane, laneFor } from "../streams/lane.js";
import { foundBy } from "../direction/record.js";
import { NEXT_RELEASE } from "../direction/goals.js";
import { LINE_BREAK } from "../text/lines.js";
/** Whether a forge CLI's failure (gh, glab, tea) means the thing does not exist (HTTP 404), not that the forge can't be reached. */
export function isNotFound(err) {
    return /\b404\b|Not Found/i.test(String(err?.stderr ?? err?.message ?? err));
}
/** IssueSource.get for every forge: not found is undefined; another failure throws when `strict`, else is undefined. */
export async function getIssue(fetch, strict = false) {
    try {
        return await fetch();
    }
    catch (err) {
        if (strict && !isNotFound(err))
            throw err;
        return undefined;
    }
}
export const fromRawComment = (c) => ({ author: c.user?.login ?? "unknown", at: c.created_at, body: c.body ?? "" });
/**
 * The last `limit` comments on GitHub issue or pull request `number` (they share the issues
 * endpoint), read page by page because GitHub lists them oldest first.
 */
export async function ghComments(api, repo, number, limit) {
    const all = [];
    for (let page = 1; page <= 10; page++) {
        const rows = JSON.parse(await api(["-X", "GET", `repos/${repo}/issues/${number}/comments`, "-f", "per_page=100", "-f", `page=${page}`]));
        all.push(...rows);
        if (rows.length < 100)
            break;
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
export const NOT_TASK_LABELS = new Set([ADR_LABEL, EPIC_LABEL, "epic"]);
const STATUS_LABELS = { running: "orchid:running", blocked: "orchid:blocked" };
/** The `gh` CLI's REST access, through the forge helper (src/forge/cli.ts), which supplies the login. */
export class GhIssueSource {
    repo;
    gh;
    run;
    constructor(repo, gh = "gh", run = execRunner) {
        this.repo = repo;
        this.gh = gh;
        this.run = run;
    }
    api(args) {
        return this.run(this.gh, ["api", ...args]);
    }
    async list(label) {
        const out = [];
        for (let page = 1; page <= 10; page++) {
            const raw = await this.api(["-X", "GET", `repos/${this.repo}/issues`, "-f", `labels=${label}`, "-f", "state=all", "-f", "per_page=100", "-f", `page=${page}`, "-f", "sort=updated"]);
            const rows = JSON.parse(raw);
            for (const r of rows) {
                if (r.pull_request)
                    continue;
                out.push(fromRaw(r));
            }
            if (rows.length < 100)
                break;
        }
        return out;
    }
    async addLabels(number, labels) {
        await this.api(["-X", "POST", `repos/${this.repo}/issues/${number}/labels`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`])]);
    }
    async removeLabel(number, label) {
        try {
            await this.api(["-X", "DELETE", `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(label)}`]);
        }
        catch {
            // Not there; nothing to remove.
        }
    }
    async comment(number, body) {
        await this.api(["-X", "POST", `repos/${this.repo}/issues/${number}/comments`, "-f", `body=${body}`]);
    }
    async create(title, body, labels, milestone) {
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
        const r = JSON.parse(raw);
        return { number: r.number, id: r.id, nodeId: r.node_id, title: r.title, state: "open", labels, url: r.html_url, body };
    }
    async get(number, opts = {}) {
        return getIssue(async () => fromRaw(JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}/issues/${number}`]))), opts.strict);
    }
    async update(number, patch) {
        const args = [];
        if (patch.state)
            args.push("-f", `state=${patch.state}`);
        if (patch.stateReason)
            args.push("-f", `state_reason=${patch.stateReason}`);
        if (patch.title !== undefined)
            args.push("-f", `title=${patch.title}`);
        if (patch.body !== undefined)
            args.push("-f", `body=${patch.body}`);
        if (patch.milestone !== undefined)
            args.push(...(patch.milestone === null ? ["-F", "milestone=null"] : ["-F", `milestone=${patch.milestone}`]));
        if (args.length)
            await this.api(["-X", "PATCH", `repos/${this.repo}/issues/${number}`, ...args]);
    }
    async listMilestones() {
        const rows = JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}/milestones`, "-f", "state=all", "-f", "per_page=100"]));
        return rows.map((m) => ({ number: m.number, title: m.title, state: m.state, description: m.description ?? undefined }));
    }
    async createMilestone(title, description) {
        const m = JSON.parse(await this.api(["-X", "POST", `repos/${this.repo}/milestones`, "-f", `title=${title}`, "-f", `description=${description}`]));
        return { number: m.number, title: m.title, state: m.state };
    }
    async addSubIssue(parent, child) {
        const c = await this.get(child);
        if (!c?.id)
            throw new Error(`Issue #${child} not found`);
        try {
            await this.api(["-X", "POST", `repos/${this.repo}/issues/${parent}/sub_issues`, "-F", `sub_issue_id=${c.id}`]);
        }
        catch (err) {
            // Already a sub-issue of it: GitHub answers 422.
            if (!/422|already/i.test(String(err.message)))
                throw err;
        }
    }
    async findPullRequest(branch) {
        const owner = this.repo.split("/")[0];
        const rows = JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}/pulls`, "-f", `head=${owner}:${branch}`, "-f", "state=all", "-f", "per_page=5"]));
        const r = rows[0];
        return r ? { number: r.number, url: r.html_url, body: r.body ?? "", state: r.state, merged: !!r.merged_at, ...(r.merged_at && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}) } : undefined;
    }
    comments(number, limit) {
        return ghComments((args) => this.api(args), this.repo, number, limit);
    }
    async access() {
        const problems = [];
        let login = null;
        let scopes = [];
        try {
            const stdout = await this.run(this.gh, ["api", "-i", "user"]);
            const header = /^x-oauth-scopes:\s*(.*)$/im.exec(stdout)?.[1] ?? "";
            scopes = header.split(",").map((x) => x.trim()).filter(Boolean);
            login = /"login":\s*"([^"]+)"/.exec(stdout)?.[1] ?? null;
        }
        catch (err) {
            problems.push(`gh is not logged in or not installed (${err.message.split(LINE_BREAK)[0]}). Run: gh auth login`);
            return { login, scopes, canWrite: false, hasIssues: false, projects: false, problems };
        }
        let canWrite = false;
        let hasIssues = false;
        try {
            const repo = JSON.parse(await this.api(["-X", "GET", `repos/${this.repo}`]));
            canWrite = !!(repo.permissions?.push || repo.permissions?.triage);
            hasIssues = repo.has_issues;
            if (!canWrite)
                problems.push(`${login ?? "This login"} cannot write issues in ${this.repo}.`);
            if (!hasIssues)
                problems.push(`Issues are turned off in ${this.repo} (Settings → General → Features).`);
        }
        catch (err) {
            problems.push(`Cannot read ${this.repo}: ${err.message.split(LINE_BREAK)[0]}`);
        }
        const projects = scopes.length ? scopes.includes("project") : "unknown";
        if (projects === false)
            problems.push("No `project` scope, so the Projects board is off. Add it with: gh auth refresh -s project");
        return { login, scopes, canWrite, hasIssues, projects, problems };
    }
}
function fromRaw(r) {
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
export class FakeIssueSource {
    issues = new Map();
    /** Comments Orchid wrote, and any a test adds with an author. */
    posted = [];
    nextNumber = 1;
    add(issue) {
        const number = issue.number ?? this.nextNumber;
        const full = { number, nodeId: `I_${number}`, state: "open", labels: [], milestone: null, ...issue };
        this.nextNumber = Math.max(this.nextNumber, full.number + 1);
        this.issues.set(full.number, full);
        return full;
    }
    async list(label) {
        return [...this.issues.values()].filter((i) => i.labels.includes(label)).map((i) => ({ ...i, labels: [...i.labels] }));
    }
    async addLabels(number, labels) {
        const i = this.issues.get(number);
        for (const l of labels)
            if (!i.labels.includes(l))
                i.labels.push(l);
    }
    async removeLabel(number, label) {
        const i = this.issues.get(number);
        i.labels = i.labels.filter((l) => l !== label);
    }
    async comment(number, body) {
        this.posted.push({ number, body });
    }
    async comments(number, limit) {
        return this.posted
            .filter((c) => c.number === number)
            .slice(-limit)
            .map((c) => ({ author: c.author ?? "orchid", at: c.at ?? "", body: c.body }));
    }
    async create(title, body, labels, milestone) {
        const m = milestone ? this.milestones.find((x) => x.number === milestone)?.title : undefined;
        return this.add({ title, body, labels: [...labels], milestone: m ?? null });
    }
    milestones = [];
    subIssues = [];
    pulls = new Map();
    updates = [];
    accessResult = { login: "owner", scopes: ["repo", "project"], canWrite: true, hasIssues: true, projects: true, problems: [] };
    async get(number) {
        const i = this.issues.get(number);
        return i ? { ...i, labels: [...i.labels] } : undefined;
    }
    async update(number, patch) {
        const i = this.issues.get(number);
        this.updates.push({ number, patch });
        if (patch.state)
            i.state = patch.state;
        if (patch.stateReason)
            i.stateReason = patch.stateReason;
        if (patch.state === "open")
            i.stateReason = null;
        if (patch.title !== undefined)
            i.title = patch.title;
        if (patch.body !== undefined)
            i.body = patch.body;
        if (patch.milestone !== undefined)
            i.milestone = patch.milestone === null ? null : (this.milestones.find((m) => m.number === patch.milestone)?.title ?? null);
    }
    async listMilestones() {
        return this.milestones.map((m) => ({ ...m }));
    }
    async createMilestone(title, description) {
        const m = { number: this.milestones.length + 1, title, state: "open", description };
        this.milestones.push(m);
        return { ...m };
    }
    async addSubIssue(parent, child) {
        if (!this.subIssues.some((x) => x.parent === parent && x.child === child))
            this.subIssues.push({ parent, child });
    }
    async findPullRequest(branch) {
        return this.pulls.get(branch);
    }
    async access() {
        return this.accessResult;
    }
}
export const issueTaskId = (n) => `GH-${n}`;
const milestoneSource = (issue) => `github.milestoneSource:${issue}`;
export const usesLocalMilestone = (ledger, issue) => ledger.getSetting(milestoneSource(issue)) === "local";
/** On older ledgers only Orchid's reserved inbox bucket is unambiguously local.
 * Once the forge has supplied a milestone, including one named like the bucket, it wins. */
function keepLocalMilestone(ledger, task, issue) {
    const key = milestoneSource(issue.number);
    const source = ledger.getSetting(key);
    if (source === "forge")
        return false;
    if (source !== "local" && !ledger.getSetting(`github.created:${issue.number}`))
        return false;
    const local = !issue.milestone && (source === "local" || (task.status === "inbox" && task.milestone === NEXT_RELEASE));
    if (!local || !source)
        ledger.setSetting(key, local ? "local" : "forge");
    return local;
}
/**
 * A `lane:<x>` label's lane and a `severity:<x>` label's severity. A lane no slot or pacing rule
 * knows (not built in, not in orchid.config.json's `lanes`) is no lane (#315): the task takes
 * laneFor's default instead, and `unknownLane` says what was dropped, for the log.
 */
function laneAndSeverity(labels, lanes) {
    const named = labels.find((l) => l.startsWith("lane:"))?.slice(5);
    let lane;
    let unknownLane;
    if (named !== undefined) {
        try {
            lane = checkLane(named, lanes);
        }
        catch {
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
export async function syncIssues(ledger, source, label, lanes = {}) {
    const result = { added: [], dropped: [], promoted: [], closed: [], wroteBack: [] };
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
        if (issue.body !== undefined && ledger.getSetting(`github.body:${issue.number}`) !== issue.body)
            ledger.setSetting(`github.body:${issue.number}`, issue.body);
        if (issue.author && ledger.getSetting(`github.author:${issue.number}`) !== issue.author)
            ledger.setSetting(`github.author:${issue.number}`, issue.author);
        // The labels, for what kind of task it is (a bug is reproduced before it is planned).
        const labels = JSON.stringify(issue.labels);
        if (ledger.getSetting(`github.labels:${issue.number}`) !== labels)
            ledger.setSetting(`github.labels:${issue.number}`, labels);
        if (!task) {
            if (issue.state === "closed")
                continue;
            // A lane:<x> label decides; else an issue labelled bug, or titled as one, is fix work (#241).
            task = ledger.addTask({ id, title: issue.title, status: "inbox", issue: issue.number, lane: laneFor({ lane, labels: issue.labels, wording: [issue.title] }), severity, milestone: issue.milestone ?? undefined });
            const priority = priorityLabel(issue.labels);
            if (priority !== undefined)
                task = ledger.updateTask(task.id, { priority });
            result.added.push(id);
        }
        else {
            const patch = {};
            if (issue.state === "open") {
                if (task.title !== issue.title)
                    patch.title = issue.title;
                if (lane && task.lane !== lane)
                    patch.lane = lane;
                if (severity && task.severity !== severity)
                    patch.severity = severity;
                const priority = priorityLabel(issue.labels);
                if (priority !== undefined && task.priority !== priority)
                    patch.priority = priority;
            }
            if (issue.milestone !== undefined && !keepLocalMilestone(ledger, task, issue) && issue.milestone !== task.milestone)
                patch.milestone = issue.milestone;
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
            for (const l of Object.values(STATUS_LABELS))
                if (l !== want && issue.labels.includes(l))
                    await source.removeLabel(issue.number, l);
            if (want && !issue.labels.includes(want))
                await source.addLabels(issue.number, [want]);
            const stream = task.stream_id ? ` in stream ${task.stream_id}` : "";
            const text = {
                running: `Orchid started work on this${stream}.`,
                verifying: `The work${stream} is built and in review.`,
                blocked: `Orchid paused this${stream}: it is waiting on a question.`,
            };
            await source.comment(issue.number, text[task.status]);
            ledger.setSetting(`github.status:${task.id}`, task.status);
            result.wroteBack.push(task.id);
        }
    }
    return result;
}
/** A `priority:<n>` label, if the issue has one. Higher runs first, as in the ledger. */
export function priorityLabel(labels) {
    for (const l of labels) {
        const m = /^priority:(-?\d+)$/i.exec(l);
        if (m)
            return Number(m[1]);
    }
    return undefined;
}
/** Owner promotion of an agent-filed inbox item: it becomes a GitHub issue, already queued. */
export async function publishPromoted(ledger, source, label, taskId) {
    const task = ledger.getTask(taskId);
    if (!task || task.issue)
        return task?.issue ?? undefined;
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
export function markCreated(ledger, issue, taskId) {
    const by = taskId && foundBy(ledger, taskId) === "owner" ? "owner" : "orchid";
    ledger.setSetting(`github.created:${issue.number}`, by);
    if (taskId)
        ledger.setSetting(milestoneSource(issue.number), issue.milestone ? "forge" : "local");
}
