import { UnreadableChecks } from "../github/ci.js";
import { getIssue, isNotFound } from "../github/issues.js";
import { execRunner, firstLine } from "./cli.js";
import { NOT_READY_LABEL, OPEN_THREADS } from "./pulls.js";
/**
 * GitLab through `glab api` (REST v4). Issue numbers are a project's iids, milestone numbers
 * are GitLab's milestone ids, and merge requests stand in for pull requests. Sub-issues become
 * issue links; GitLab has no Projects board, so the board is off.
 */
class Glab {
    repo;
    host;
    run;
    bin;
    constructor(repo, host, run, bin) {
        this.repo = repo;
        this.host = host;
        this.run = run;
        this.bin = bin;
    }
    get project() {
        return `projects/${encodeURIComponent(this.repo)}`;
    }
    /** Fields on GET go to the query string; on other methods to the body. */
    async api(method, endpoint, fields = {}) {
        const args = ["api", "-X", method, endpoint];
        if (this.host && this.host !== "gitlab.com")
            args.push("--hostname", this.host);
        for (const [k, v] of Object.entries(fields))
            if (v !== undefined)
                args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
        const out = await this.run(this.bin, args);
        return out.trim() ? JSON.parse(out) : undefined;
    }
}
/** The last `limit` comments on an issue or merge request (`kind`), oldest first, without GitLab's system notes. */
async function glNotes(gl, kind, number, limit) {
    const rows = (await gl.api("GET", `${gl.project}/${kind}/${number}/notes`, { sort: "desc", order_by: "created_at", per_page: "100" }));
    return rows
        .filter((n) => !n.system)
        .slice(0, limit)
        .reverse()
        .map((n) => ({ author: n.author?.username ?? "unknown", at: n.created_at, body: n.body }));
}
const glIssue = (r) => ({
    number: r.iid,
    id: r.id,
    title: r.title,
    body: r.description ?? "",
    state: r.state === "opened" ? "open" : "closed",
    labels: r.labels,
    milestone: r.milestone?.title ?? null,
    url: r.web_url,
});
export class GlabIssueSource {
    gl;
    constructor(repo, host, run = execRunner, bin = "glab") {
        this.gl = new Glab(repo, host, run, bin);
    }
    comments(number, limit) {
        return glNotes(this.gl, "issues", number, limit);
    }
    async list(label) {
        const out = [];
        for (let page = 1; page <= 10; page++) {
            const rows = (await this.gl.api("GET", `${this.gl.project}/issues`, { labels: label, state: "all", per_page: "100", page: String(page), order_by: "updated_at" }));
            out.push(...rows.map(glIssue));
            if (rows.length < 100)
                break;
        }
        return out;
    }
    async addLabels(number, labels) {
        await this.gl.api("PUT", `${this.gl.project}/issues/${number}`, { add_labels: labels.join(",") });
    }
    async removeLabel(number, label) {
        await this.gl.api("PUT", `${this.gl.project}/issues/${number}`, { remove_labels: label });
    }
    async comment(number, body) {
        await this.gl.api("POST", `${this.gl.project}/issues/${number}/notes`, { body });
    }
    async create(title, body, labels, milestone) {
        return glIssue((await this.gl.api("POST", `${this.gl.project}/issues`, { title, description: body, labels: labels.join(","), milestone_id: milestone })));
    }
    async get(number, opts = {}) {
        return getIssue(async () => glIssue((await this.gl.api("GET", `${this.gl.project}/issues/${number}`))), opts.strict);
    }
    async update(number, patch) {
        const fields = {
            state_event: patch.state === "closed" ? "close" : patch.state === "open" ? "reopen" : undefined,
            title: patch.title,
            description: patch.body,
            milestone_id: patch.milestone === null ? 0 : patch.milestone,
        };
        if (Object.values(fields).some((v) => v !== undefined))
            await this.gl.api("PUT", `${this.gl.project}/issues/${number}`, fields);
    }
    async listMilestones() {
        const rows = (await this.gl.api("GET", `${this.gl.project}/milestones`, { per_page: "100" }));
        return rows.map((m) => ({ number: m.id, title: m.title, state: m.state === "active" ? "open" : "closed", description: m.description ?? undefined }));
    }
    async createMilestone(title, description) {
        const m = (await this.gl.api("POST", `${this.gl.project}/milestones`, { title, description }));
        return { number: m.id, title: m.title, state: "open" };
    }
    /** GitLab's child items need GraphQL, so the epic gets a plain issue link instead. */
    async addSubIssue(parent, child) {
        try {
            await this.gl.api("POST", `${this.gl.project}/issues/${parent}/links`, { target_project_id: this.gl.repo, target_issue_iid: String(child) });
        }
        catch (err) {
            if (!/409|already/i.test(firstLine(err)))
                throw err;
        }
    }
    async findPullRequest(branch) {
        const rows = (await this.gl.api("GET", `${this.gl.project}/merge_requests`, { source_branch: branch, state: "all", order_by: "created_at", per_page: "5" }));
        const r = rows[0];
        const sha = r?.state === "merged" ? r.squash_commit_sha || r.merge_commit_sha : undefined;
        return r ? { number: r.iid, url: r.web_url, body: r.description ?? "", state: r.state === "opened" ? "open" : "closed", merged: r.state === "merged", ...(sha ? { mergeCommitSha: sha } : {}) } : undefined;
    }
    async access() {
        const problems = [];
        let login = null;
        try {
            login = (await this.gl.api("GET", "user")).username;
        }
        catch (err) {
            problems.push(`glab is not logged in or not installed (${firstLine(err)}). Run: glab auth login${this.gl.host && this.gl.host !== "gitlab.com" ? ` --hostname ${this.gl.host}` : ""}`);
            return { login, scopes: [], canWrite: false, hasIssues: false, projects: false, problems };
        }
        let canWrite = false;
        let hasIssues = false;
        try {
            const p = (await this.gl.api("GET", this.gl.project));
            // Reporter (20) can label and comment; Developer (30) is the usual write level.
            const level = Math.max(p.permissions?.project_access?.access_level ?? 0, p.permissions?.group_access?.access_level ?? 0);
            canWrite = level >= 20;
            hasIssues = p.issues_enabled !== false;
            if (!canWrite)
                problems.push(`${login} cannot write issues in ${this.gl.repo}.`);
            if (!hasIssues)
                problems.push(`Issues are turned off in ${this.gl.repo}.`);
        }
        catch (err) {
            problems.push(`Cannot read ${this.gl.repo}: ${firstLine(err)}`);
        }
        problems.push("GitLab has no Projects board like GitHub's, so the board is off. Epics link their tasks as related issues.");
        return { login, scopes: [], canWrite, hasIssues, projects: false, problems };
    }
}
/** The most pages of 100 commit statuses read: past that, the checks can't be read (UnreadableChecks). */
const GL_STATUS_PAGES = 20;
/**
 * Commit statuses (pipeline jobs report here), every one on every page, retries included, with the
 * job's id and when it finished: latestPerCheck keeps the latest of each name (#446). GitLab lists
 * them oldest first, so the newest retries are on the last page. Known limit: a status does not say
 * its pipeline (pipeline_id is only a filter), so no runId, and the latest is ordered by job id. That
 * is wrong only for a job retried in an older pipeline after a newer pipeline ran.
 */
