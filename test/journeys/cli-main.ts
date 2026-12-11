import { readFileSync } from "node:fs";
import path from "node:path";
import { processVerdict } from "../../src/authority/os.js";
import { runCli, type CliDeps } from "../../src/cli/app.js";
import { runThroughDaemon, sendsToDaemon } from "../../src/cli/agent-client.js";
import { appendLog, endOnClosedPipe, keepRunningOnClosedPipe, runsDaemon } from "../../src/cli/pipes.js";

/**
 * What src/cli/main.ts does, step for step, with the harness's own dependencies added: the real
 * CLI process, its pipes and exit handling, with only the child's spawn (entry.ts) or the model
 * (child.ts) swapped. Kept as close to main.ts as a copy can be; test/journeys/harness.test.ts compares them.
 */
export async function runLikeMain(argv: string[], extra: Partial<CliDeps>): Promise<void> {
  const closed = new Set<NodeJS.WriteStream>();
  let logFile: string | undefined;
  const toLog = (text: string) => appendLog(logFile!, `${new Date().toISOString()} ${text}`);
  if (runsDaemon(argv)) {
    const { orchidHome } = await import("../../src/update/update.js");
    logFile = path.join(orchidHome(process.env), "supervise.log");
    keepRunningOnClosedPipe([process.stdout, process.stderr], (stream) => {
      closed.add(stream);
      toLog(`Orchid's ${stream === process.stdout ? "output" : "error output"} pipe closed (pid ${process.pid}); it keeps running and writes here instead.`);
    });
  } else {
    endOnClosedPipe([process.stdout, process.stderr], (code) => process.exit(code));
  }
  const write = (stream: NodeJS.WriteStream) => (text: string) => (closed.has(stream) ? toLog(text) : stream.write(text + "\n"));
  const deps = { cwd: process.cwd(), env: process.env, out: write(process.stdout), err: write(process.stderr) };
  const code = sendsToDaemon(argv, deps.env) ? await runThroughDaemon(argv, deps) : await runCli(argv, { ...deps, processCheck: (sup) => processVerdict(sup), ...extra });
  process.exitCode = code;
  if (code !== 0 && runsDaemon(argv)) setTimeout(() => process.exit(code), 1000).unref();
}

/** The harness's options for one journey process, read from `<dir>/journey.json` (never from the environment). */
export interface JourneyOptions {
  /** The fake orchestrator's script (test/journeys/fake-runner.ts). */
  script: "quiet" | "busy";
  /** Where the fake orchestrator records what it receives. */
  received: string;
}

/** `--journey <dir> -- <orchid argv>` split into the options and the CLI's own arguments. */
export function journeyArgs(argv: string[]): { dir: string; options: JourneyOptions; cli: string[] } {
  const at = argv.indexOf("--");
  if (argv[0] !== "--journey" || !argv[1] || at !== 2) throw new Error("usage: entry.ts --journey <dir> -- <orchid arguments>");
  const dir = argv[1];
  return { dir, options: JSON.parse(readFileSync(path.join(dir, "journey.json"), "utf8")) as JourneyOptions, cli: argv.slice(3) };
}
