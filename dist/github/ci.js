import { execRunner } from "../forge/cli.js";
/** GitHub run statuses that have not finished. */
const GH_UNFINISHED = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
export class GhCiSource {
    repo;
    gh;
    run;
    constructor(repo, gh = "gh", run = execRunner) {
        this.repo = repo;
        this.gh = gh;
        this.run = run;
    }
    async checkRuns(sha) {
        const out = [];
        for (let page = 1; page <= 5; page++) {
            const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/commits/${sha}/check-runs`, "-f", "per_page=100", "-f", `page=${page}`]);
            const body = JSON.parse(stdout);
            out.push(...body.check_runs.map((c) => ({ id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url, ...(c.head_sha ? { sha: c.head_sha } : {}) })));
            if (body.check_runs.length < 100)
                break;
        }
        return out;
    }
    async cancelRuns(o) {
        const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/actions/runs`, "-f", `head_sha=${o.sha}`, "-f", "per_page=100"]);
        const body = JSON.parse(stdout);
        const repo = this.repo.toLowerCase();
        const live = (body.workflow_runs ?? []).filter((r) => r.head_sha === o.sha && r.head_branch === o.branch && r.head_repository?.full_name?.toLowerCase() === repo && GH_UNFINISHED.has(r.status));
        const done = [];
        for (const r of live) {
            try {
                await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/runs/${r.id}/cancel`]);
                done.push({ id: r.id, name: r.name ?? `run ${r.id}` });
            }
            catch {
                // It finished meanwhile (409), or this login may not cancel: it runs on, which costs only time.
            }
        }
        return done;
    }
    async rerunRuns(ids) {
        const started = [];
        for (const id of ids) {
            try {
                await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/runs/${id}/rerun`]);
                started.push(id);
            }
            catch {
                // Too old to rerun, or not allowed: the caller logs which did not start, and never asks again.
            }
        }
        return started;
    }
    async failures(sha) {
        const out = [];
        for (const run of (await this.checkRuns(sha)).filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? "") && r.id)) {
            const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/check-runs/${run.id}/annotations`, "-f", "per_page=100"]);
            const rows = JSON.parse(stdout);
            for (const a of rows.filter((x) => x.annotation_level === "failure"))
                out.push({ path: a.path, title: a.title ?? undefined, message: a.message ?? undefined, url: run.url });
        }
        return out;
    }
}
const PASSING = new Set(["success", "neutral", "skipped"]);
export function ciVerdict(runs) {
    if (!runs.length)
        return { state: "none" };
    const failed = runs.filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? ""));
    if (failed.length)
        return { state: "failed", failed };
    const waiting = runs.filter((r) => r.status !== "completed").map((r) => r.name);
    if (waiting.length)
        return { state: "pending", waiting };
    return { state: "passed", names: runs.map((r) => r.name) };
}
