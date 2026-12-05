import { execFile } from "node:child_process";
import { promisify } from "node:util";
export class GhCiSource {
    repo;
    gh;
    run = promisify(execFile);
    constructor(repo, gh = "gh") {
        this.repo = repo;
        this.gh = gh;
    }
    async checkRuns(sha) {
        const out = [];
        for (let page = 1; page <= 5; page++) {
            const { stdout } = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/commits/${sha}/check-runs`, "-f", "per_page=100", "-f", `page=${page}`], {
                maxBuffer: 20 * 1024 * 1024,
            });
            const body = JSON.parse(stdout);
            out.push(...body.check_runs.map((c) => ({ id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url })));
            if (body.check_runs.length < 100)
                break;
        }
        return out;
    }
    async failures(sha) {
        const out = [];
        for (const run of (await this.checkRuns(sha)).filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? "") && r.id)) {
            const { stdout } = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/check-runs/${run.id}/annotations`, "-f", "per_page=100"], { maxBuffer: 20 * 1024 * 1024 });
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
