import { fromRawComment, getIssue, isNotFound } from "../github/issues.js";
import { execRunner, firstLine } from "./cli.js";
import { latestReviewers, NOT_READY_LABEL } from "./pulls.js";
/**
 * Gitea and Forgejo (Codeberg included) through `tea api`. tea prefixes /api/v1/ and sends
 * -f/-F fields as a JSON body, so GET parameters go in the endpoint's query string. Labels are
 * set by id, so names are looked up (and made if missing). There are no sub-issues or Projects
 * board: epics list their tasks in a comment instead, and the board is off.
 */
class Tea {
    repo;
    host;
    login;
    run;
    bin;
    labelIds;
    constructor(repo, host, login, run, bin) {
        this.repo = repo;
        this.host = host;
        this.login = login;
        this.run = run;
        this.bin = bin;
    }
    async api(method, endpoint, fields = {}) {
        const args = ["api", "-X", method];
        if (this.login)
            args.push("--login", this.login);
        for (const [k, v] of Object.entries(fields)) {
            if (v === undefined)
                continue;
            if (typeof v === "string")
                args.push("-f", `${k}=${v}`);
            else
                args.push("-F", `${k}=${JSON.stringify(v)}`);
        }
        args.push(endpoint);
        const out = await this.run(this.bin, args);
        return out.trim() ? JSON.parse(out) : undefined;
    }
    r(rest = "") {
        return `repos/${this.repo}${rest}`;
    }
    /** The last `limit` comments on an issue or pull request (they share the endpoint), oldest first. */
    async comments(number, limit) {
        const all = [];
        for (let page = 1; page <= 20; page++) {
            const rows = (await this.api("GET", this.r(`/issues/${number}/comments?limit=50&page=${page}`)));
            all.push(...rows);
            if (rows.length < 50)
                break;
        }
        return all.slice(-limit).map(fromRawComment);
    }
    async labels(names, make) {
        if (!this.labelIds || names.some((n) => !this.labelIds.has(n))) {
            this.labelIds = new Map();
            for (let page = 1; page <= 10; page++) {
                const rows = (await this.api("GET", this.r(`/labels?limit=50&page=${page}`)));
                for (const l of rows)
                    this.labelIds.set(l.name, l.id);
                if (rows.length < 50)
                    break;
            }
        }
        const ids = [];
        for (const n of names) {
            let id = this.labelIds.get(n);
            if (id === undefined && make) {
                id = (await this.api("POST", this.r("/labels"), { name: n, color: "#a855f7" })).id;
                this.labelIds.set(n, id);
            }
            if (id !== undefined)
                ids.push(id);
        }
        return ids;
    }
}
const teaIssue = (r) => ({
    number: r.number,
    id: r.id,
    title: r.title,
    body: r.body ?? "",
    state: r.state,
    labels: (r.labels ?? []).map((l) => l.name),
    milestone: r.milestone?.title ?? null,
    url: r.html_url,
});
const tea = (repo, o) => new Tea(repo, o.host, o.login, o.run ?? execRunner, o.bin ?? "tea");
export class TeaIssueSource {
    t;
    constructor(repo, options = {}) {
        this.t = tea(repo, options);
    }
    comments(number, limit) {
        return this.t.comments(number, limit);
    }
    async list(label) {
        const out = [];
        for (let page = 1; page <= 20; page++) {
            const rows = (await this.t.api("GET", this.t.r(`/issues?type=issues&state=all&labels=${encodeURIComponent(label)}&limit=50&page=${page}`)));
            out.push(...rows.filter((r) => !r.pull_request).map(teaIssue));
            if (rows.length < 50)
                break;
        }
        return out;
    }
    async addLabels(number, labels) {
        await this.t.api("POST", this.t.r(`/issues/${number}/labels`), { labels: await this.t.labels(labels, true) });
    }
    async removeLabel(number, label) {
        const [id] = await this.t.labels([label], false);
        if (id === undefined)
            return;
        try {
            await this.t.api("DELETE", this.t.r(`/issues/${number}/labels/${id}`));
        }
        catch {
            // Not there; nothing to remove.
        }
    }
    async comment(number, body) {
        await this.t.api("POST", this.t.r(`/issues/${number}/comments`), { body });
    }
    async create(title, body, labels, milestone) {
        return teaIssue((await this.t.api("POST", this.t.r("/issues"), { title, body, labels: await this.t.labels(labels, true), milestone })));
    }
    async get(number, opts = {}) {
        return getIssue(async () => teaIssue((await this.t.api("GET", this.t.r(`/issues/${number}`)))), opts.strict);
    }
    async update(number, patch) {
        const fields = { state: patch.state, title: patch.title, body: patch.body, milestone: patch.milestone === null ? 0 : patch.milestone };
        if (Object.values(fields).some((v) => v !== undefined))
            await this.t.api("PATCH", this.t.r(`/issues/${number}`), fields);
    }
    async listMilestones() {
        const rows = (await this.t.api("GET", this.t.r("/milestones?state=all&limit=50")));
        return rows.map((m) => ({ number: m.id, title: m.title, state: m.state, description: m.description ?? undefined }));
    }
    async createMilestone(title, description) {
        const m = (await this.t.api("POST", this.t.r("/milestones"), { title, description }));
        return { number: m.id, title: m.title, state: "open" };
    }
    /** No sub-issues: the epic gets a comment that links the task (Gitea shows the reference on both). */
    async addSubIssue(parent, child) {
        await this.comment(parent, `Task: #${child}`);
    }
    async findPullRequest(branch) {
        const rows = (await this.t.api("GET", this.t.r("/pulls?state=all&sort=recentupdate&limit=50")));
        const r = rows.find((p) => p.head?.ref === branch);
        return r ? { number: r.number, url: r.html_url, body: r.body ?? "", state: r.state, merged: !!r.merged, ...(r.merged && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}) } : undefined;
    }
    async access() {
        const problems = [];
        let login = null;
        try {
            login = (await this.t.api("GET", "user")).login;
        }
        catch (err) {
            problems.push(`tea is not logged in or not installed (${firstLine(err)}). Run: tea login add${this.t.host ? ` --url https://${this.t.host}` : ""}`);
            return { login, scopes: [], canWrite: false, hasIssues: false, projects: false, problems };
        }
        let canWrite = false;
        let hasIssues = false;
        try {
            const repo = (await this.t.api("GET", this.t.r()));
            canWrite = !!(repo.permissions?.push || repo.permissions?.admin);
            hasIssues = repo.has_issues !== false;
            if (!canWrite)
                problems.push(`${login} cannot write issues in ${this.t.repo}.`);
            if (!hasIssues)
                problems.push(`Issues are turned off in ${this.t.repo}.`);
        }
        catch (err) {
            problems.push(`Cannot read ${this.t.repo}: ${firstLine(err)}`);
        }
        problems.push("Gitea and Forgejo have no sub-issues or Projects API, so epics list their tasks in comments and the board is off.");
        return { login, scopes: [], canWrite, hasIssues, projects: false, problems };
    }
}
const TEA_STATE = {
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
export class TeaCiSource {
    t;
    constructor(repo, options = {}) {
        this.t = tea(repo, options);
    }
    async checkRuns(sha) {
        const body = (await this.t.api("GET", this.t.r(`/commits/${sha}/status?limit=50`)));
        return (body.statuses ?? []).map((s) => {
            const [status, conclusion] = TEA_STATE[s.status] ?? ["queued", null];
            const at = s.updated_at || s.created_at;
            return { ...(s.id !== undefined ? { id: s.id } : {}), name: s.context, status, conclusion, url: s.target_url ?? undefined, ...(conclusion && at ? { completedAt: at } : {}) };
        });
    }
}
const teaPull = (r) => ({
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
export class TeaPullRequests {
    t;
    constructor(repo, options = {}) {
        this.t = tea(repo, options);
    }
    /**
     * The list API cannot filter by head branch, so it pages through, newest first, until it finds
     * one (only the first page missed an older open PR, and `stream pr` opened a duplicate).
     */
    async find(branch) {
        for (let page = 1; page <= 40; page++) {
            const rows = (await this.t.api("GET", this.t.r(`/pulls?state=all&sort=recentupdate&limit=50&page=${page}`)));
            const r = rows.find((p) => p.head?.ref === branch);
            if (r)
                return teaPull(r);
            if (rows.length < 50)
                break;
        }
        return undefined;
    }
    async get(number) {
        try {
            return teaPull((await this.t.api("GET", this.t.r(`/pulls/${number}`))));
        }
        catch {
            return undefined;
        }
    }
    async create(pr) {
        return teaPull((await this.t.api("POST", this.t.r("/pulls"), { head: pr.head, base: pr.base, title: pr.title, body: pr.body })));
    }
    async update(number, patch) {
        if (patch.title !== undefined || patch.body !== undefined)
            await this.t.api("PATCH", this.t.r(`/pulls/${number}`), { title: patch.title, body: patch.body });
    }
    async merge(number, sha) {
        await this.t.api("POST", this.t.r(`/pulls/${number}/merge`), { Do: "merge", head_commit_id: sha });
    }
    async changesRequested(number) {
        const rows = (await this.t.api("GET", this.t.r(`/pulls/${number}/reviews`)));
        return latestReviewers(rows.filter((r) => !r.dismissed).map((r) => ({ who: r.user?.login ?? "someone", state: r.state })), "REQUEST_CHANGES", ["COMMENT", "PENDING", "REQUEST_REVIEW"]);
    }
    async requiredChecks(branch) {
        try {
            const p = (await this.t.api("GET", this.t.r(`/branch_protections/${encodeURIComponent(branch)}`)));
            return p.enable_status_check && p.status_check_contexts?.length ? p.status_check_contexts : undefined;
        }
        catch {
            return undefined;
        }
    }
    comments(number, limit) {
        return this.t.comments(number, limit);
    }
    /** Labels by id: made the first time Orchid marks a PR not ready. Gitea Actions runs on `unlabeled`. */
    async setReadyToLand(number, ready) {
        const [id] = await this.t.labels([NOT_READY_LABEL], !ready);
        if (id === undefined)
            return;
        if (ready) {
            try {
                await this.t.api("DELETE", this.t.r(`/issues/${number}/labels/${id}`));
            }
            catch (err) {
                if (!isNotFound(err))
                    throw err;
            }
        }
        else
            await this.t.api("POST", this.t.r(`/issues/${number}/labels`), { labels: [id] });
    }
    async branchHead(branch) {
        let r;
        try {
            r = (await this.t.api("GET", this.t.r(`/branches/${encodeURIComponent(branch)}`)));
        }
        catch (err) {
            if (isNotFound(err))
                return undefined;
            throw err;
        }
        return r?.name === branch ? r.commit?.id : undefined;
    }
}
export class TeaReleasePublisher {
    t;
    constructor(repo, options = {}) {
        this.t = tea(repo, options);
    }
    async create(r) {
        const out = (await this.t.api("POST", this.t.r("/releases"), { tag_name: r.tag, target_commitish: r.target, name: r.name, body: r.notes, prerelease: r.prerelease }));
        return { url: out.html_url };
    }
}
