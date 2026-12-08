import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
export const SCAN_TIMEOUT_MS = 60_000;
export const SCAN_HEAP_MB = 1024;
/** The worker's file next to this one, and how to start it: from the TypeScript sources (tests) through tsx. */
function workerEntry() {
    const here = fileURLToPath(import.meta.url);
    const ext = path.extname(here);
    const file = path.join(path.dirname(here), `artifact-scan-worker${ext}`);
    if (ext !== ".ts")
        return { file, execArgv: [] };
    return { file, execArgv: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href] };
}
/** Why `bytes` (a file called `name`) must not leave this machine, or undefined; checked in a worker. */
export function scanArtifact(name, bytes, options = {}) {
    const label = path.basename(name);
    const timeoutMs = options.timeoutMs ?? SCAN_TIMEOUT_MS;
    const { file, execArgv } = workerEntry();
    return new Promise((resolve) => {
        let done = false;
        const finish = (problem) => {
            if (done)
                return;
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
        worker.on("message", (m) => finish(m.problem ?? undefined));
        worker.on("error", (err) => finish(err.code === "ERR_WORKER_OUT_OF_MEMORY"
            ? `${label} needs more memory to check than Orchid allows, so it isn't shared. Share a smaller or simpler file.`
            : `Orchid could not finish checking ${label} (${err.message}), so it isn't shared.`));
        worker.on("exit", (code) => finish(`Orchid could not finish checking ${label} (the check stopped with code ${code}), so it isn't shared.`));
    });
}
