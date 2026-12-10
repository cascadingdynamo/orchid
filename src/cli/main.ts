#!/usr/bin/env node
import path from "node:path";
import { processVerdict } from "../authority/os.js";
import { runCli } from "./app.js";
import { runThroughDaemon, sendsToDaemon } from "./agent-client.js";
import { appendLog, endOnClosedPipe, keepRunningOnClosedPipe, runsDaemon } from "./pipes.js";

const argv = process.argv.slice(2);
const closed = new Set<NodeJS.WriteStream>();
let logFile: string | undefined;
/** The daemon's output once its terminal or log reader has gone: appended to a file in Orchid's home. */
const toLog = (text: string) => appendLog(logFile!, `${new Date().toISOString()} ${text}`);
if (runsDaemon(argv)) {
  // `orchid supervise` (keeper and child) never stops because a pipe closed (#271).
  const { orchidHome } = await import("../update/update.js");
  logFile = path.join(orchidHome(process.env), "supervise.log");
  keepRunningOnClosedPipe([process.stdout, process.stderr], (stream) => {
    closed.add(stream);
    toLog(`Orchid's ${stream === process.stdout ? "output" : "error output"} pipe closed (pid ${process.pid}); it keeps running and writes here instead.`);
  });
} else {
  // `orchid ... | head -1`: a reader that closes early ends the command with 141, as SIGPIPE would.
  endOnClosedPipe([process.stdout, process.stderr], (code) => process.exit(code));
}

const write = (stream: NodeJS.WriteStream) => (text: string) => (closed.has(stream) ? toLog(text) : stream.write(text + "\n"));
const deps = {
  cwd: process.cwd(),
  env: process.env,
  out: write(process.stdout),
  err: write(process.stderr),
};
// An agent's command is carried out by the daemon, which holds the ledger and the owner's logins
// that the agent's sandbox keeps out of its reach (src/daemon/rpc.ts).
const code = sendsToDaemon(argv, deps.env) ? await runThroughDaemon(argv, deps) : await runCli(argv, { ...deps, processCheck: (sup) => processVerdict(sup) });
process.exitCode = code;
// `orchid supervise` that failed ends, whatever it left open (a socket, a timer): a daemon or
// keeper that failed must never sit there silent (#489). A second lets its last lines drain; the
// timer is unref'd, so a process with nothing left open ends at once.
if (code !== 0 && runsDaemon(argv)) setTimeout(() => process.exit(code), 1000).unref();
