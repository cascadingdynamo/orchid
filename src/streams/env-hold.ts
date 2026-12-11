import type { Ledger } from "../ledger/ledger.js";
import { own, renderQuestionText, type QuestionPart } from "../ledger/questions.js";

/**
 * Holds for a cause in the machine, not in the work (#500): generalised from the usage-limit hold
 * (holdWork/resumeWork in the supervisor). When a worker ends for such a cause (its sandbox could not
 * start, #498), its task waits paused under a hold keyed by the cause. While the hold is open:
 * - every worker start is refused with the cause (spawnProblem, and WorkerPool.start behind it);
 * - `orchid next` does not hand the held tasks back (nextWork);
 * - the held task shows the cause and what to do (statusLabel), on every surface;
 * - the owner gets one notice per cause, however many tasks it holds.
 * A re-check (on supervise start, or the owner's "Fixed, check again") lets exactly one worker start
 * as the probe: its first sandboxed command that runs clears the hold, and the held tasks come back
 * ready, in the same worktree, with nothing charged to the retry budget. A probe that meets the same
 * cause puts the hold back as it was, with no new notice.
 * Stored in the ledger, so it survives a restart and every process sees it.
 */

export const ENV_CAUSES = ["sandbox"] as const;
export type EnvCause = (typeof ENV_CAUSES)[number];

export interface EnvHold {
  cause: EnvCause;
  /** What Orchid learned of it: the first end's full message (its cause and fix). */
  detail: string;
  /** What the tool itself said (Claude Code's own error), for the owner's question. */
  said?: string;
  /** When it was first seen (ISO). */
  since: string;
  /** The tasks it holds, in the order they were held. */
  tasks: string[];
  /** The owner's one question about it: answered "Fixed, check again" to re-check. */
  question?: number;
  /** A re-check under way: one worker start is let through as the probe; `agent` is the one that took it. */
  checking?: { by: "start" | "owner"; at: string; agent?: string; task?: string };
  /** What the last re-check came to, for the question that asks again: said once, then cleared. */
  note?: string;
}

const KEY = "env.holds";

/** The answer to the cause's question that re-checks it. */
export const CHECK_AGAIN = "Fixed, check again";

/** Orchid's own tag and subject for a cause's one question. */
export const envTag = (cause: EnvCause): string => `env:${cause}`;

/** The cause in a few plain words, for the task's status. */
const WHAT: Record<EnvCause, string> = { sandbox: "worker sandbox can't start" };

export function envCauseText(cause: EnvCause): string {
  return WHAT[cause];
}

/** The cause gone, in a few plain words. */
const GONE: Record<EnvCause, string> = { sandbox: "the worker sandbox starts again" };

export function envResolvedText(cause: EnvCause): string {
  return GONE[cause];
}

function read(ledger: Ledger): Partial<Record<EnvCause, EnvHold>> {
  try {
    return (JSON.parse(ledger.getSetting(KEY) ?? "{}") as Partial<Record<EnvCause, EnvHold>>) ?? {};
  } catch {
    return {};
  }
}

function write(ledger: Ledger, holds: Partial<Record<EnvCause, EnvHold>>): void {
  ledger.setSetting(KEY, Object.keys(holds).length ? JSON.stringify(holds) : undefined);
}

/** The open holds. */
export function envHolds(ledger: Ledger): EnvHold[] {
  return ENV_CAUSES.map((c) => read(ledger)[c]).filter((h): h is EnvHold => !!h);
}

/** The open hold on a task: it is paused and a cause holds it. The probe's task, made ready for the re-check, is not held. */
export function taskHold(ledger: Ledger, taskId: string | null | undefined): EnvHold | undefined {
  if (!taskId || ledger.getTask(taskId)?.status !== "paused") return undefined;
  const h = envHolds(ledger).find((x) => x.tasks.includes(taskId));
  return h && withLiveQuestion(ledger, h);
}

