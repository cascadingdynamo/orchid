import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * One measurement task (#107): a folder `measure/tasks/<id>/` with
 *
 * - `task.json`: the fields of {@link MeasureTask} below, except `dir`;
 * - `spec.md`: what to build or fix, copied into the run's repository as SPEC.md;
 * - `starter/`: the repository the run starts from;
 * - `hidden/`: the tests that grade the result, copied into a copy of the finished tree only when
 *   it is graded, so no arm ever sees them.
 *
 * Commands are argument lists, never shell lines; a leading `node` runs the Node that runs Orchid.
 */
export interface MeasureTask {
  id: string;
  difficulty: "easy" | "medium" | "hard";
  /** The words both arms are given to start the task. */
  prompt: string;
  /** The starter folder, relative to the task folder. */
  starter: string;
  /** The tests the starter ships with, which the agent sees. */
  visibleTest: string[];
  /** The hidden tests of the new behaviour (TAP output). */
  hiddenTest: string[];
  /** The hidden tests of what must not change (TAP output); null when the task starts from nothing. */
  regressionTest: string[] | null;
  /** How long a run may take before the owner stops it. */
  timeoutMin: number;
  /** The task's folder, absolute. */
  dir: string;
}

const DIFFICULTIES = ["easy", "medium", "hard"] as const;

const ID = /^[a-z0-9-]+$/;

/** Task ids and arm names become folder names: lower-case letters, digits and "-" only. */
export function checkId(id: unknown, what: string): asserts id is string {
  if (typeof id !== "string" || !ID.test(id) || id.length > 60) throw new Error(`${what} must be lower-case letters, digits and "-" only (such as t1-word-count or claude-code); got ${JSON.stringify(id)}.`);
}

function argv(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || !v.length || !v.every((a) => typeof a === "string" && a.length)) throw new Error(`${what} must be a non-empty list of words.`);
  return v as string[];
}

export function loadTask(dir: string): MeasureTask {
  const abs = path.resolve(dir);
  checkId(path.basename(abs), "A task folder's name");
  const file = path.join(abs, "task.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`);
  }
  const where = (field: string) => `${path.basename(abs)}/task.json: ${field}`;
  if (typeof raw.id !== "string" || raw.id !== path.basename(abs)) throw new Error(`${where("id")} must be the folder's name.`);
  if (!DIFFICULTIES.includes(raw.difficulty as (typeof DIFFICULTIES)[number])) throw new Error(`${where("difficulty")} must be one of ${DIFFICULTIES.join(", ")}.`);
  if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new Error(`${where("prompt")} is empty.`);
  if (typeof raw.starter !== "string" || !isDir(path.join(abs, raw.starter))) throw new Error(`${where("starter")} must name a folder in the task.`);
  if (typeof raw.timeoutMin !== "number" || !(raw.timeoutMin > 0)) throw new Error(`${where("timeoutMin")} must be a positive number.`);
  if (!existsSync(path.join(abs, "spec.md"))) throw new Error(`${path.basename(abs)} has no spec.md.`);
  if (!isDir(path.join(abs, "hidden"))) throw new Error(`${path.basename(abs)} has no hidden/ folder.`);
  return {
    id: raw.id,
    difficulty: raw.difficulty as MeasureTask["difficulty"],
    prompt: raw.prompt.trim(),
    starter: raw.starter,
    visibleTest: argv(raw.visibleTest, where("visibleTest")),
    hiddenTest: argv(raw.hiddenTest, where("hiddenTest")),
    regressionTest: raw.regressionTest === null ? null : argv(raw.regressionTest, where("regressionTest")),
    timeoutMin: raw.timeoutMin,
    dir: abs,
  };
}

/** Every task under `tasksDir` (a folder with a task.json), by id. */
export function listTasks(tasksDir: string): MeasureTask[] {
  return readdirSync(tasksDir)
    .filter((d) => existsSync(path.join(tasksDir, d, "task.json")))
    .sort()
    .map((d) => loadTask(path.join(tasksDir, d)));
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
