import { parentPort, workerData } from "node:worker_threads";
import { artifactProblem } from "./artifacts.js";
/** The share check, run in a worker by artifact-scan.ts: it posts the refusal, or null to share. */
const input = workerData;
const bytes = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
parentPort.postMessage({ problem: artifactProblem(input.name, bytes, input.limits) ?? null });
