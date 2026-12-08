#!/usr/bin/env node
import { processVerdict } from "../authority/os.js";
import { runCli } from "./app.js";
import { runThroughDaemon, sendsToDaemon } from "./agent-client.js";
import { endQuietlyOnClosedPipe } from "./pipes.js";

// `orchid ... | head -1`: a reader that closes early ends the command quietly (#271).
endQuietlyOnClosedPipe([process.stdout, process.stderr], (code) => process.exit(code));

const deps = {
  cwd: process.cwd(),
  env: process.env,
  out: (text: string) => process.stdout.write(text + "\n"),
  err: (text: string) => process.stderr.write(text + "\n"),
};
const argv = process.argv.slice(2);
// An agent's command is carried out by the daemon, which holds the ledger and the owner's logins
// that the agent's sandbox keeps out of its reach (src/daemon/rpc.ts).
const code = sendsToDaemon(argv, deps.env) ? await runThroughDaemon(argv, deps) : await runCli(argv, { ...deps, processCheck: (sup) => processVerdict(sup) });
process.exitCode = code;
