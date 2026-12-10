import type { Ledger } from "../ledger/ledger.js";
import { MIGRATIONS, schemaVersionOf } from "../ledger/schema.js";
import { activeEditor } from "../streams/next.js";
import type { ModelRole, Tier } from "./config.js";
import { declinedText } from "./label.js";
import type { Selection } from "./pick.js";

/**
 * The ledger's record of models (#256): each session's row says the model it runs on, why, and
 * the role, agent and task it worked for, so its spend (cost_usd) joins the task's outcome; a
 * `model.selected` event per start and a `model.fallback` event per decline; the task row keeps its
 * implementer's latest model. A stream's change of model, as Claude Code reports the models it runs,
 * is one `model.changed` event, which the stream's thread shows once.
 */

export interface SessionWork {
  session: string;
  role: ModelRole;
  agent?: string;
  task?: string;
  stream?: string;
}

const declinedKey = (work: Pick<SessionWork, "role" | "task">) => `models.declined:${work.task ?? work.role}`;
const streamKey = (stream: string) => `models.stream:${stream}`;

/**
 * How long a top-tier decline keeps the work on the next tier: a week, about one usage window, so
 * a changed task or a newer top-tier model gets another try without the owner clearing anything.
 */
export const DECLINE_MEMORY_DAYS = 7;

/** Whether the top tier declined this work (its task, or its role for work without one) in the last DECLINE_MEMORY_DAYS. */
export function topDeclined(ledger: Ledger, work: Pick<SessionWork, "role" | "task">, now = Date.now()): boolean {
  const at = Date.parse(ledger.getSetting(declinedKey(work)) ?? "");
  return Number.isFinite(at) && now - at < DECLINE_MEMORY_DAYS * 24 * 3600_000;
}

function setSessionModel(ledger: Ledger, session: string, fields: { model?: string | null; reason?: string; why?: string }, work?: SessionWork): void {
  ledger.ensureSession(session);
  if (fields.model !== undefined) ledger.db.prepare("UPDATE sessions SET model = ? WHERE id = ?").run(fields.model, session);
  if (fields.reason !== undefined) ledger.db.prepare("UPDATE sessions SET model_reason = ? WHERE id = ?").run(fields.reason, session);
  if (fields.why !== undefined) ledger.db.prepare("UPDATE sessions SET model_why = ? WHERE id = ?").run(fields.why, session);
  if (work) ledger.db.prepare("UPDATE sessions SET role = ?, agent_id = ?, task_id = ? WHERE id = ?").run(work.role, work.agent ?? null, work.task ?? null, session);
}

/** The work a session row was recorded for. */
function workOf(ledger: Ledger, session: string): (SessionWork & { reason?: string; model?: string }) | undefined {
  const row = ledger.db.prepare("SELECT role, agent_id, task_id, model, model_reason FROM sessions WHERE id = ?").get(session) as
    | { role: string | null; agent_id: string | null; task_id: string | null; model: string | null; model_reason: string | null }
    | undefined;
  if (!row?.role) return undefined;
  const agent = row.agent_id ? ledger.getAgent(row.agent_id) : undefined;
  const stream = agent?.stream_id ?? (row.task_id ? ledger.getTask(row.task_id)?.stream_id : undefined) ?? undefined;
  return { session, role: row.role as ModelRole, agent: row.agent_id ?? undefined, task: row.task_id ?? undefined, stream, reason: row.model_reason ?? undefined, model: row.model ?? undefined };
}

/** The task row keeps the model its implementer runs on. */
function setTaskModel(ledger: Ledger, work: SessionWork, model: string | undefined, reason: string | undefined): void {
  if (work.role !== "implementer" || !work.task) return;
  if (model !== undefined) ledger.db.prepare("UPDATE tasks SET model = ? WHERE id = ?").run(model, work.task);
  if (reason !== undefined) ledger.db.prepare("UPDATE tasks SET model_reason = ? WHERE id = ?").run(reason, work.task);
}

/**
 * One `model.changed` event when the stream's model differs from the last one it ran on; the first
 * is no change. Only the stream's editor (its running implementer) counts: that is the model its
 * board badge shows, so a verifier or reviewer on another tier alternating with it is no change.
 */
function noteStream(ledger: Ledger, work: SessionWork, model: string | undefined, reason: string, why: string, extra: Record<string, unknown> = {}): void {
  if (!work.stream || !model || !work.agent || work.role !== "implementer") return;
  if (activeEditor(ledger, work.stream)?.id !== work.agent) return;
  const before = ledger.getSetting(streamKey(work.stream));
  if (before === model) return;
  ledger.setSetting(streamKey(work.stream), model);
  if (before) ledger.logEvent("model.changed", { stream: work.stream, from: before, to: model, reason, why, session: work.session, ...extra }, "supervisor");
}

/** At a session's start: the model Orchid asked for and why. */
export function recordSelection(ledger: Ledger, work: SessionWork, sel: Selection): void {
  ledger.db.transaction(() => {
    setSessionModel(ledger, work.session, { model: sel.model ?? null, reason: sel.reason, why: sel.why }, work);
    setTaskModel(ledger, work, sel.model, sel.reason);
    ledger.logEvent(
      "model.selected",
      { session: work.session, role: work.role, agent: work.agent ?? null, task: work.task ?? null, stream: work.stream ?? null, model: sel.model ?? null, tier: sel.tier ?? null, reason: sel.reason },
      "supervisor",
    );
  })();
}

