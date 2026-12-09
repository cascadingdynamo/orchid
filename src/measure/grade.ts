import { spawn, spawnSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { measureRework } from "../streams/rework.js";
import type { MeasureTask } from "./task.js";
import { programPath } from "../fs/program.js";
import { windowsProgram } from "../shell/system-program.js";

/**
 * Grade a finished run the same way for every arm (#107). The run's working tree is copied to a
 * temporary folder (without `.git` and `.orchid`), the task's visible tests run there as the agent
 * left them, then the hidden tests (from the private copy `prepare` made, never the repository's)
 * replace any `hidden/` in the copy, and the hidden and regression tests run. The run's own
 * repository is never changed.
 *
 * The graded code is the agent's, and it is not sandboxed beyond this: each command runs in its
 * own process group, killed whole on timeout, with only PATH, the Node variables and a throwaway
 * HOME and temp folder in its environment (no secrets, no real home).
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
  /** Symbolic links left out of the copy because they are absolute or point outside the run's tree. */
  skippedLinks: number;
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

/** The environment graded code runs with: PATH and the Node variables, a throwaway home and temp folder. */
export function gradeEnv(parent: NodeJS.ProcessEnv, home: string, tmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    if (/^(PATH|NODE_[A-Z0-9_]*)$/i.test(k) && !/TOKEN|SECRET|KEY|AUTH/i.test(k)) env[k] = v;
    // Windows cannot start processes without these.
    if (process.platform === "win32" && /^(SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(k)) env[k] = v;
  }
  return env;
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync(windowsProgram("System32\\taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Run one test command in its own process group; on timeout, and once it ends, the whole group is killed. */
export function runTest(command: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<TestResult> {
  const [cmd, ...args] = command;
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd === "node" ? process.execPath : programPath(cmd!), args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const finish = (exit: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(child.pid);
      resolve({ exit: timedOut ? null : exit, ...tapCounts(out), timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
      // A process outside the group may still hold the pipes open: settle without waiting for it.
      setTimeout(() => finish(null), 2000).unref();
    }, timeoutMs);
    child.stdout!.setEncoding("utf8").on("data", (d: string) => {
      if (out.length < 64 * 1024 * 1024) out += d;
    });
    child.stderr!.resume();
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

const SKIP = new Set([".git", ".orchid"]);

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Copy `repo` to `dest`. Links are copied as links, never followed; a link that is absolute or
 * resolves outside the tree is left out, so graded code cannot reach files beside the run through it.
 */
export function copyTree(repo: string, dest: string): { skippedLinks: number } {
  const root = path.resolve(repo);
  let skippedLinks = 0;
  cpSync(root, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const abs = path.resolve(src);
      if (abs === root) return true;
      if (SKIP.has(path.basename(abs))) return false;
      if (!lstatSync(abs).isSymbolicLink()) return true;
      const target = readlinkSync(abs);
      if (path.isAbsolute(target) || !inside(root, path.resolve(path.dirname(abs), target))) {
        skippedLinks++;
        return false;
      }
      return true;
    },
  });
  return { skippedLinks };
}

export interface GradeOptions {
  /** The private copy of the task's hidden tests (see prepareRun). */
  hiddenDir: string;
  timeoutMs?: number;
  /** The environment the graded code's variables are picked from; default this process's. */
  env?: NodeJS.ProcessEnv;
}

export async function gradeRun(task: MeasureTask, repo: string, startCommit: string | undefined, options: GradeOptions): Promise<Grade> {
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const tmp = mkdtempSync(path.join(os.tmpdir(), "orchid-grade-"));
  const tree = path.join(tmp, "tree");
  const home = path.join(tmp, "home");
  const temp = path.join(tmp, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  const env = gradeEnv(options.env ?? process.env, home, temp);
  try {
    const { skippedLinks } = copyTree(repo, tree);
    const visible = await runTest(task.visibleTest, tree, env, timeoutMs);
    rmSync(path.join(tree, "hidden"), { recursive: true, force: true });
    cpSync(options.hiddenDir, path.join(tree, "hidden"), { recursive: true });
    const hidden = await runTest(task.hiddenTest, tree, env, timeoutMs);
    const regression = task.regressionTest ? await runTest(task.regressionTest, tree, env, timeoutMs) : null;
    const r = startCommit ? measureRework(repo, startCommit, "HEAD") : undefined;
    return {
      verified: hidden.exit === 0 && hidden.failed === 0 && (hidden.passed ?? 0) > 0,
      visible,
      hidden,
      regression,
      rework: r ? { rework: r.rework, total: r.total } : null,
      skippedLinks,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
