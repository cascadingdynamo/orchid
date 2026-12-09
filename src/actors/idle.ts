import type { Ledger } from "../ledger/ledger.js";

/**
 * Idle mode (Marc, 2026-12-05): the orchestrator stays on as a chatbot with its context, and
 * nothing develops. Orchid itself refuses new streams, workers and task starts, and holds its
 * development actors; work already running finishes. The state is a ledger setting, so it
 * survives a restart and every process (the daemon, the CLI, hooks) sees the same answer.
 */

const KEY = "idle";
/** The idle.after release that already turned Idle on, so leaving Idle does not re-enter it. */
const FIRED_KEY = "idle.after.fired";

export interface IdleState {
  /** ISO time it began. */
  since: string;
  /** Who turned it on: "owner", "owner (Discord)", "idle.after (v0.1.0)", or "roadmap done" (fixes still run). */
  by: string;
}

export function idleState(ledger: Ledger): IdleState | undefined {
  const raw = ledger.getSetting(KEY);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as IdleState;
  } catch {
    return { since: "", by: "unknown" };
  }
}

export function isIdle(ledger: Ledger): boolean {
  return ledger.getSetting(KEY) !== undefined;
}

/** Turn Idle on. False when it already was. */
export function enterIdle(ledger: Ledger, by: string, now = new Date()): boolean {
  if (isIdle(ledger)) return false;
  ledger.transaction(() => {
    ledger.setSetting(KEY, JSON.stringify({ since: now.toISOString(), by } satisfies IdleState));
    ledger.logEvent("idle.entered", { by }, by);
  });
  return true;
}

/** Turn Idle off. False when it was not on. */
export function leaveIdle(ledger: Ledger, by: string): boolean {
  const was = idleState(ledger);
  if (!was) return false;
  ledger.transaction(() => {
    ledger.setSetting(KEY, undefined);
    ledger.logEvent("idle.left", { by, since: was.since }, by);
  });
  return true;
}

/**
 * The idle.after trigger: once the named release tag exists, turn Idle on, once per tag. Returns
 * the tag when it fired.
 */
export function idleAfter(ledger: Ledger, tag: string | undefined, tagExists: (tag: string) => boolean, now = new Date()): string | undefined {
  if (!tag || ledger.getSetting(FIRED_KEY) === tag || !tagExists(tag)) return undefined;
  ledger.setSetting(FIRED_KEY, tag);
  return enterIdle(ledger, `idle.after (${tag})`, now) ? tag : undefined;
}

/**
 * The Idle variant Orchid enters by itself when the roadmap is done (#130): every ROADMAP task's
 * issue is closed and nothing is open (src/streams/roadmap-done.ts). Unlike the owner's Idle,
 * bug and security fixes still run, and open PRs still land and release; new features, planning
 * from roadmap gaps and upkeep for its own sake wait. A new ROADMAP task or the owner resumes.
 */
export const ROADMAP_DONE = "roadmap done";

/** Whether Orchid is idle because the roadmap is done, so fixes go through. */
export function fixesAllowed(ledger: Ledger): boolean {
  return idleState(ledger)?.by === ROADMAP_DONE;
}

/** Fix work: the fix lane (bug and security fixes; a critical task opens in it too). */
export function isFixWork(task: { lane: string; severity?: string }): boolean {
  return task.lane === "fix" || task.severity === "critical";
}

/**
 * Whether Idle holds a development move. `fix` says the move serves fix work (a fix task, or a
 * worker, which can only work on a task that was let start): in the roadmap-done variant it goes through.
 */
export function idleHolds(ledger: Ledger, fix = false): boolean {
  const state = idleState(ledger);
  if (!state) return false;
  return !(fix && state.by === ROADMAP_DONE);
}

/**
 * Whether a worker for `taskId` serves fix work: its task is in the fix lane or critical. A worker
 * with no task, or a task the ledger does not have, does not. Private: workerStartHeld is the rule.
 */
function workerIsFixWork(ledger: Ledger, taskId: string | null | undefined): boolean {
  const task = taskId ? ledger.getTask(taskId) : undefined;
  return !!task && isFixWork(task);
}

/**
 * Whether Idle holds starting a worker for `taskId` (#170): the one rule for every place a worker
 * starts. `orchid agent start` and the PreToolUse hook (spawnProblem), `agent register --role
 * worker`, and the supervisor's fresh agent for a failed worker all ask it, through
 * workerStartRefusal or directly; none restates it (a test keeps it so). In the roadmap-done
 * variant a worker starts only for fix work; in the owner's Idle, none starts.
 */
export function workerStartHeld(ledger: Ledger, taskId: string | null | undefined): boolean {
  return idleHolds(ledger, workerIsFixWork(ledger, taskId));
}

/** Why Idle holds starting a worker for `taskId`, or undefined when it may start (workerStartHeld). */
export function workerStartRefusal(ledger: Ledger, taskId: string | null | undefined, cmd = "orchid"): string | undefined {
  return workerStartHeld(ledger, taskId) ? idleRefusal(WORKER_START, cmd, fixesAllowed(ledger)) : undefined;
}

/** The move a worker-start refusal names. */
const WORKER_START = "starting a worker";

/** What the orchestrator is told in the roadmap-done variant: its prompt and the live notice say the same. */
export function roadmapDoneBrief(cmd = "orchid"): string {
  return (
    "The roadmap is done: every ROADMAP task's issue is closed. Keep answering the owner. Reproduced bug and security fixes still run " +
    `(fix-lane tasks: \`${cmd} next\` offers them), and open PRs still land. Start no new feature, no planning from roadmap gaps and no upkeep ` +
    `for its own sake (a failing check with evidence is a bug): Orchid refuses them. File what the owner asks for with \`${cmd} task add\` ` +
    "(it goes to the inbox). Work resumes when a new ROADMAP task is merged or the owner resumes."
  );
}

/** Why a development move is refused in Idle, and what to do instead. */
export function idleRefusal(what: string, cmd = "orchid", roadmapDone = false): string {
  if (roadmapDone) return `Refused: the roadmap is done, so ${what} waits. Only bug and security fixes run until a new ROADMAP task is merged or the owner resumes. File it with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for the owner.`;
  return `Refused: Orchid is idle, so ${what} waits until the owner resumes. File what the owner asks for with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for later.`;
}

/** The `idle` section of orchid.config.json. */
export interface IdleConfig {
  /** A release tag such as "v0.1.0": go idle once that release exists. */
  after?: string;
}

export function idleConfig(raw: unknown, file: string): IdleConfig {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: idle must be an object, such as {"after": "v0.1.0"}`);
  const after = (raw as IdleConfig).after;
  if (after !== undefined && (typeof after !== "string" || !after.trim() || /\s/.test(after))) throw new Error(`${file}: idle.after must be a release tag, such as "v0.1.0"`);
  return { after };
}
