import { parentPort, workerData } from "node:worker_threads";
import { artifactProblem } from "./artifacts.js";
import type { ScanLimits } from "./scan-budget.js";

/** The share check, run in a worker of its own process (artifact-scan-child.ts): it posts the refusal, or null to share. */
const input = workerData as { name: string; bytes: Uint8Array; limits: Partial<ScanLimits> };
const bytes = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
parentPort!.postMessage({ problem: artifactProblem(input.name, bytes, input.limits) ?? null });