/** The hold as shown: it names its question only while that question is open (never an answered one). */
function withLiveQuestion(ledger: Ledger, h: EnvHold): EnvHold {
  if (h.question === undefined || ledger.getQuestion(h.question)?.status === "open") return h;
  const { question: _gone, ...rest } = h;
  return rest;
}

/**
 * Record that `cause` stopped a worker. `opened`: the hold is new (the owner is told once);
 * `checkFailed`: it was being re-checked and the probe met the same cause.
 */
export function openEnvHold(ledger: Ledger, cause: EnvCause, detail: string, taskId: string | null | undefined, said?: string, now = new Date()): { hold: EnvHold; opened: boolean; checkFailed: boolean } {
  const holds = read(ledger);
  const before = holds[cause];
  const hold: EnvHold = before ? { ...before, detail } : { cause, detail, since: now.toISOString(), tasks: [] };
  if (said) hold.said = said;
  const checkFailed = !!before?.checking;
  delete hold.checking;
  if (checkFailed) hold.note = "Checked again: it still fails.";
  if (taskId && !hold.tasks.includes(taskId)) hold.tasks.push(taskId);
  holds[cause] = hold;
  write(ledger, holds);
  if (!before) ledger.logEvent("env.hold_opened", { cause, task: taskId ?? null, detail }, "supervisor");
  else if (checkFailed) ledger.logEvent("env.check_failed", { cause, task: taskId ?? null }, "supervisor");
  return { hold, opened: !before, checkFailed };
}

export function setHoldQuestion(ledger: Ledger, cause: EnvCause, question: number): void {
  const holds = read(ledger);
  const h = holds[cause];
  if (!h) return;
  h.question = question;
  delete h.note;
  write(ledger, holds);
}

/**
 * Put a probe's task back under its hold (#500): paused, owned by no one, held. Every way a probe ends
 * without a verdict comes here (probeUnresolved), and so does a probe that met the cause again.
 */
function holdProbeTask(ledger: Ledger, h: EnvHold, why: string): void {
  const ids = new Set<string>();
  if (h.checking?.task) ids.add(h.checking.task);
  const probe = h.checking?.agent ? ledger.getAgent(h.checking.agent) : undefined;
  if (probe?.task_id) ids.add(probe.task_id);
  // Its end is the machine's to judge, not the work's: never counted (endedByEnvironment), however it
  // ended (no verdict, a restart, the cause again).
  if (probe?.session_id) ledger.logEvent("worker.probe_unresolved", { agent: probe.id, session: probe.session_id, ...(probe.task_id ? { task: probe.task_id } : {}), why }, "supervisor");
  for (const id of ids) {
    const t = ledger.getTask(id);
    if (!t || (t.status !== "ready" && t.status !== "running" && t.status !== "paused" && t.status !== "verifying")) continue;
    // A task another live agent took up meanwhile is that agent's.
    const owner = t.owner_agent ? ledger.getAgent(t.owner_agent) : undefined;
    if (t.status === "running" && owner && owner.id !== probe?.id && owner.status === "running") continue;
    if (t.status !== "paused") ledger.updateTask(id, { status: "paused" });
    ledger.db.prepare("UPDATE tasks SET owner_agent = NULL WHERE id = ?").run(id);
    if (!h.tasks.includes(id)) h.tasks.push(id);
  }
}

/**
 * Start a re-check of every open hold: one worker start is let through as the probe, and the first
 * held task is made ready for it. A probe from before (a restart mid-check) is over: its task is held
 * again first. Returns the holds being checked, with that task.
 */
