import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { Project } from "../../src/ledger/project.js";
import { landReady } from "../../src/streams/land.js";
import { loadConfig } from "../../src/config.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";

/**
 * The shared fixtures of the stream merge tests (test/streams/merge*.test.ts, split by area so
 * their time spreads across workers, #362).
 *
 * Streams land on main only through a PR with green CI (issue #45). Each test runs the real
 * CLI on a temp repository with a bare remote and CI files, against the fake forge.
 */

export const UBUNTU = "ubuntu-latest · Node 22";

export class FakeCi implements CiSource {
  readonly runs = new Map<string, CheckRun[]>();
  /** Runs while the checks are read: a push that lands between the check and the merge. */
  onCheck?: () => void;
  async checkRuns(sha: string): Promise<CheckRun[]> {
    this.onCheck?.();
    return this.runs.get(sha) ?? [];
  }
  set(sha: string, conclusion: string | null, name = UBUNTU) {
    this.runs.set(sha, [{ name, status: conclusion ? "completed" : "in_progress", conclusion }]);
  }
  /** What Orchid cancelled (#339 P5), and started again: run ids are 1000 + the order cancelled. */
  readonly cancelled: { sha: string; branch: string; pr: number }[] = [];
  readonly rerun: number[] = [];
  async cancelRuns(o: { sha: string; branch: string; pr: number }) {
    this.cancelled.push(o);
    const live = (this.runs.get(o.sha) ?? []).filter((r) => r.status !== "completed");
    const out = live.map((r, i) => ({ id: 1000 + this.cancelled.length * 10 + i, name: r.name }));
    // As GitHub does: the cancelled checks report "cancelled", each its own job in its run, and a queued one never started a step.
    live.forEach((r, i) => {
      Object.assign(r, { status: "completed", conclusion: "cancelled", id: out[i]!.id, ...(r.status === "in_progress" ? {} : { started: false }) });
      this.runOfJob.set(out[i]!.id, out[i]!.id);
    });
    return out;
  }
  /** Run or job ids whose rerun the forge refuses. */
  readonly refuseRerun = new Set<number>();
  /** The run each job (CheckRun.id) belongs to: a run-level rerun restarts every job of the run, as GitHub's does. */
  readonly runOfJob = new Map<number, number>();
  /** Jobs started again one by one (#260). */
  readonly rerunJobIds: number[] = [];
  /** The jobs that need each job: a job rerun starts them again too, as GitHub's does (#527). */
  readonly dependents = new Map<number, number[]>();
  /** Queue a new attempt of the check with job id `job`, where it is. */
  private restartJob(job: number) {
    for (const [sha, list] of this.runs) {
      const r = list.find((x) => x.id === job);
      if (r) this.runs.set(sha, [...list, { name: r.name, status: "queued", conclusion: null, ...(r.runId !== undefined ? { runId: r.runId } : {}) }]);
    }
  }
  async rerunRuns(ids: number[]) {
    this.rerun.push(...ids);
    const started = ids.filter((id) => !this.refuseRerun.has(id));
    for (const id of started) for (const [job, run] of this.runOfJob) if (run === id) this.restartJob(job);
    return started;
  }
  async rerunJobs(ids: number[]) {
    this.rerunJobIds.push(...ids);
    const started = ids.filter((id) => !this.refuseRerun.has(id));
    for (const id of started) for (const job of [id, ...(this.dependents.get(id) ?? [])]) this.restartJob(job);
    return started;
  }
}

export interface World {
  repo: string;
  remote: string;
  pulls: FakePullRequests;
  ci: FakeCi;
  orchid: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
  ledger: () => Project["ledger"];
  head: () => string;
  commitOnBranch: (msg: string) => void;
}

/** A repo with an origin remote, CI files and a forge, a stream `parser` on orchid/parser with task T1 (issue #45). */
export async function world(config: Record<string, unknown> = {}): Promise<World> {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, gates: { pr_links: "block" }, merge: { requiredChecks: [UBUNTU] }, ...config }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ci");
  git(repo, "push", "-q", "origin", "main");
  const pulls = new FakePullRequests();
  pulls.headOf = (branch) => {
    try {
      return git(remote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  // Merging on the forge moves the remote's main to the PR's head (a fast-forward here).
  pulls.onMerge = (pr) => git(repo, "push", "-q", "origin", `${pr.headSha}:refs/heads/main`);
  const ci = new FakeCi();
  const orchid = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd: repo, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), pulls, ci });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  git(repo, "branch", "orchid/parser");
  const w: World = {
    repo,
    remote,
    pulls,
    ci,
    orchid,
    ledger: () => testProject(repo).ledger,
    head: () => git(repo, "rev-parse", "refs/heads/orchid/parser"),
    commitOnBranch: (msg) => {
      git(repo, "checkout", "-q", "orchid/parser");
      git(repo, "commit", "-q", "--allow-empty", "-m", msg);
      git(repo, "checkout", "-q", "main");
    },
  };
  w.commitOnBranch("feat: tokenizer");
  expect((await orchid("stream", "open", "parser", "--branch", "orchid/parser")).code).toBe(0);
  expect((await orchid("task", "add", "T1", "Tokenizer", "--stream", "parser", "--status", "planned", "--issue", "45")).code).toBe(0);
  mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
  writeFileSync(path.join(repo, ".orchid", "plans", "T1.md"), "# T1\nAn exception to ADR #46.\n");
  w.ledger().logEvent("adr.filed", { issue: 52, title: "Tokens", task: "T1" });
  return w;
}