export class GlabCiSource {
    gl;
    constructor(repo, host, run = execRunner, bin = "glab") {
        this.gl = new Glab(repo, host, run, bin);
    }
    async checkRuns(sha) {
        const rows = [];
        for (let page = 1;; page++) {
            const got = ((await this.gl.api("GET", `${this.gl.project}/repository/commits/${sha}/statuses`, { per_page: "100", page: String(page), all: "true" })) ?? []);
            rows.push(...got);
            if (got.length < 100)
                break;
            if (page === GL_STATUS_PAGES)
                throw new UnreadableChecks(`GitLab reports more than ${GL_STATUS_PAGES * 100} statuses on ${sha.slice(0, 7)}, more than Orchid reads, so it can't tell the latest result of each check. Push a new commit, or land it on GitLab yourself`);
        }
        return rows.map((r) => {
            const conclusion = { success: "success", failed: r.allow_failure ? "neutral" : "failure", canceled: "cancelled", skipped: "skipped", manual: "skipped" }[r.status] ?? null;
            return { id: r.id, name: r.name, status: conclusion ? "completed" : r.status === "running" ? "in_progress" : "queued", conclusion, url: r.target_url ?? undefined, ...(r.finished_at ? { completedAt: r.finished_at } : {}) };
        });
    }
    /** The pipelines of exactly `sha`, on the branch or the merge request's own refs, that have not finished. */
    async cancelRuns(o) {
        const rows = ((await this.gl.api("GET", `${this.gl.project}/pipelines`, { sha: o.sha, per_page: "100" })) ?? []);
        const refs = new Set([o.branch, ...["head", "merge", "train"].map((k) => `refs/merge-requests/${o.pr}/${k}`)]);
        const done = [];
        for (const r of rows.filter((x) => x.sha === o.sha && refs.has(x.ref) && GL_UNFINISHED.has(x.status))) {
            try {
                await this.gl.api("POST", `${this.gl.project}/pipelines/${r.id}/cancel`);
                done.push({ id: r.id, name: r.name || `pipeline ${r.id}` });
            }
            catch {
                // It finished meanwhile, or this login may not cancel: it runs on, which costs only time.
            }
        }
        return done;
    }
    async rerunRuns(ids) {
        const started = [];
        for (const id of ids) {
            try {
                await this.gl.api("POST", `${this.gl.project}/pipelines/${id}/retry`);
                started.push(id);
            }
            catch {
                // Not retryable or not allowed: the caller logs which did not start, and never asks again.
            }
        }
        return started;
    }
}
/** GitLab pipeline statuses that have not finished. */
const GL_UNFINISHED = new Set(["created", "waiting_for_resource", "preparing", "pending", "running", "scheduled"]);
const glMr = (r) => ({
    number: r.iid,
    url: r.web_url,
    title: r.title,
    body: r.description ?? "",
    state: r.state === "opened" ? "open" : "closed",
    merged: r.state === "merged",
    head: r.source_branch,
    base: r.target_branch,
    headSha: r.sha,
    ...(r.state === "merged" && (r.squash_commit_sha || r.merge_commit_sha) ? { mergeCommitSha: (r.squash_commit_sha || r.merge_commit_sha) } : {}),
    labels: r.labels,
});
export class GlabPullRequests {
    gl;
    constructor(repo, host, run = execRunner, bin = "glab") {
        this.gl = new Glab(repo, host, run, bin);
    }
    async find(branch) {
        const rows = (await this.gl.api("GET", `${this.gl.project}/merge_requests`, { source_branch: branch, state: "all", order_by: "created_at", per_page: "5" }));
        return rows[0] ? glMr(rows[0]) : undefined;
    }
    async get(number) {
        try {
            return glMr((await this.gl.api("GET", `${this.gl.project}/merge_requests/${number}`)));
        }
        catch {
            return undefined;
        }
    }
    async create(pr) {
        return glMr((await this.gl.api("POST", `${this.gl.project}/merge_requests`, { source_branch: pr.head, target_branch: pr.base, title: pr.title, description: pr.body })));
    }
    async update(number, patch) {
        if (patch.title !== undefined || patch.body !== undefined)
            await this.gl.api("PUT", `${this.gl.project}/merge_requests/${number}`, { title: patch.title, description: patch.body });
    }
    async merge(number, sha) {
        await this.gl.api("PUT", `${this.gl.project}/merge_requests/${number}/merge`, { sha });
    }
    async requiredChecks() {
        return undefined;
    }
    /**
     * `detailed_merge_status` names only the first check that fails (CI or approvals can hide
     * `requested_changes`), so each reviewer's own state is read too, and threads the project
     * requires resolved (`blocking_discussions_resolved`) count as an unclean review.
     */
    async changesRequested(number) {
        const base = `${this.gl.project}/merge_requests/${number}`;
        const mr = (await this.gl.api("GET", base));
        const reviewers = ((await this.gl.api("GET", `${base}/reviewers`)) ?? []);
        const who = reviewers.filter((r) => r.state === "requested_changes").map((r) => r.user?.username ?? "someone");
        if (!who.length && mr.detailed_merge_status === "requested_changes")
            who.push("a reviewer");
        if (mr.blocking_discussions_resolved === false)
            who.push(OPEN_THREADS);
        return who;
    }
    comments(number, limit) {
        return glNotes(this.gl, "merge_requests", number, limit);
    }
    /** A label change starts no pipeline on GitLab, so a PR that becomes ready gets a merge request pipeline. */
    async setReadyToLand(number, ready) {
        await this.gl.api("PUT", `${this.gl.project}/merge_requests/${number}`, ready ? { remove_labels: NOT_READY_LABEL } : { add_labels: NOT_READY_LABEL });
        if (!ready)
            return;
        try {
            await this.gl.api("POST", `${this.gl.project}/merge_requests/${number}/pipelines`);
        }
        catch {
            // The project runs no merge request pipelines: its branch pipeline on the next push decides.
        }
    }
    async branchHead(branch) {
        let r;
        try {
            r = (await this.gl.api("GET", `${this.gl.project}/repository/branches/${encodeURIComponent(branch)}`));
        }
        catch (err) {
            if (isNotFound(err))
                return undefined;
            throw err;
        }
        return r?.name === branch ? r.commit?.id : undefined;
    }
}
/** GitLab releases have no prerelease flag; a prerelease is marked in its name. */
export class GlabReleasePublisher {
    gl;
    constructor(repo, host, run = execRunner, bin = "glab") {
        this.gl = new Glab(repo, host, run, bin);
    }
    async create(r) {
        const out = (await this.gl.api("POST", `${this.gl.project}/releases`, { tag_name: r.tag, ref: r.target, name: r.prerelease && !/pre|rc|beta|alpha/i.test(r.name) ? `${r.name} (prerelease)` : r.name, description: r.notes }));
        return { url: out?._links?.self ?? `https://${this.gl.host ?? "gitlab.com"}/${this.gl.repo}/-/releases/${encodeURIComponent(r.tag)}` };
    }
}
