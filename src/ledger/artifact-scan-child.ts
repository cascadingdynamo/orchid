import { Worker } from "node:worker_threads";
import { SCAN_POLL_MS, scanEntry } from "./artifact-scan.js";
import type { ScanLimits } from "./scan-budget.js";

/**
 * The share check's own process, started by artifact-scan.ts (one per check). Its main thread only
 * reports the process's resident memory to the daemon, which kills it over the limit; the check
 * itself runs in a worker thread with a heap limit, so the main thread stays free to report.
 */
interface Job {
  name: string;
  bytes: Uint8Array;
  limits: Partial<ScanLimits>;
  heapMb: number;
}

// The daemon went away (killed, crashed, or done with this check): stop at once, worker and all,
// rather than finish a check nobody will read.
process.on("disconnect", () => process.exit(1));

process.once("message", (job: Job) => {
  let done = false;
  const send = (m: object) => process.send!(m);
  const report = setInterval(() => send({ rss: process.memoryUsage.rss() }), SCAN_POLL_MS);
  send({ rss: process.memoryUsage.rss() });
  const finish = (m: object) => {
    if (done) return;
    done = true;
    clearInterval(report);
    process.send!(m, () => process.exit(0));
  };
  const { file, execArgv } = scanEntry("artifact-scan-worker");
  // The bytes move to the worker rather than being copied, where their buffer can be moved.
  const whole = job.bytes.byteOffset === 0 && job.bytes.byteLength === job.bytes.buffer.byteLength && job.bytes.buffer instanceof ArrayBuffer;
  const worker = new Worker(file, {
    workerData: { name: job.name, bytes: job.bytes, limits: job.limits },
    transferList: whole ? [job.bytes.buffer as ArrayBuffer] : [],
    execArgv,
    env: {},
    stdout: true,
    stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: job.heapMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 8 },
  });
  worker.on("message", (m: { problem: string | null }) => finish({ problem: m.problem }));
  worker.on("error", (err: Error & { code?: string }) => finish(err.code === "ERR_WORKER_OUT_OF_MEMORY" ? { memory: true } : { error: err.message }));
  worker.on("exit", (code) => finish({ error: `the check stopped with code ${code}` }));
});
