import { execRunner } from "../forge/cli.js";
/** The workflow run an Actions job's link names (`…/actions/runs/<run>/job/<job>`), or nothing. */
const runOf = (url) => {
    const m = url ? /\/actions\/runs\/(\d+)\/job\//.exec(url) : null;
    return m ? { run: Number(m[1]) } : {};
};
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
            out.push(...body.check_runs.map((c) => ({ id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url, ...runOf(c.html_url), ...(c.head_sha ? { sha: c.head_sha } : {}) })));
            if (body.check_runs.length < 100)
                break;
        }
        // A cancelled check: did any step start (#260)? An Actions check run's id is its job's id. A
        // check that is not an Actions job, or a read that fails, says nothing, so it stays a failure.
        for (const c of out.filter((r) => r.status === "completed" && r.conclusion === "cancelled" && r.id)) {
            try {
                const job = JSON.parse(await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/actions/jobs/${c.id}`]));
                // Never started only when no step shows a sign of running and no runner was assigned. Any
                // sign counts as started: a wrong "started" only leaves a failure as it was.
                const stepRan = (s) => !!s.started_at || s.status === "in_progress" || s.conclusion === "success" || s.conclusion === "failure";
                if (Array.isArray(job.steps))
                    c.started = job.steps.some(stepRan) || !!job.runner_id || !!job.runner_name;
            }
            catch {
                // Not an Actions job, or not readable: no step data, so no claim about it.
            }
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
    async rerunJobs(ids) {
        const started = [];
        for (const id of ids) {
            try {
                // This job and the jobs that need it; no other job of its run.
                await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/jobs/${id}/rerun`]);
                started.push(id);
            }
            catch {
                // Too old, its run still going, or not allowed: the caller reports a blocker and never asks again.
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
