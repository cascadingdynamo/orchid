import { redactSecrets } from "./redact.js";
import { existsSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { hasShellControl, unwrappedKind } from "../jobs/kinds.js";
import { LOCKFILES } from "../setup/lockfile.js";
import type { GateResult } from "./gates.js";
import type { Ledger, Run, Task } from "./ledger.js";

/**
 * The done gate's evidence is a passing run on the final commit, but any command passes:
 * `orchid run test -- true` counted (#250). When the project names its test command (a
 * `release.checks` entry Orchid recognises as a test), this notes evidence that ran something else.
 * It is warn by default (WARN_BY_DEFAULT): adopt's drafted command may be wrong until #249.
 */

/** The configured checks that are tests, by the same patterns that classify `orchid run`. */
export function configuredTestCommands(config: Pick<OrchidConfig, "release" | "jobKinds" | "hookCommand">): string[] {
  return config.release.checks.filter((c) => unwrappedKind(c, config) === "test");
}

// Runs of spaces and tabs are one; a newline is kept, since to the shell it ends a command. Only
// these are blanks to the shell: a no-break space, `\r`, `\v` or `\f` is part of a word (#250).
const squash = (s: string) => s.replace(/^[ \t\n]+|[ \t\n]+$/g, "").replace(/[ \t]+/g, " ");

/**
 * `npm test` and the like run package.json's test script, as do `npm run test` and the script
 * itself: each spelling of a runner maps to all of its spellings.
 */
const SCRIPT_RUNNERS = new Map<string, string[]>(
  LOCKFILES.flatMap((l) => {
    if (!l.testScript) return [];
    const pm = l.testScript.split(" ")[0];
    // bun's script runner is only `bun run test`; `bun test` is its own test runner.
    const forms = pm === "bun" ? [l.testScript] : [`${pm} test`, `${pm} run test`];
    return forms.map((f) => [f, forms] as [string, string[]]);
  }),
);

function testScript(cwd: string): string | undefined {
  const pkg = path.join(cwd, "package.json");
  if (!existsSync(pkg)) return undefined;
  try {
    const script = (JSON.parse(readRegularFile(pkg, PROJECT_FILE_MAX)) as { scripts?: Record<string, unknown> }).scripts?.test;
    return typeof script === "string" ? squash(script) : undefined;
  } catch {
    return undefined;
  }
}

/** The commands that count as the configured test: each as written, plus the script a package runner runs. */
function accepted(configured: string[], cwd: string): string[] {
  const out = configured.flatMap((c) => SCRIPT_RUNNERS.get(squash(c)) ?? [squash(c)]);
  const script = configured.some((c) => SCRIPT_RUNNERS.has(squash(c))) ? testScript(cwd) : undefined;
  if (script) out.push(script, `npx ${script}`);
  return out;
}

/**
 * `command` is one of `accepted`, alone or with arguments. Arguments that hold a shell operator do
 * not count: `npm test || true` passes whatever the tests do, as `orchid run` runs it in a shell.
 */
function ranTest(command: string, accepted: string[]): boolean {
  const ran = squash(command);
  return accepted.some((a) => ran === a || (ran.startsWith(`${a} `) && !hasShellControl(ran.slice(a.length))));
}

const passes = (ledger: Ledger, task: Task, commit: string) =>
  ledger.listRuns({ task_id: task.id, limit: 500 }).filter((r) => r.commit_sha === commit && r.clean === 1 && r.exit_code === 0 && r.kind !== "check");

/**
 * A passing run of the project's test command on `commit`, from a clean tree, exactly as configured
 * (or another spelling of the same script) with no arguments added: `npm test -- -t nothing` can run
 * no test at all, so it is no proof for a record Orchid signs (#638). Undefined when none ran it.
 */
export function testCommandRun(ledger: Ledger, config: OrchidConfig, task: Task, commit: string, cwd: string): Run | undefined {
  const configured = configuredTestCommands(config);
  const ok = configured.length ? accepted(configured, cwd) : [];
  return ok.length ? passes(ledger, task, commit).find((r) => ok.includes(squash(r.command))) : undefined;
}

/** The finding when no passing run on `commit` ran the configured test command, else undefined. */
export function evidenceCommandGate(ledger: Ledger, config: OrchidConfig, task: Task, commit: string, cwd: string): GateResult | undefined {
  const configured = configuredTestCommands(config);
  if (!configured.length) return undefined;
  const runs = passes(ledger, task, commit);
  if (!runs.length) return undefined;
  const ok = accepted(configured, cwd);
  if (runs.some((r) => ranTest(r.command, ok))) return undefined;
  const ran = [...new Set(runs.map((r) => `\`${redactSecrets(r.command)}\``))].join(", ");
  const want = configured.map((c) => `\`${redactSecrets(c)}\``).join(" or ");
  return {
    ok: false,
    reason: `${task.id}'s passing runs on ${commit.slice(0, 10)} ran ${ran}, not the project's test command (${want}). Run it: \`orchid run test --task ${task.id} -- ${redactSecrets(configured[0]!)}\`.`,
    gate: "evidence_command",
  };
}