export function startEnvCheck(ledger: Ledger, by: "start" | "owner", now = new Date()): { hold: EnvHold; task?: string }[] {
  const out: { hold: EnvHold; task?: string }[] = [];
  ledger.transaction(() => {
    const holds = read(ledger);
    for (const c of ENV_CAUSES) {
      const h = holds[c];
      if (!h) continue;
      // A probe from before (lost in a restart) goes through the same no-verdict path, uncounted.
      if (h.checking) holdProbeTask(ledger, h, "a restart ended the check");
      const task = h.tasks.find((t) => ledger.getTask(t)?.status === "paused");
      h.checking = { by, at: now.toISOString(), ...(task ? { task } : {}) };
      if (task) ledger.updateTask(task, { status: "ready" });
      out.push({ hold: h, ...(task ? { task } : {}) });
    }
    if (out.length) {
      write(ledger, holds);
      ledger.logEvent("env.check_started", { causes: out.map((o) => o.hold.cause), by }, "supervisor");
    }
  });
  return out;
}

/**
 * A re-check ended without a verdict (#500): the probe was refused by the machine, ended before a
 * command ran, failed its turn, stalled or was lost in a restart. Its task goes back under the hold,
 * the slot is free, and the hold waits for the owner again. Returns the holds it was checking.
 */
export function probeUnresolved(ledger: Ledger, agent: string | undefined, why: string): EnvHold[] {
  const out: EnvHold[] = [];
  ledger.transaction(() => {
    const holds = read(ledger);
    for (const c of ENV_CAUSES) {
      const h = holds[c];
      if (!h?.checking || (agent !== undefined && h.checking.agent !== agent)) continue;
      holdProbeTask(ledger, h, why);
      delete h.checking;
      h.note = `The check did not finish (${why}), so the work is still held.`;
      out.push(h);
    }
    if (out.length) {
      write(ledger, holds);
      ledger.logEvent("env.check_unresolved", { causes: out.map((h) => h.cause), agent: agent ?? null, why }, "supervisor");
    }
  });
  return out;
}

/** A probe met the cause again: its task is held again and the slot is free (openEnvHold records the end). */
export function probeFailed(ledger: Ledger, cause: EnvCause, detail: string, agent: string): EnvHold | undefined {
  let hold: EnvHold | undefined;
  ledger.transaction(() => {
    const holds = read(ledger);
    const h = holds[cause];
    if (!h?.checking) return;
    h.checking.agent ??= agent;
    holdProbeTask(ledger, h, "the cause again");
    write(ledger, holds);
    hold = openEnvHold(ledger, cause, detail, undefined).hold;
  });
  return hold;
}

/** Clear a hold: it no longer stops anything. Returns it. */
export function clearEnvHold(ledger: Ledger, cause: EnvCause, why: string): EnvHold | undefined {
  const holds = read(ledger);
  const h = holds[cause];
  if (!h) return undefined;
  delete holds[cause];
  write(ledger, holds);
  ledger.logEvent("env.hold_resolved", { cause, tasks: h.tasks, why }, "supervisor");
  return h;
}

/** The probe `agent` showed the cause is gone: the holds it was checking. */
export function probePassed(ledger: Ledger, agent: string): EnvCause[] {
  return envHolds(ledger)
    .filter((h) => h.checking?.agent === agent)
    .map((h) => h.cause);
}

/**
 * Claim the probe's slot for `agent`, as its session is about to start: after every refusal, so a
 * refused start never holds the slot. Returns why not, when another probe holds it.
 */
export function claimProbe(ledger: Ledger, agent: string, cmd = "orchid"): string | undefined {
  const problem = envStartProblem(ledger, agent, cmd);
  if (problem) return problem;
  const holds = read(ledger);
  const claimed = ENV_CAUSES.map((c) => holds[c]).filter((h): h is EnvHold => !!h?.checking && h.checking.agent !== agent);
  if (!claimed.length) return undefined;
  for (const h of claimed) h.checking!.agent = agent;
  write(ledger, holds);
  ledger.logEvent("env.probe_started", { agent, causes: claimed.map((h) => h.cause) }, "supervisor");
  return undefined;
}

/** Heal steps put off while a hold was open, to run when it clears: agent ids and the status they reached. */
const DEFERRED_KEY = "env.deferredHeal";

