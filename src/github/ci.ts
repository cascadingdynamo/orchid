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
  /** The forge's id for the run, to read its annotations. */
  id?: number;
}

/** One failure a check reported: the file and test (annotations, such as vitest's GitHub reporter writes). */
export interface CiFailure {
  path?: string;
  title?: string;
  message?: string;
  url?: string;
}

export interface CiSource {
  checkRuns(sha: string): Promise<CheckRun[]>;
  /** The failures the failed checks on `sha` reported, where the forge says which tests failed. */
  failures?(sha: string): Promise<CiFailure[]>;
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
      const body = JSON.parse(stdout) as { check_runs: { id?: number; name: string; status: string; conclusion: string | null; html_url?: string }[] };
      out.push(...body.check_runs.map((c) => ({ id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url })));
      if (body.check_runs.length < 100) break;
    }
    return out;
  }

  async failures(sha: string): Promise<CiFailure[]> {
    const out: CiFailure[] = [];
    for (const run of (await this.checkRuns(sha)).filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? "") && r.id)) {
      const { stdout } = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/check-runs/${run.id}/annotations`, "-f", "per_page=100"], { maxBuffer: 20 * 1024 * 1024 });
      const rows = JSON.parse(stdout) as { path?: string; title?: string | null; message?: string | null; annotation_level?: string }[];
      for (const a of rows.filter((x) => x.annotation_level === "failure")) out.push({ path: a.path, title: a.title ?? undefined, message: a.message ?? undefined, url: run.url });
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
