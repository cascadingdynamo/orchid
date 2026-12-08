/**
 * Measure Orchid as a harness (#107; protocol in docs/measurements/README.md). Not shipped, and
 * it starts no Claude session: the owner runs each arm by hand between prepare and collect.
 *
 *   npx tsx scripts/measure.ts prepare <task> <arm> [--out <runs folder>]
 *   npx tsx scripts/measure.ts collect <run folder> [--ledger <file>] [--transcript <file>]... [--projects <folder>]
 *   npx tsx scripts/measure.ts report [<runs folder>] [--out <file>]
 *
 * The runs folder defaults to ~/orchid-measure, outside any repository: Claude Code reads the
 * CLAUDE.md files of the folders above where it starts, and this repository's must not reach a run.
 */
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderReport } from "../src/measure/report.js";
import { collectRun, listRuns, prepareRun } from "../src/measure/run.js";
import { loadTask } from "../src/measure/task.js";

const TASKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "measure", "tasks");
const RUNS = path.join(os.homedir(), "orchid-measure");
const PROJECTS = path.join(os.homedir(), ".claude", "projects");

function parse(argv: string[]): { words: string[]; flags: Map<string, string[]> } {
  const words: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) words.push(a);
    else {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value.`);
      flags.set(a, [...(flags.get(a) ?? []), v]);
    }
  }
  return { words, flags };
}

function main(argv: string[]): void {
  const [command, ...rest] = argv;
  const { words, flags } = parse(rest);
  const one = (f: string) => flags.get(f)?.at(-1);
  if (command === "prepare" && words.length === 2) {
    const task = loadTask(path.join(TASKS, words[0]!));
    const runDir = prepareRun(task, words[1]!, path.resolve(one("--out") ?? RUNS));
    console.log(`Run folder: ${runDir}`);
    console.log(`Repository: ${path.join(runDir, "repo")}`);
    console.log(`Prompt (also in PROMPT.md): ${task.prompt}`);
    console.log(`Time box: ${task.timeoutMin} min. When it is done: npx tsx scripts/measure.ts collect ${runDir}`);
  } else if (command === "collect" && words.length === 1) {
    const run = collectRun(path.resolve(words[0]!), { tasksDir: TASKS, projectsDir: path.resolve(one("--projects") ?? PROJECTS), ledger: one("--ledger"), transcripts: flags.get("--transcript") ?? [] });
    const m = run.metrics!;
    console.log(`${run.task} ${run.arm} ${run.repeat}: hidden tests ${m.grade.hidden.passed ?? "?"} passed, ${m.grade.hidden.failed ?? "?"} failed; ${run.transcripts!.length} transcript file(s) read.`);
  } else if (command === "report" && words.length <= 1) {
    const md = renderReport(listRuns(path.resolve(words[0] ?? RUNS)));
    const out = one("--out");
    if (out) writeFileSync(out, md);
    else process.stdout.write(md);
  } else {
    console.error("Usage: measure.ts prepare <task> <arm> [--out <folder>] | collect <run folder> [--ledger <file>] [--transcript <file>]... [--projects <folder>] | report [<runs folder>] [--out <file>]");
    process.exit(2);
  }
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
