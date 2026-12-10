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
  /**
   * The CI run the check belongs to (a GitHub Actions workflow run, a GitLab pipeline), where the
   * forge says. Reruns of a run keep its id. latestPerCheck ranks by it first: a superseded run's
   * checks, even ones created later (GitHub creates a cancelled run's never-started jobs at cancel
   * time), never outweigh a newer run's.
   */
  runId?: number;
  /** The commit the forge says the check ran on, where it reports one (GitHub's head_sha). */
  sha?: string;
  /**
   * For a cancelled check, whether any of its steps started, from the forge's own step data
   * (#260): false means no runner ever took the job, so it is runner capacity, not a result.
   * Undefined when the forge did not say; that is never read as "no runner".
   */
  started?: boolean;
  /**
   * When the check finished (ISO 8601), where the forge says. Orders several results of one check
   * name (#446) only where either has no id and they share no run (latestPerCheck).
   */
  completedAt?: string;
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
   * Start again runs that cancelRuns cancelled, when their commit turns out to land after all.
   * Each id is tried once; one that fails does not stop the rest. Returns the ids started.
   */
  rerunRuns?(ids: number[]): Promise<number[]>;
  /**
   * Start again exactly these jobs (by CheckRun.id), and only the jobs that depend on them: a
   * required job no runner took (#260). No other job of its run, failed or not, runs again. Each
   * id is tried once; one that fails does not stop the rest. Returns the ids started. Optional: a
   * forge with no per-job rerun, or no step data, never reruns a job for capacity.
   */
  rerunJobs?(ids: number[]): Promise<number[]>;
}

/**
 * The latest result of each check name, one run per name in first-seen order (#446). Several
 * results of one name are reruns or retries, and only the newest one says what the head's CI is:
 * an older success never outweighs a newer failure, nor an older failure a newer pass. The one rule:
 * the newest CI run first (CheckRun.runId, where both have one), then within a run the newest
 * attempt, then the newest check run. A superseded run never decides, even for checks created after
 * the newer run's (GitHub creates a cancelled run's never-started jobs at cancel time, with higher
 * ids). Within a run, or where either has no run id: one not finished is newer than every finished
 * one (a rerun in flight), the one in progress before one still queued; finished ones are ordered by
 * the forge's id, which a rerun attempt always raises; only where either has no id, by completion
 * time; else by the forge's order (the later one). Every verdict over a commit's checks
 * reads through this, never some()/every() over the raw list (guard: test/github/latest-check.test.ts).
 */
export function latestPerCheck(runs: CheckRun[]): CheckRun[] {
  const latest = new Map<string, CheckRun>();
  for (const r of runs) {
    const was = latest.get(r.name);
    if (!was || newer(r, was)) latest.set(r.name, r);
  }
  return [...latest.values()];
}

/**
 * The forge could not give every result on the commit (more than an adapter reads), so the latest
 * result of a check can't be told. Never green: ciWait says why (#446).
 */
export class UnreadableChecks extends Error {}

/** A commit's checks, the latest result of each name: the one way Orchid reads them (#446). */
export async function latestRuns(ci: CiSource, sha: string): Promise<CheckRun[]> {
  return latestPerCheck(await ci.checkRuns(sha));
}

/** Run statuses that mean the check waits for a runner (GitHub's queued, waiting, requested, pending). */
export const WAITING = new Set(["queued", "waiting", "requested", "pending"]);