export const finish = (w: World) => w.ledger().updateTask("T1", { status: "done" });

/** The landing environment of the world `w`: its ledger, config, forge and CI. */
export const landEnv = (w: World) => {
  const project = testProject(w.repo);
  return { ledger: project.ledger, root: w.repo, orchidDir: project.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: w.ci };
};

/** Commits `file` with `text` on the stream's branch, then returns to main. */
export const onBranch = (w: World, file: string, text: string) => {
  git(w.repo, "checkout", "-q", "orchid/parser");
  mkdirSync(path.dirname(path.join(w.repo, file)), { recursive: true });
  writeFileSync(path.join(w.repo, file), text);
  git(w.repo, "add", "-f", file);
  git(w.repo, "commit", "-q", "-m", `chore: ${file}`);
  git(w.repo, "checkout", "-q", "main");
};

/** main's doc map marks src/authority as before-merge; the branch then changes `file`. */
export const critical = async (file: string) => {
  const w = await world();
  mkdirSync(path.join(w.repo, "docs"), { recursive: true });
  const map = { areas: [{ name: "authority", code: ["src/authority/**"], docs: ["docs/authority.md"], review: "before-merge" }, { name: "parser", code: ["lexer.ts"], docs: ["README.md"] }] };
  writeFileSync(path.join(w.repo, "docs", "doc-map.json"), JSON.stringify(map));
  git(w.repo, "add", "docs/doc-map.json");
  git(w.repo, "commit", "-q", "-m", "docs: doc map");
  git(w.repo, "push", "-q", "origin", "main");
  git(w.repo, "fetch", "-q", "origin");
  git(w.repo, "checkout", "-q", "orchid/parser");
  git(w.repo, "merge", "-q", "--no-edit", "main");
  mkdirSync(path.dirname(path.join(w.repo, file)), { recursive: true });
  writeFileSync(path.join(w.repo, file), "export const x = 1;\n");
  git(w.repo, "add", file);
  git(w.repo, "commit", "-q", "-m", `feat: ${file}`);
  git(w.repo, "checkout", "-q", "main");
  finish(w);
  return w;
};

export const runIn = async (w: World, cwd: string, env: Record<string, string>, ...argv: string[]) => {
  const err: string[] = [];
  const out: string[] = [];
  let code: number;
  try {
    code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t), pulls: w.pulls, ci: w.ci, supervision: () => ({ running: false }) });
  } catch (e) {
    code = 1;
    err.push((e as Error).message);
  }
  return { code, out: out.join("\n"), err: err.join("\n") };
};
export const runAs = (w: World, env: Record<string, string>, ...argv: string[]) => runIn(w, w.repo, env, ...argv);
/** The owner registers a reviewer of `stream` with `session`; its worktree, where it runs. */
export const reviewer = async (w: World, stream: string, session: string) => {
  const r = await w.orchid("agent", "register", "--role", "worker", "--kind", "reviewer", "--review", stream, "--session", session, "--json");
  expect(r.code, r.err).toBe(0);
  const a = JSON.parse(r.out) as { id: string; worktree_path: string };
  return { id: a.id, place: a.worktree_path, as: (...argv: string[]) => runIn(w, a.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session }, ...argv) };
};
/** A critical PR held for its pre-merge review of the current head. */
export const heldForReview = async () => {
  const w = await critical("src/authority/grant.ts");
  const env = landEnv(w);
  await landReady(env);
  w.ci.set(w.head(), "success");
  expect((await landReady(env))[0]!.lines.join(" ")).toContain("waits for a blind review");
  return { w, env };
};

/** A worker of the stream under review, in a worktree of its own, with session `session`. */
export const streamWorker = async (w: World, session: string) => {
  const place = path.join(tempDir(), "wt");
  git(w.repo, "worktree", "add", "-q", "--detach", place, "orchid/parser");
  const r = await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--worktree", place, "--session", session, "--json");
  expect(r.code, r.err).toBe(0);
  const id = (JSON.parse(r.out) as { id: string }).id;
  return { id, place, as: (...argv: string[]) => runIn(w, place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session }, ...argv) };
};

export const BLIND = "orchid:blind-reviewer";
export const ORCH = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
/** Claude Code's SubagentStart hook (or something posing as it) with `env`, while `sup` says whether a supervisor runs. */
export const subagentStart = (w: World, env: Record<string, string>, payload: Record<string, unknown>, more: Partial<Parameters<typeof runCli>[1]> = {}) =>
  runCli(["hook", "subagent-start"], { cwd: w.repo, env, out: () => {}, err: () => {}, stdin: async () => JSON.stringify(payload), pulls: w.pulls, ci: w.ci, supervision: () => ({ running: false }), ...more });
/** The orchestrator registers a reviewer of parser with no session, and asks to spawn it. */
export const spawnedReviewer = async (w: World, ledger: Project["ledger"]) => {
  const r = await runAs(w, ORCH, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", "--json");
  expect(r.code, r.err).toBe(0);
  const rev = JSON.parse(r.out) as { id: string; worktree_path: string };
  ledger.logEvent("agent.spawn_requested", { id: rev.id }, "hook");
  return { ...rev, done: (session: string) => runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session }, "review", "done", "parser") };
};
export const RUNNING = { running: true as const, pid: process.pid, token: null, discord: false, at: new Date().toISOString(), cgroup: null };
