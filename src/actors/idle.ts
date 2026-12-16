import type { Ledger, Task } from "../ledger/ledger.js";
import { servesOf } from "../direction/record.js";
import { cantReproduce, isBugTask, reproduction } from "../streams/verify.js";
import { refusalText } from "../text/refusal.js";
import { hoursAt, hoursConfig, whenText, type WorkingHours } from "./hours.js";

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
  /** Who turned it on: "owner", "owner (Discord)", "idle.after (v0.1.0)", "roadmap done" (Maintenance), or "working hours". */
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

/**
 * Turn Idle on. False when it already was. The one precedence rule between variants: any other
 * variant replaces a working-hours Idle (the owner's Idle, idle.after, roadmap done, a forgery's
 * Idle), so the start of working hours can never end it; working hours never replace another.
 */
export function enterIdle(ledger: Ledger, by: string, now = new Date(), detail: Record<string, unknown> = {}): boolean {
  return ledger.transaction(() => {
    const was = idleState(ledger);
    if (was && !(was.by === HOURS && by !== HOURS)) return false;
    ledger.setSetting(KEY, JSON.stringify({ since: now.toISOString(), by } satisfies IdleState));
    ledger.logEvent("idle.entered", { ...detail, by, ...(was ? { replaced: was.by } : {}) }, by);
    return true;
  });
}

/** Turn Idle off, whatever turned it on: the owner's way out. False when it was not on. */
export function leaveIdle(ledger: Ledger, by: string): boolean {
  return ledger.transaction(() => {
    const was = idleState(ledger);
    if (!was) return false;
    ledger.setSetting(KEY, undefined);
    ledger.logEvent("idle.left", { by, since: was.since, was: was.by }, by);
    return true;
  });
}

/**
 * Turn Idle off only when `variant` turned it on: the way out for Orchid's own triggers (working
 * hours, roadmap done). Checked and cleared in one transaction, so a trigger can never end an Idle
 * someone else entered, even one entered a moment before.
 */