export function deferHeal(ledger: Ledger, agent: string, status: string): void {
  const list = takeDeferredHeal(ledger);
  if (!list.some((d) => d.agent === agent)) list.push({ agent, status });
  ledger.setSetting(DEFERRED_KEY, JSON.stringify(list));
}

export function takeDeferredHeal(ledger: Ledger): { agent: string; status: string }[] {
  try {
    const list = JSON.parse(ledger.getSetting(DEFERRED_KEY) ?? "[]") as { agent: string; status: string }[];
    ledger.setSetting(DEFERRED_KEY, undefined);
    return Array.isArray(list) ? list : [];
  } catch {
    ledger.setSetting(DEFERRED_KEY, undefined);
    return [];
  }
}

/** Whether `answer` is "Fixed, check again", however it was typed. */
export function isCheckAgain(answer: string | null | undefined): boolean {
  return (answer ?? "").trim().replace(/[.!]+$/, "").toLowerCase() === CHECK_AGAIN.toLowerCase();
}

/** "07:40": when a hold started, in the machine's local time. */
export function sinceText(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * What fixes the cause, in one short clause, from what Orchid learned of it (#503): a temp folder Orchid
 * chose too long for the sandbox's sockets is a bug in Orchid, so the fix is an update, never the doctor
 * check; any other start failure is the machine's, and the doctor check names what is missing. `full`
 * adds what the doctor check looks at, for the owner's question.
 */
export function envFix(hold: EnvHold, cmd = "orchid", full = false): string {
  return renderQuestionText(envFixParts(hold, cmd, full));
}

/**
 * The fix as question parts (#503): Orchid's own words may quote the doctor check; the command's
 * name comes from the config, so it is a checked part like any other words Orchid did not write here.
 */
export function envFixParts(hold: EnvHold, cmd = "orchid", full = false): QuestionPart[] {
  if (/this is a bug/.test(hold.detail)) return [own`update Orchid (Orchid chose a folder that is too long: a bug)`];
  return [own`run \``, cmd, own` doctor\` and fix what it reports`, ...(full ? [own` (it lists the sandbox's missing programs: bubblewrap and socat on Linux)`] : [])];
}

/** What the owner does about it, in one short clause. */
export function envRecovery(hold: EnvHold, cmd = "orchid"): string {
  if (hold.checking) return "Orchid is checking whether it is fixed, with one worker";
  return `${envFix(hold, cmd)}, then answer ${hold.question !== undefined ? `question #${hold.question}` : "Orchid's question about it"} "${CHECK_AGAIN}"`;
}

/** A held task's status: "waiting: worker sandbox can't start (since 07:40) — <what to do>". */
export function heldLabel(hold: EnvHold, cmd = "orchid"): string {
  return `waiting: ${WHAT[hold.cause]} (since ${sinceText(hold.since)}) — ${envRecovery(hold, cmd)}`;
}

/**
 * Why no worker may start now, or undefined (#500): the one check every start path asks, through
 * spawnProblem and WorkerPool.start. While a re-check is under way one start is let through as the
 * probe; the pool claims the slot (claimProbe) only once nothing else refuses it, and a later start
 * of that same agent passes too. Reads only. Worded without a "Refused:" prefix: callers add it once (#334).
 */
export function envStartProblem(ledger: Ledger, agentId: string, cmd = "orchid"): string | undefined {
  const open = envHolds(ledger);
  const found = open.find((x) => !x.checking || (x.checking.agent !== undefined && x.checking.agent !== agentId));
  if (!found) return undefined;
  const h = withLiveQuestion(ledger, found);
  const checking = h.checking?.agent ? ` ${h.checking.agent} is checking whether it is fixed; the rest wait for its result.` : "";
  return `not starting ${agentId}: ${WHAT[h.cause]} (since ${sinceText(h.since)}), so every worker would fail the same way.${checking} To go on: ${envRecovery(h, cmd)}.`;
}