/** Whether `b` is a later result of its check than `a`, which came before it in the forge's list. */
function newer(b: CheckRun, a: CheckRun): boolean {
  if (a.runId !== undefined && b.runId !== undefined && a.runId !== b.runId) return b.runId > a.runId;
  const live = (r: CheckRun) => (r.status === "completed" ? 0 : WAITING.has(r.status) ? 1 : 2);
  if (live(a) !== live(b)) return live(b) > live(a);
  if (a.id !== undefined && b.id !== undefined) return a.id === b.id || b.id > a.id;
  const ta = Date.parse(a.completedAt ?? ""), tb = Date.parse(b.completedAt ?? "");
  if (live(b) === 0 && !Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb > ta;
  return true;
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
      const body = JSON.parse(stdout) as { check_runs: { id?: number; name: string; status: string; conclusion: string | null; html_url?: string; head_sha?: string; completed_at?: string | null }[] };
      out.push(
        ...body.check_runs.map((c) => {
          // An Actions job's page is /actions/runs/<workflow run>/job/<job>; other apps' checks have no run.
          const run = /\/actions\/runs\/(\d+)\/job\//.exec(c.html_url ?? "")?.[1];
          return { id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url, ...(run ? { runId: Number(run) } : {}), ...(c.head_sha ? { sha: c.head_sha } : {}), ...(c.completed_at ? { completedAt: c.completed_at } : {}) };
        }),
      );
      if (body.check_runs.length < 100) break;
    }
    // A cancelled check: did any step start (#260)? An Actions check run's id is its job's id. A
    // check that is not an Actions job, or a read that fails, says nothing, so it stays a failure.
    for (const c of out.filter((r) => r.status === "completed" && r.conclusion === "cancelled" && r.id)) {
      try {
        const job = JSON.parse(await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/actions/jobs/${c.id}`])) as { runner_id?: number | null; runner_name?: string | null; steps?: { status?: string; conclusion?: string | null; started_at?: string | null }[] };
        // Never started only when no step shows a sign of running and no runner was assigned. Any
        // sign counts as started: a wrong "started" only leaves a failure as it was.
        const stepRan = (s: { status?: string; conclusion?: string | null; started_at?: string | null }) => !!s.started_at || s.status === "in_progress" || s.conclusion === "success" || s.conclusion === "failure";
        if (Array.isArray(job.steps)) c.started = job.steps.some(stepRan) || !!job.runner_id || !!job.runner_name;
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
        await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/runs/${id}/rerun`]);
        started.push(id);
      } catch {
        // Too old to rerun, or not allowed: the caller logs which did not start, and never asks again.
      }
    }
    return started;
  }

  async rerunJobs(ids: number[]): Promise<number[]> {
    const started: number[] = [];
    for (const id of ids) {
      try {
        // This job and the jobs that need it; no other job of its run.
        await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/actions/jobs/${id}/rerun`]);
        started.push(id);
      } catch {
        // Too old, its run still going, or not allowed: the caller reports a blocker and never asks again.
      }
    }
    return started;
  }

  async failures(sha: string): Promise<CiFailure[]> {
    const out: CiFailure[] = [];
    for (const run of latestPerCheck(await this.checkRuns(sha)).filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? "") && r.id)) {
      const stdout = await this.run(this.gh, ["api", "-X", "GET", `repos/${this.repo}/check-runs/${run.id}/annotations`, "-f", "per_page=100"]);
      const rows = JSON.parse(stdout) as { path?: string; title?: string | null; message?: string | null; annotation_level?: string }[];
      for (const a of rows.filter((x) => x.annotation_level === "failure")) out.push({ path: a.path, title: a.title ?? undefined, message: a.message ?? undefined, url: run.url });
    }
    return out;
  }
}

const PASSING = new Set(["success", "neutral", "skipped"]);

export type CiVerdict = { state: "none" } | { state: "pending"; waiting: string[] } | { state: "passed"; names: string[] } | { state: "failed"; failed: CheckRun[] };

export function ciVerdict(all: CheckRun[]): CiVerdict {
  if (!all.length) return { state: "none" };
  const runs = latestPerCheck(all);
  const failed = runs.filter((r) => r.status === "completed" && !PASSING.has(r.conclusion ?? ""));
  if (failed.length) return { state: "failed", failed };
  const waiting = runs.filter((r) => r.status !== "completed").map((r) => r.name);
  if (waiting.length) return { state: "pending", waiting };
  return { state: "passed", names: runs.map((r) => r.name) };
}