export function leaveIdleOf(ledger: Ledger, variant: string, by: string): boolean {
  return ledger.transaction(() => (idleState(ledger)?.by === variant ? leaveIdle(ledger, by) : false));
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

/**
 * The working-hours variant (#415): outside the owner's `idle.hours` Orchid is in its ordinary
 * Idle, entered by the schedule. It holds what the owner's Idle holds; `idle.hours.landing` lets
 * the auto-land pass through (src/actors/registry.ts).
 */
export const HOURS = "working hours";

/** Whether Orchid is in Maintenance (the roadmap-done Idle), so reproduced bug and security fixes go through. */
export function fixesAllowed(ledger: Ledger): boolean {
  return idleState(ledger)?.by === ROADMAP_DONE;
}

/** Fix work: the fix lane (bug and security fixes; a critical task opens in it too). */
export function isFixWork(task: { lane: string; severity?: string }): boolean {
  return task.lane === "fix" || task.severity === "critical";
}

/**
 * The work Maintenance keeps (#130, #415): bug and security fixes (the fix lane, and critical
 * tasks). A queued task outside it ends Maintenance (src/streams/roadmap-done.ts); one inside it
 * stays and goes through in two steps: a checking agent may reproduce it (maintenanceCheck), and
 * once reproduced the fix itself may run (maintenanceWork). Starting and ending ask the same pair.
 */
export function maintenanceKeeps(task: { lane: string; severity?: string }): boolean {
  return isFixWork(task);
}

/**
 * What Maintenance lets work on now (#415): reproduced bugs and security issues, nothing wider.
 * The one rule every Maintenance gate asks for the fix itself (orchid next, task starts, fix
 * streams, implementers): work Maintenance keeps, that
 * - has a recorded reproduction (src/streams/verify.ts) or serves an evidenced bug, or
 * - is a bug or security issue from the forge not found unreproducible, whose repro gate still
 *   refuses work until a verifier reproduces it.
 * Fix-lane wording or critical severity with no proof waits for its reproduction (maintenanceCheck).
 */
export function maintenanceWork(ledger: Ledger, task: Task): boolean {
  if (!maintenanceKeeps(task)) return false;
  if (reproduction(ledger, task.id) || servesOf(ledger, task.id)?.kind === "bug") return true;
  return task.issue !== null && isBugTask(ledger, task) && !cantReproduce(ledger, task.id);
}

/**
 * Whether a checking agent may start in Maintenance for `task`: for any work Maintenance keeps,
 * so every bug and security fix can get the reproduction that lets its fix run. `checker` is the
 * fact Orchid set, never the agent's own --kind: the agent was registered with --reproduce or
 * --verify for this task (isCheckerFor, src/streams/verify.ts).
 */
export function maintenanceCheck(task: { lane: string; severity?: string }, checker: Checking): boolean {
  return checker === true && maintenanceKeeps(task);
}

/**
 * Whether Orchid itself registered the agent to check work, never the agent's word: `true`, for
 * its task (isCheckerFor); "landed", for work already on main (checks, src/streams/blind-review.ts).
 * Maintenance starts no new feature, but it finishes checking the ones that landed (#608).
 */
export type Checking = boolean | "landed";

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
function workerIsFixWork(ledger: Ledger, taskId: string | null | undefined, checker: Checking): boolean {
  if (checker === "landed") return true;
  const task = taskId ? ledger.getTask(taskId) : undefined;
  return !!task && (maintenanceWork(ledger, task) || maintenanceCheck(task, checker));
}

/**
 * Whether Idle holds starting a worker for `taskId` (#170): the one rule for every place a worker
 * starts. `orchid agent start` and the PreToolUse hook (spawnProblem), `agent register --role
 * worker`, and the supervisor's fresh agent for a failed worker all ask it, through
 * workerStartRefusal or directly; none restates it (a test keeps it so). In Maintenance (the
 * roadmap-done variant) an implementer starts only for reproduced fix work (maintenanceWork), and a
 * checking agent Orchid registered for the task (`checker`: isCheckerFor, never the agent's
 * --kind) for any fix work (maintenanceCheck) or any landed work; in any other Idle, none starts.
 * Every caller passes `checker` (a test keeps it so).
 */
export function workerStartHeld(ledger: Ledger, taskId: string | null | undefined, checker: Checking): boolean {
  return idleHolds(ledger, workerIsFixWork(ledger, taskId, checker));
}

/** Why Idle holds starting a worker for `taskId`, or undefined when it may start (workerStartHeld). */
export function workerStartRefusal(ledger: Ledger, taskId: string | null | undefined, config: RefusalSource, checker: Checking): string | undefined {
  return workerStartHeld(ledger, taskId, checker) ? idleRefusalNow(ledger, WORKER_START, config) : undefined;
}

/** What a refusal needs of the config: the command name, and the working hours for when work starts again. */
export type RefusalSource = HoursSource & { hookCommand?: string };

/** Why `what` is refused in the Idle that holds now, worded for its variant (idleRefusal). */
export function idleRefusalNow(ledger: Ledger, what: string, config: RefusalSource = {}): string {
  const st = idleStatus(ledger, config);
  return idleRefusal(what, config.hookCommand ?? "orchid", st.state === "maintenance", st.idle?.by === HOURS ? st.untilText : undefined);
}

/** The move a worker-start refusal names. */
const WORKER_START = "starting a worker";

/** What the orchestrator is told in the roadmap-done variant: its prompt and the live notice say the same. */
export function roadmapDoneBrief(cmd = "orchid", discord?: boolean): string {
  return (
    "Orchid is in Maintenance: the roadmap is done, and every ROADMAP task's issue is closed. Keep answering the owner. Reproduced bug and security fixes still run " +
    `(\`${cmd} next\` offers them), and open PRs still land. Start no new feature, no planning from roadmap gaps and no upkeep ` +
    `for its own sake (a failing check with evidence is a bug): Orchid refuses them. File what the owner asks for with \`${cmd} task add\` ` +
    `(it goes to the inbox). Work resumes when a new ROADMAP task is merged or ${idleLiftText(discord, cmd)}.`
  );
}

/** Why a development move is refused in Idle, and what to do instead. `idle` names the variant, so each says when work starts again. */
export function idleRefusal(what: string, cmd = "orchid", roadmapDone = false, until?: string): string {
  if (roadmapDone) return refusalText(`Orchid is in Maintenance (the roadmap is done), so ${what} waits. Only reproduced bug and security fixes run until a new ROADMAP task is merged or ${idleLiftText(undefined, cmd)}. File it with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for the owner.`);
  if (until) return refusalText(`Orchid is idle outside working hours, so ${what} waits until working hours start at ${until}, or ${idleLiftText(undefined, cmd)}. File what the owner asks for with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for later.`);
  return refusalText(`Orchid is idle, so ${what} waits until ${idleLiftText(undefined, cmd)}. File what the owner asks for with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for later.`);
}

/** The `idle` section of orchid.config.json. */
export interface IdleConfig {
  /** A release tag such as "v0.1.0": go idle once that release exists. */
  after?: string;
  /** Working hours (src/actors/hours.ts): outside them Orchid is idle. Unset: it works all day. */
  hours?: WorkingHours;
}

export function idleConfig(raw: unknown, file: string): IdleConfig {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: idle must be an object, such as {"after": "v0.1.0"}`);
  const after = (raw as IdleConfig).after;
  if (after !== undefined && (typeof after !== "string" || !after.trim() || /\s/.test(after))) throw new Error(`${file}: idle.after must be a release tag, such as "v0.1.0"`);
  const hours = hoursConfig((raw as { hours?: unknown }).hours, file);
  return hours ? { after, hours } : { after };
}

/** The owner's Resume outside working hours lasts until this time (ISO): the start of the next window. */
export const HOURS_OVERRIDE_KEY = "idle.hours.override";

/** What the working hours need of the config. */
export interface HoursSource {
  idle?: IdleConfig;
  timeZone?: string;
}

function overrideUntil(ledger: Ledger): number | undefined {
  const raw = ledger.getSetting(HOURS_OVERRIDE_KEY);
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * The owner leaves Idle (#415): any variant ends. Outside working hours it records that the
 * owner's Resume lasts until the next window starts, so the schedule does not go straight back to
 * Idle; from then on the working hours decide again. Every owner Resume goes through here: Discord's
 * /orchid resume and the notice's button, the dashboard's state button and `orchid idle off`.
 */
export function ownerLeaveIdle(ledger: Ledger, by: string, config: HoursSource = {}, now = new Date()): boolean {
  return ledger.transaction(() => {
    if (!leaveIdle(ledger, by)) return false;
    const hours = config.idle?.hours;
    const at = hours ? hoursAt(hours, now.getTime(), config.timeZone) : undefined;
    if (at && !at.inside && at.next !== undefined) ledger.setSetting(HOURS_OVERRIDE_KEY, new Date(at.next).toISOString());
    return true;
  });
}

/** What the working-hours trigger did: Idle entered or left, or nothing. */
export type HoursChange = "entered" | "left" | undefined;

/**
 * The working-hours trigger (#415): the one place the schedule changes Idle. The daemon calls it
 * on its 60 s tick, and it judges the time each call, so a restart, a sleep or a clock jump just
 * reaches the right state at the next tick.
 * - Inside working hours (or none set): the owner's override is spent, and a working-hours Idle
 *   ends. Only that variant: `leaveIdleOf(HOURS)` cannot end any other.
 * - Outside: unless the owner's Resume still holds, Idle is entered as working hours. A held Idle
 *   of any variant stays as it is (`enterIdle` never replaces one with working hours).
 * It touches only Idle and its override: never the pause, usage or claims.
 * Throws when the state afterwards is not what it should be (the write did not hold), so the
 * daemon reports the failure instead of retrying in silence.
 */
export function workingHours(ledger: Ledger, config: HoursSource, now = new Date()): HoursChange {
  const hours = config.idle?.hours;
  const at = hours ? hoursAt(hours, now.getTime(), config.timeZone) : undefined;
  if (!at || at.inside) {
    if (ledger.getSetting(HOURS_OVERRIDE_KEY) !== undefined) ledger.setSetting(HOURS_OVERRIDE_KEY, undefined);
    const left = leaveIdleOf(ledger, HOURS, HOURS);
    if (idleState(ledger)?.by === HOURS) throw new Error("Idle was still on after Orchid left it");
    return left ? "left" : undefined;
  }
  const until = overrideUntil(ledger);
  if (until !== undefined && until > now.getTime()) return undefined;
  if (ledger.getSetting(HOURS_OVERRIDE_KEY) !== undefined) ledger.setSetting(HOURS_OVERRIDE_KEY, undefined);
  const entered = enterIdle(ledger, HOURS, now);
  if (!isIdle(ledger)) throw new Error("Idle was still off after Orchid turned it on");
  return entered ? "entered" : undefined;
}

/** Who did it, as the owner reads it. */
export function whoText(by: string): string {
  if (by === "owner") return "you";
  if (by === "owner (Discord)") return "you, on Discord";
  if (by === ROADMAP_DONE) return "Orchid, because the roadmap is done";
  if (by === HOURS) return "the working hours";
  const after = /^idle\.after \((.+)\)$/.exec(by);
  if (after) return `idle.after, once ${after[1]} existed`;
  return by;
}

/** The state as the owner sees it, with the reason and the next change, for every status display (#415). */
export interface IdleStatus {
  /** Maintenance is the roadmap-done Idle; the stored state is the same Idle. */
  state: "working" | "idle" | "maintenance";
  idle?: IdleState;
  /** The schedule's next change, when working hours are set: when work starts again, or when the working hours end. */
  until?: number;
  /** `until` as the owner reads it, in timeZone: "18:00" or "Mon 09:00". */
  untilText?: string;
  /** When Idle began, as the owner reads it in timeZone: "18:00" or "Mon 09:00". */
  sinceText?: string;
  /** Working outside working hours because the owner resumed. */
  resumed?: boolean;
  /**
   * One sentence on the reason and the next change, for the cases only the working hours or
   * Maintenance add; undefined for the plain Idle and for working without hours, which each
   * display words as before.
   */
  line?: string;
}

/**
 * How the owner lifts Idle, any variant, on their surface, for the orchestrator to pass on (#538):
 * `orchid resume` does not. `discord` undefined (a refusal, which does not know the surface) names both.
 */
export function idleLiftText(discord: boolean | undefined, cmd = "orchid"): string {
  if (discord === undefined) return `the owner lifts Idle with \`${cmd} idle off\` (or /orchid resume on Discord)`;
  return discord ? "the owner sends /orchid resume" : `the owner lifts Idle with \`${cmd} idle off\``;
}

/**
 * The terminal's words for the state: `orchid idle status`, and `orchid resume` when Idle holds work
 * (#538). Every Idle variant ends with the command that lifts it, since `orchid resume` does not.
 */
export function idleStatusText(st: IdleStatus): string {
  if (st.state === "maintenance") return `Maintenance since ${st.sinceText ?? st.idle!.since}: the roadmap is done. Orchid fixes reproduced bugs and security issues, and starts no new features. \`orchid idle off\` starts development again.`;
  if (st.state === "idle") return `${st.line ?? `Idle since ${st.sinceText ?? st.idle!.since}, turned on by ${whoText(st.idle!.by)}: no new development starts.`} \`orchid idle off\` ${st.line ? "starts work now" : "turns it off"}.`;
  return st.line ?? "Not idle.";
}

/** The one formatter behind `orchid idle status`, Discord's status line and /orchid status, the dashboard's state button and the orchestrator's notices. */
export function idleStatus(ledger: Ledger, config: HoursSource = {}, now = Date.now()): IdleStatus {
  const idle = idleState(ledger);
  const began = idle ? Date.parse(idle.since) : NaN;
  const sinceText = Number.isFinite(began) ? whenText(began, now, config.timeZone) : undefined;
  if (idle?.by === ROADMAP_DONE) return { state: "maintenance", idle, sinceText, line: "Maintenance: the roadmap is done. Orchid fixes reproduced bugs and security issues, and starts no new features." };
  const hours = config.idle?.hours;
  const at = hours ? hoursAt(hours, now, config.timeZone) : undefined;
  const override = overrideUntil(ledger);
  const resumed = !idle && !!at && !at.inside && override !== undefined && override > now;
  const until = resumed ? override : at?.next;
  const untilText = until !== undefined ? whenText(until, now, config.timeZone) : undefined;
  if (idle?.by === HOURS) return { state: "idle", idle, sinceText, until, untilText, line: untilText ? `Idle outside working hours; work starts again ${untilText}.` : "Idle outside working hours." };
  if (idle) return { state: "idle", idle, sinceText };
  if (!at) return { state: "working" };
  if (resumed) return { state: "working", until, untilText, resumed, line: `Working outside working hours because you resumed, until ${untilText}.` };
  if (at.inside) return { state: "working", until, untilText, line: untilText ? `Working; working hours end ${untilText}.` : "Working; the working hours cover every hour." };
  return { state: "working", until, untilText };
}
