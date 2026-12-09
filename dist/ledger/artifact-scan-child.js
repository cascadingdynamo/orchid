import { Worker } from "node:worker_threads";
import { SCAN_POLL_MS, scanEntry } from "./artifact-scan.js";
// The daemon went away (killed, crashed, or done with this check): stop at once, worker and all,
// rather than finish a check nobody will read.
process.on("disconnect", () => process.exit(1));
process.once("message", (job) => {
    let done = false;
    const send = (m) => process.send(m);
    const report = setInterval(() => send({ rss: process.memoryUsage.rss() }), SCAN_POLL_MS);
    send({ rss: process.memoryUsage.rss() });
    const finish = (m) => {
        if (done)
            return;
        done = true;
        clearInterval(report);
        process.send(m, () => process.exit(0));
    };
    const { file, execArgv } = scanEntry("artifact-scan-worker");
    // The bytes move to the worker rather than being copied, where their buffer can be moved.
    const whole = job.bytes.byteOffset === 0 && job.bytes.byteLength === job.bytes.buffer.byteLength && job.bytes.buffer instanceof ArrayBuffer;
    const worker = new Worker(file, {
        workerData: { name: job.name, bytes: job.bytes, limits: job.limits },
        transferList: whole ? [job.bytes.buffer] : [],
        execArgv,
        env: {},
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: job.heapMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 8 },
    });
    worker.on("message", (m) => finish({ problem: m.problem }));
    worker.on("error", (err) => finish(err.code === "ERR_WORKER_OUT_OF_MEMORY" ? { memory: true } : { error: err.message }));
    worker.on("exit", (code) => finish({ error: `the check stopped with code ${code}` }));
});