/** Claude Code said which model the session runs on (its init): an alias becomes the model's id. `why` is the selection's short reason. */
export function recordRunning(ledger: Ledger, session: string, model: string, why?: string): void {
  const work = workOf(ledger, session);
  if (!work) return;
  ledger.db.transaction(() => {
    if (work.model !== model) {
      setSessionModel(ledger, session, { model });
      setTaskModel(ledger, work, model, undefined);
    }
    // Compared as Claude Code names models, so an alias and the id it stands for are no change.
    noteStream(ledger, work, model, work.reason ?? "", why ?? work.reason ?? "");
  })();
}

/**
 * The model declined the session's request (Claude Code's refusal fallback): with `to`, the session
 * went on, conversation and all, on that model; without, its turn ended. A top-tier decline starts
 * the work on `next` (the tier below) for DECLINE_MEMORY_DAYS; the session's task, agent and stream
 * stay as they were.
 */
export function recordDecline(ledger: Ledger, session: string, d: { from: string; to?: string; category?: string | null }, at: { tier?: Tier; next?: string } = {}): void {
  const { tier } = at;
  const work = workOf(ledger, session);
  if (!work) return;
  const reason = `${d.from} declined${d.category ? ` (${d.category})` : ""}${d.to ? `; continued on ${d.to}` : "; the turn ended"}`;
  // A top-tier decline holds the work on `next` for a while: both thread lines say how long.
  const held = tier === "top" && at.next ? { task: work.task ?? null, next: at.next } : {};
  ledger.db.transaction(() => {
    if (d.to) {
      setSessionModel(ledger, session, { model: d.to, reason: `${work.reason ? `${work.reason}; ` : ""}${reason}`, why: declinedText(d.from, d.category) });
      setTaskModel(ledger, work, d.to, `${work.reason ? `${work.reason}; ` : ""}${reason}`);
    }
    if (tier === "top") ledger.setSetting(declinedKey(work), new Date().toISOString());
    ledger.logEvent("model.fallback", { session, role: work.role, agent: work.agent ?? null, task: work.task ?? null, stream: work.stream ?? null, from: d.from, to: d.to ?? null, category: d.category ?? null, tier: tier ?? null, ...held }, "supervisor");
    if (d.to) noteStream(ledger, work, d.to, reason, declinedText(d.from, d.category), held);
  })();
}

export interface ModelShown {
  model: string;
  reason: string | null;
  /** The reason in plain words, for the owner; null for rows from before it was recorded. */
  why: string | null;
}

/** The schema version that has the model columns (the session-models migration). */
const MODELS_SCHEMA = MIGRATIONS.findIndex((m) => m.name === "session-models") + 1;

/**
 * Whether the ledger records models yet. A ledger opened read-only before it is migrated
 * (`orchid status --no-reconcile`, #332) has no model columns, and shows no models.
 */
function recordsModels(ledger: Ledger): boolean {
  return schemaVersionOf(ledger.db) >= MODELS_SCHEMA;
}

/** The orchestrator's model: its latest session's. */
export function orchestratorModel(ledger: Ledger): ModelShown | undefined {
  if (!recordsModels(ledger)) return undefined;
  const row = ledger.db.prepare("SELECT model, model_reason, model_why FROM sessions WHERE role = 'orchestrator' AND model IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1").get() as
    | { model: string; model_reason: string | null; model_why: string | null }
    | undefined;
  return row ? { model: row.model, reason: row.model_reason, why: row.model_why } : undefined;
}

/**
 * The model a stream's work runs on now: its editor's session's. Undefined while nothing works in
 * the stream, and for an editor with no session of its own (a subagent of the orchestrator, which
 * inherits its model): the orchestrator's model is shown once, not repeated on every stream.
 */
export function streamModel(ledger: Ledger, stream: string): ModelShown | undefined {
  if (!recordsModels(ledger)) return undefined;
  const editor = activeEditor(ledger, stream);
  if (!editor) return undefined;
  const row = ledger.db.prepare("SELECT model, model_reason, model_why FROM sessions WHERE agent_id = ? AND model IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1").get(editor.id) as
    | { model: string; model_reason: string | null; model_why: string | null }
    | undefined;
  return row ? { model: row.model, reason: row.model_reason, why: row.model_why } : undefined;
}

/** The orchestrator's model and each open stream's that has work running, for `orchid status`. */
export function modelsInUse(ledger: Ledger): { orchestrator?: ModelShown; streams: { id: string; name: string; model: ModelShown }[] } {
  const streams = ledger
    .listStreams()
    .filter((s) => s.status !== "merged" && s.status !== "dropped")
    .flatMap((s) => {
      const model = streamModel(ledger, s.id);
      return model ? [{ id: s.id, name: s.display_name || s.id, model }] : [];
    });
  return { orchestrator: orchestratorModel(ledger), streams };
}
