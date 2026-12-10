import { execRunner, type CliRunner } from "../forge/cli.js";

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
  /** The commit the forge says the check ran on, where it reports one (GitHub's head_sha). */
  sha?: string;
  /**
   * For a cancelled check, whether any of its steps started, from the forge's own step data
   * (#260): false means no runner ever took the job, so it is runner capacity, not a result.
   * Undefined when the forge did not say; that is never read as "no runner".
   */
  started?: boolean;
  /** The CI run (a GitHub workflow run) the check belongs to: the id rerunRuns takes. */
  runId?: number;
}

/** One failure a check reported: the file and test (annotations, such as vitest's GitHub reporter writes). */
export interface CiFailure {
  path?: string;
  title?: string;
  message?: string;
  url?: string;
}

/** One CI run (a GitHub workflow run, a GitLab pipeline) that Orchid cancelled or starts again. */
export interface CiRun {
  id: number;
  name: string;
}

export interface CiSource {
  checkRuns(sha: string): Promise<CheckRun[]>;
  /** The failures the failed checks on `sha` reported, where the forge says which tests failed. */
  failures?(sha: string): Promise<CiFailure[]>;
  /**
   * Cancel the queued and running CI runs of exactly commit `sha` on `branch` (the branch of
   * Orchid's PR `pr`), and say which (#339 P5). Keyed by the commit, never "the latest run": a run
   * of another commit, another branch or a fork is never touched. Optional: a forge with no API
   * for it lets superseded runs finish.
   */
  cancelRuns?(o: { sha: string; branch: string; pr: number }): Promise<CiRun[]>;
  /**
   * Start again the cancelled and failed jobs of these runs: runs that cancelRuns cancelled, when
   * their commit turns out to land after all, and a required job no runner took (#260). Jobs that
   * passed are not run again. Each id is tried once; one that fails does not stop the rest.
   * Returns the ids started.
   */
  rerunRuns?(ids: number[]): Promise<number[]>;
}

/** GitHub run statuses that have not finished. */
const GH_UNFINISHED = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

export class GhCiSource implements CiSource {
  constructor(
    private readonly repo: string,
    private readonly gh = "gh",
    private readonly run: CliRunner = execRunner,
  ) {}

  async checkRuns(sha: string): Promise<CheckRun[]> {
    const out: CheckRun[] = [];
    for (let page = 1; page <= 5; page++) {
      const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/commits/${sha}/check-runs`, "-f", "per_page=100", "-f", `page=${page}`]);
      const body = JSON.parse(stdout) as { check_runs: { id?: number; name: string; status: string; conclusion: string | null; html_url?: string; head_sha?: string }[] };
      out.push(...body.check_runs.map((c) => ({ id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url, ...(c.head_sha ? { sha: c.head_sha } : {}) })));
      if (body.check_runs.length < 100) break;
    }
    // A cancelled check: did any step start (#260)? An Actions check run's id is its job's id. A
    // check that is not an Actions job, or a read that fails, says nothing, so it stays a failure.
    for (const c of out.filter((r) => r.status === "completed" && r.conclusion === "cancelled" && r.id)) {
      try {
        const job = JSON.parse(await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/actions/jobs/${c.id}`])) as { run_id?: number; steps?: { status?: string; conclusion?: string | null; started_at?: string | null }[] };
        if (typeof job.run_id === "number") c.runId = job.run_id;
        // Any sign that a step ran counts as started: a wrong "started" only leaves a failure as it was.
        if (Array.isArray(job.steps)) c.started = job.steps.some((s) => !!s.started_at || s.status === "in_progress" || s.conclusion === "success" || s.conclusion === "failure");
      } catch {
        // Not an Actions job, or not readable: no step data, so no claim about it.
      }
    }
    return out;
  }

  async cancelRuns(o: { sha: string; branch: string; pr: number }): Promise<CiRun[]> {
    const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/actions/runs`, "-f", `head_sha=${o.sha}`, "-f", "per_page=100"]);
    const body = JSON.parse(stdout) as { workflow_runs?: { id: number; name?: string; status: string; head_sha: string; head_branch: string | null; head_repository?: { full_name?: string } | null }[] };
    const repo = this.repo.toLowerCase();
    const live = (body.workflow_runs ?? []).filter((r) => r.head_sha === o.sha && r.head_branch === o.branch && r.head_repository?.full_name?.toLowerCase() === repo && GH_UNFINISHED.has(r.status));
    const done: CiRun[] = [];
    for (const r of live) {
      try {
        await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/runs/${r.id}/cancel`]);
        done.push({ id: r.id, name: r.name ?? `run ${r.id}` });
      } catch {
        // It finished meanwhile (409), or this login may not cancel: it runs on, which costs only time.
      }
    }
    return done;
  }

  async rerunRuns(ids: number[]): Promise<number[]> {
    const started: number[] = [];
    for (const id of ids) {
      try {
        // Only the cancelled and failed jobs: the jobs that passed on this commit stand.
        await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/runs/${id}/rerun-failed-jobs`]);
        started.push(id);
      } catch {
        // Too old to rerun, or not allowed: the caller logs which did not start, and never asks again.
      }
    }
    return started;
  }

  async failures(sha: string): Promise<CiFailure[]> {
    const out: CiFailure[] = [];
    for (const run of (await this.checkRuns(sha)).filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? "") && r.id)) {
      const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/check-runs/${run.id}/annotations`, "-f", "per_page=100"]);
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
