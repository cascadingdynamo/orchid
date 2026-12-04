import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * CI as done-evidence (research round 2). The checks GitHub ran on a commit become an
 * Orchid run of kind "ci" on that commit, so `checks.requiredKinds: ["ci"]` makes the done
 * gate wait for green CI, not only for a local test run.
 */

export interface CheckRun {
  name: string;
  status: "queued" | "in_progress" | "completed" | string;
  conclusion: string | null;
  url?: string;
}

export interface CiSource {
  checkRuns(sha: string): Promise<CheckRun[]>;
}

export class GhCiSource implements CiSource {
  private readonly run = promisify(execFile);
  constructor(private readonly repo: string, private readonly gh = "gh") {}

  async checkRuns(sha: string): Promise<CheckRun[]> {
    const out: CheckRun[] = [];
    for (let page = 1; page <= 5; page++) {
      const { stdout } = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/commits/${sha}/check-runs`, "-f", "per_page=100", "-f", `page=${page}`], {
        maxBuffer: 20 * 1024 * 1024,
      });
      const body = JSON.parse(stdout) as { check_runs: { name: string; status: string; conclusion: string | null; html_url?: string }[] };
      out.push(...body.check_runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url })));
      if (body.check_runs.length < 100) break;
    }
    return out;
  }
}

const PASSING = new Set(["success", "neutral", "skipped"]);

export type CiVerdict = { state: "none" } | { state: "pending"; waiting: string[] } | { state: "passed"; names: string[] } | { state: "failed"; failed: CheckRun[] };

export function ciVerdict(runs: CheckRun[]): CiVerdict {
  if (!runs.length) return { state: "none" };
  const failed = runs.filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? ""));
  if (failed.length) return { state: "failed", failed };
  const waiting = runs.filter((r) => r.status !== "completed").map((r) => r.name);
  if (waiting.length) return { state: "pending", waiting };
  return { state: "passed", names: runs.map((r) => r.name) };
}
