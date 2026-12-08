import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { measureRework } from "../streams/rework.js";
import type { MeasureTask } from "./task.js";

/**
 * Grade a finished run the same way for every arm (#107). The run's working tree is copied to a
 * temporary folder (without `.git` and `.orchid`), the task's visible tests run there as the agent
 * left them, then the task's `hidden/` folder replaces any `hidden/` in the copy and the hidden and
 * regression tests run. The run's own repository is never changed.
 */

export interface TestResult {
  /** The command's exit code; null when it did not finish (timed out or could not start). */
  exit: number | null;
  /** From the TAP summary (`# pass`, `# fail` plus `# cancelled`); null when there was none. */
  passed: number | null;
  failed: number | null;
  timedOut: boolean;
}

export interface Grade {
  /** The hidden tests all passed. */
  verified: boolean;
  visible: TestResult;
  hidden: TestResult;
  /** Null for a task with no regression tests. */
  regression: TestResult | null;
  /** Commits since the starter that change lines an earlier commit of the run added (src/streams/rework.ts). */
  rework: { rework: number; total: number } | null;
}

const TAP_COUNT = (name: string, out: string): number | null => {
  const all = [...out.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, "gm"))];
  return all.length ? Number(all.at(-1)![1]) : null;
};

/** Pass and fail counts from Node's TAP reporter's summary. */
export function tapCounts(out: string): { passed: number | null; failed: number | null } {
  const passed = TAP_COUNT("pass", out);
  const failed = TAP_COUNT("fail", out);
  const cancelled = TAP_COUNT("cancelled", out) ?? 0;
  return { passed, failed: failed === null ? null : failed + cancelled };
}

function runTest(command: string[], cwd: string, timeoutMs: number): TestResult {
  const [cmd, ...args] = command;
  const r = spawnSync(cmd === "node" ? process.execPath : cmd!, args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { exit: r.status, ...tapCounts(r.stdout ?? ""), timedOut };
}

const SKIP = new Set([".git", ".orchid"]);

export function gradeRun(task: MeasureTask, repo: string, startCommit: string | undefined, options: { timeoutMs?: number } = {}): Grade {
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const tmp = mkdtempSync(path.join(os.tmpdir(), "orchid-grade-"));
  const tree = path.join(tmp, "tree");
  try {
    cpSync(repo, tree, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) || path.resolve(src) === path.resolve(repo) });
    const visible = runTest(task.visibleTest, tree, timeoutMs);
    rmSync(path.join(tree, "hidden"), { recursive: true, force: true });
    cpSync(path.join(task.dir, "hidden"), path.join(tree, "hidden"), { recursive: true });
    const hidden = runTest(task.hiddenTest, tree, timeoutMs);
    const regression = task.regressionTest ? runTest(task.regressionTest, tree, timeoutMs) : null;
    const r = startCommit ? measureRework(repo, startCommit, "HEAD") : undefined;
    return {
      verified: hidden.exit === 0 && hidden.failed === 0 && (hidden.passed ?? 0) > 0,
      visible,
      hidden,
      regression,
      rework: r ? { rework: r.rework, total: r.total } : null,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
