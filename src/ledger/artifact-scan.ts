import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { ScanLimits } from "./scan-budget.js";

/**
 * The share check (artifactProblem) run where a file that decodes to too much cannot hurt the daemon
 * (#317: untrusted decoding inside the daemon). Agents' `orchid share` runs in the daemon's process
 * (src/daemon/agent-call.ts), so the check runs in a worker thread with its own heap limit and a
 * wall-clock limit. The ScanBudget inside makes ordinary refusals fast and plain; the worker is the
 * backstop for what the budget misses. A worker that runs out of memory, crashes or runs out of time
 * counts as a refusal (fail closed), with a plain reason. The daemon never runs the check in-process:
 * a test holds artifactProblem to this module and the worker.
 */

export interface ScanOptions {
  /** Wall-clock limit for the whole check. */
  timeoutMs?: number;
  /** The worker's heap limit (V8's old generation), in MB. */
  heapMb?: number;
  /** The ScanBudget's limits (bytes, work). */
  limits?: Partial<ScanLimits>;
}

export const SCAN_TIMEOUT_MS = 60_000;
export const SCAN_HEAP_MB = 1024;

/** The worker's file next to this one, and how to start it: from the TypeScript sources (tests) through tsx. */
function workerEntry(): { file: string; execArgv: string[] } {
  const here = fileURLToPath(import.meta.url);
  const ext = path.extname(here);
  const file = path.join(path.dirname(here), `artifact-scan-worker${ext}`);
  if (ext !== ".ts") return { file, execArgv: [] };
  return { file, execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href] };
}

/** Why `bytes` (a file called `name`) must not leave this machine, or undefined; checked in a worker. */
export function scanArtifact(name: string, bytes: Buffer, options: ScanOptions = {}): Promise<string | undefined> {
  const label = path.basename(name);
  const timeoutMs = options.timeoutMs ?? SCAN_TIMEOUT_MS;
  const { file, execArgv } = workerEntry();
  return new Promise((resolve) => {
    let done = false;
    const finish = (problem: string | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(problem);
    };
    const worker = new Worker(file, {
      workerData: { name, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), limits: options.limits ?? {} },
      execArgv,
      env: {},
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: options.heapMb ?? SCAN_HEAP_MB, maxYoungGenerationSizeMb: 64, stackSizeMb: 8 },
    });
    const timer = setTimeout(() => finish(`${label} took longer than ${Math.round(timeoutMs / 1000)} s to check, so it isn't shared. Share a smaller or simpler file.`), timeoutMs);
    worker.on("message", (m: { problem: string | null }) => finish(m.problem ?? undefined));
    worker.on("error", (err: Error & { code?: string }) =>
      finish(
        err.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? `${label} needs more memory to check than Orchid allows, so it isn't shared. Share a smaller or simpler file.`
          : `Orchid could not finish checking ${label} (${err.message}), so it isn't shared.`,
      ),
    );
    worker.on("exit", (code) => finish(`Orchid could not finish checking ${label} (the check stopped with code ${code}), so it isn't shared.`));
  });
}
