import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import type { Agent, Ledger } from "../src/ledger/ledger.js";
import { recordSelfCheck } from "../src/ledger/selfcheck.js";
import type { Liveness, SessionProbe } from "../src/ledger/reconcile.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

export function tempDir(prefix = "orchid-test-"): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A real git repository with one commit, inside a temp dir. Returns the repo root. */
export function tempRepo(): string {
  const parent = tempDir();
  const repo = path.join(parent, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "test\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Add a linked worktree on a new branch next to the repo. Returns its path. */
export function addWorktree(repo: string, name: string): string {
  const wt = path.join(path.dirname(repo), name);
  git(repo, "worktree", "add", "-q", "-b", `feat/${name}`, wt);
  return realpathSync(wt);
}

export class FakeSessionProbe implements SessionProbe {
  constructor(private readonly states: Record<string, Liveness> = {}) {}
  set(agentId: string, state: Liveness) {
    this.states[agentId] = state;
  }
  liveness(agent: Agent): Liveness {
    return this.states[agent.id] ?? "unknown";
  }
}

/** A complete done self-check, for tests about other gates. */
export function selfChecked(ledger: Ledger, task: string): void {
  const mode = (n: number) => ({ text: `failure ${n}`, proof: `test ${n}` });
  recordSelfCheck(ledger, task, { doneWhen: [], failureModes: [mode(1), mode(2), mode(3)], docPromises: [] }, "test");
}
