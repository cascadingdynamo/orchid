import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ScanLimits } from "./scan-budget.js";

/**
 * The share check (artifactProblem) run where a file that decodes to too much cannot hurt the daemon
 * (#317: untrusted decoding inside the daemon). Agents' `orchid share` runs in the daemon's process
 * (src/daemon/agent-call.ts), so the check runs in a child process whose memory the daemon bounds
 * from outside: it reads the child's resident memory (on Linux from /proc, everywhere from what the
 * child's main thread reports while the check runs in its worker thread) and kills the child over
 * SCAN_RSS_MB, or past the time limit. A worker thread's heap limit alone missed Buffers, which live
 * outside V8's heap (#288 review, round 4: 1.4 GB for an ASCII85 stream, 2 GB for 300,000 Flate
 * streams). One check runs at a time per daemon: the rest wait their turn (inScanTurn), so several
 * shares at once never add up past the bound, and a waiting share holds no file bytes.
 *
 * The ScanBudget inside makes ordinary refusals fast and plain; the bound is the backstop for what
 * the budget misses. A child that runs out of memory, crashes or runs out of time counts as a refusal
 * (fail closed), with a plain reason. The daemon never runs the check in-process: a test holds
 * artifactProblem to the worker, and the worker to the child.
 */

export interface ScanOptions {
  /** Wall-clock limit for the check, from when its child starts. */
  timeoutMs?: number;
  /** The worker's heap limit (V8's old generation), in MB. */
  heapMb?: number;
  /** The child's resident memory limit, in MB: over it the child is killed and the file refused. */
  rssMb?: number;
  /** The ScanBudget's limits (bytes, work). */
  limits?: Partial<ScanLimits>;
}

export interface ScanResult {
  /** Why the file must not be shared, or undefined to share it. */
  problem?: string;
  /** The child's highest resident memory the daemon saw, in MB. */
  peakRssMb: number;
  /** When the check's child started (Date.now()), after its wait in the queue. */
  startedAt: number;
  /** How long the check ran, in ms (not counting its wait in the queue). */
  ms: number;
}

export const SCAN_TIMEOUT_MS = 60_000;
export const SCAN_HEAP_MB = 384;
export const SCAN_RSS_MB = 512;
/** How often the daemon reads the child's memory, and how often the child reports it. */
export const SCAN_POLL_MS = 20;
/** A child that stops reporting for this long (a hung main thread) is killed: its memory is no longer known. */
const SILENT_MS = 5_000;

/** A file next to this one, and how to start it: from the TypeScript sources (tests) through tsx. */
export function scanEntry(base: "artifact-scan-worker" | "artifact-scan-child"): { file: string; execArgv: string[] } {
  const here = fileURLToPath(import.meta.url);
  const ext = path.extname(here);
  const file = path.join(path.dirname(here), `${base}${ext}`);
  if (ext !== ".ts") return { file, execArgv: [] };
  return { file, execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href] };
}

/** A process's resident memory in bytes from /proc (Linux), or undefined where there is none. */
export function procRss(pid: number | undefined): number | undefined {
  if (pid === undefined || process.platform !== "linux") return undefined;
  try {
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

/** The environment the child gets: nothing of the daemon's (no secrets), only what Node needs to start. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["SystemRoot", "TMPDIR", "TEMP", "TMP"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

/** The checks waiting or running: one at a time per process. */
let queue: Promise<unknown> = Promise.resolve();
/** How many checks are waiting for their turn (not counting the one running). */
let waiting = 0;

/**
 * The most checks that wait for their turn; past it a share is refused as busy. A waiting check
 * holds no file bytes (readArtifact reads the file when its turn comes), so this bounds the
 * waiting callers, not memory.
 */
export const SCAN_QUEUE_MAX = 8;

/** Too many checks already wait: the share is refused, to be tried again. */
export class ScanBusy extends Error {
  override name = "ScanBusy";
  constructor(label: string) {
    super(`Orchid is busy checking other shared files, so ${label} isn't shared. Try again in a minute.`);
  }
}

/** Run the check of one file (the bytes in hand); only given out inside a turn. */
export type CheckNow = (name: string, bytes: Buffer, options?: ScanOptions) => Promise<ScanResult>;

/**
 * Run `fn` when this check's turn comes, one at a time per process, with `check` to run the check
 * itself. Anything `fn` needs to read (the file's bytes) it reads then, so a check that waits holds
 * nothing. Refused with ScanBusy when SCAN_QUEUE_MAX checks already wait.
 */
export function inScanTurn<T>(label: string, fn: (check: CheckNow) => Promise<T>): Promise<T> {
  if (waiting >= SCAN_QUEUE_MAX) return Promise.reject(new ScanBusy(path.basename(label)));
  waiting++;
  const run = queue.then(() => {
    waiting--;
    return fn(runChild);
  });
  queue = run.catch(() => undefined);
  return run;
}

/** Why `bytes` (a file called `name`) must not leave this machine, or undefined; checked in a bounded child, one at a time. */
export function scanArtifact(name: string, bytes: Buffer, options: ScanOptions = {}): Promise<string | undefined> {
  return scanArtifactMeasured(name, bytes, options).then((r) => r.problem);
}

/** scanArtifact, with the child's peak memory and time as the daemon measured them. */
export function scanArtifactMeasured(name: string, bytes: Buffer, options: ScanOptions = {}): Promise<ScanResult> {
  return inScanTurn(name, (check) => check(name, bytes, options)).catch((err: unknown) => {
    if (err instanceof ScanBusy) return { problem: err.message, peakRssMb: 0, startedAt: Date.now(), ms: 0 };
    throw err;
  });
}

function runChild(name: string, bytes: Buffer, options: ScanOptions = {}): Promise<ScanResult> {
  const label = path.basename(name);
  const timeoutMs = options.timeoutMs ?? SCAN_TIMEOUT_MS;
  const cap = (options.rssMb ?? SCAN_RSS_MB) * 1048576;
  const heapMb = options.heapMb ?? SCAN_HEAP_MB;
  const { file, execArgv } = scanEntry("artifact-scan-child");
  const started = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let peak = 0;
    let reported = 0;
    let lastReport: number | undefined;
    const child = fork(file, [], { execArgv: [...execArgv, "--max-old-space-size=128"], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], env: childEnv() });
    const finish = (problem: string | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      child.kill("SIGKILL");
      resolve({ problem, peakRssMb: Math.round(peak / 1048576), startedAt: started, ms: Date.now() - started });
    };
    const tooBig = `${label} needs more memory to check than Orchid allows, so it isn't shared. Share a smaller or simpler file.`;
    const measure = () => {
      const rss = Math.max(procRss(child.pid) ?? 0, reported);
      peak = Math.max(peak, rss);
      if (rss > cap) finish(tooBig);
      else if (lastReport !== undefined && process.platform !== "linux" && Date.now() - lastReport > SILENT_MS) finish(`Orchid could not finish checking ${label} (the check stopped reporting its memory), so it isn't shared.`);
    };
    const poll = setInterval(measure, SCAN_POLL_MS);
    const timer = setTimeout(() => finish(`${label} took longer than ${Math.round(timeoutMs / 1000)} s to check, so it isn't shared. Share a smaller or simpler file.`), timeoutMs);
    child.on("message", (m: { rss?: number; problem?: string | null; memory?: boolean; error?: string }) => {
      if (typeof m.rss === "number") {
        reported = m.rss;
        lastReport = Date.now();
        measure();
        return;
      }
      measure();
      if (m.memory) finish(tooBig);
      else if (m.error !== undefined) finish(`Orchid could not finish checking ${label} (${m.error}), so it isn't shared.`);
      else finish(m.problem ?? undefined);
    });
    child.on("error", (err) => finish(`Orchid could not finish checking ${label} (${err.message}), so it isn't shared.`));
    child.on("exit", (code, signal) => finish(`Orchid could not finish checking ${label} (the check stopped with ${signal ?? `code ${code}`}), so it isn't shared.`));
    child.send({ name, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), limits: options.limits ?? {}, heapMb });
  });
}
