import { baseOf } from "../streams/landed.js";
import { baseRefs } from "../git/refs.js";
import type { GateName } from "../ledger/gate-names.js";
import { blobAt, changes, commitAt, firstParentOnly, mergeBase, topLevel, WORKTREE, type Checked } from "../git/gate-read.js";
import { consumeAnswer, isYes, latestOwnerDecision } from "../ledger/answers.js";
import { taskKind } from "../ledger/spec.js";
import { isSpikeTask } from "../streams/spike.js";
import { effectiveMode } from "../ledger/modes.js";
import { existsSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Question, Task } from "../ledger/ledger.js";
import { ownerAnswered } from "../authority/index.js";
import {
  areaOf,
  emptyBaseline,
  formatFinding,
  initialBaseline,
  judge,
  measure,
  plannedRegressions,
  projectAreas,
  readBaseline,
  updateBaseline,
  writeBaseline,
  type Baseline,
  type Finding,
  type Judgement,
  type MetricName,
} from "./health.js";
import { BEHAVIOURAL, METRICS } from "./health-config.js";
import { readText } from "../text/lines.js";

/** What `orchid health` recorded for a task: the done gate reads it. */
export interface HealthRecord {
  commit: string | null;
  at: string;
  findings: Finding[];
  improved: number;
}

const recordKey = (task: string) => `health:${task}`;
const SPIKE_KEY = (task: string) => `task.kind:${task}`;
const EXCEPTIONS = "ratchet.exceptions";
const NO_CHECK = "has no health check";
export const exceptionTag = (task: string, metric: string, scope: string) => `ratchet:${task}:${metric}:${scope}`;

export function isSpike(ledger: Ledger, taskId: string): boolean {
  return isSpikeTask(ledger, taskId);
}
export function setSpike(ledger: Ledger, taskId: string, on: boolean): void {
  ledger.setSetting(SPIKE_KEY(taskId), on ? "spike" : undefined);
  ledger.logEvent("task.kind", { task: taskId, kind: on ? "spike" : "normal" });
}

export function healthRecord(ledger: Ledger, taskId: string): HealthRecord | undefined {
  const raw = ledger.getSetting(recordKey(taskId));
  return raw ? (JSON.parse(raw) as HealthRecord) : undefined;
}

export function healthOn(config: OrchidConfig): boolean {
  return METRICS.some((m) => config.health.metrics[m].on);
}

interface Touched {
  files: Set<string>;
  areas: Set<string>;
  deletedOnly: Set<string>;
}

/**
 * A gate read that failed, as the one-line error the health check stops with (#307): never git's
 * raw "Command failed", and never an empty answer that lets the ratchet pass.
 */
export class HealthReadError extends Error {}
const must = <T>(r: Checked<T>, what: string): T => {
  if (!r.ok) throw new HealthReadError(`Orchid can't ${what}: ${r.why}. ${r.fix}`);
  return r.out;
};

/** Where the branch at `cwd` left `base`, the base branch (baseOf). */
export function branchPoint(cwd: string, base: string): Checked<string | undefined> {
  return mergeBase(cwd, baseRefs(base));
}

/**
 * The commit the branch at `cwd` started from: the parent of its oldest own commit on its
 * first-parent line. Unlike the merge base, it stays put when main is merged into the branch,
 * which Orchid does to every open stream after each merge. Undefined on main itself or before
 * the branch has a commit of its own; not ok when git can't say.
 */
export function branchStart(cwd: string, base: string): Checked<string | undefined> {
  for (const b of baseRefs(base)) {
    const at = commitAt(cwd, b);
    if (!at.ok) return at;
    if (!at.out) continue;
    const own = firstParentOnly(cwd, "HEAD", at.out);
    if (!own.ok) return own;
    return own.out.length ? commitAt(cwd, `${own.out.at(-1)}^1`) : { ok: true, out: undefined };
  }
  return { ok: true, out: undefined };
}

/**
 * Files and areas a branch changed since it left `base`, the base branch (baseOf), against the
 * checkout as it is. Throws HealthReadError, one plain line, when git can't say (#307).
 */
export function touchedScopes(cwd: string, areas: Record<string, string[]>, base: string): Touched | undefined {
  const point = must(branchPoint(cwd, base), "tell where this branch left the base");
  if (!point) return undefined;
  const what = "tell which files this branch changes";
  const deleted = must(changes(cwd, point, WORKTREE, "D"), what);
  const kept = must(changes(cwd, point, WORKTREE, "d"), what);
  const files = new Set<string>(kept);
  const changed = new Map<string, boolean>(); // area → any change other than a deletion
  for (const file of deleted) changed.set(areaOf(file, areas), changed.get(areaOf(file, areas)) ?? false);
  for (const file of kept) changed.set(areaOf(file, areas), true);
  return { files, areas: new Set(changed.keys()), deletedOnly: new Set([...changed].filter(([, any]) => !any).map(([a]) => a)) };
}

/** Exceptions waiting for or granted by the owner, or recorded for a warn-only metric. */
interface PendingException {
  metric: MetricName;
  scope: string;
  value: number;
  reason: string;
  task: string;
  question?: number;
  by: string;
  until?: string;
  /** Who approved it, when no question was asked: the owner, or a note that it was only recorded. */
  approved?: string;
  /**
   * The ratchet escalation whose "Grant an exception" covers it (#285 F3). Re-read like `question`:
   * if the owner changes that answer within the change window, the exception is withdrawn.
   */
  grant?: number;
}

/** Whether a metric can block a merge: type and lint errors, or every metric with health.blockVanity. */
export function metricBlocks(config: OrchidConfig, metric: MetricName): boolean {
  return BEHAVIOURAL.has(metric) || config.health.blockVanity;
}

const ESCALATION = (task: string) => `ratchet.escalation:${task}`;
export const escalationTag = (task: string) => `ratchet-escalation:${task}`;
export const GRANT = "Grant an exception";

/** What a ratchet escalation's "Grant an exception" authorizes: the findings its question named. */
interface EscalationScope {
  question: number;
  findings: { metric: MetricName; scope: string; value: number }[];
}

/**
 * A task failed its ratchets `failures` times: block it and ask the owner to re-plan, grant an
 * exception, or drop it. The question names exactly what "Grant an exception" authorizes (the
 * open findings of the task's last health check, at no worse than their values), so that answer
 * covers the worker's `ratchet allow` for them afterwards (#285 F3). With no open finding to
 * name, it authorizes nothing, and each exception asks as before.
 */
export function escalateRatchet(ledger: Ledger, task: Task, failures: number, reason: string): Question {
  const named = (healthRecord(ledger, task.id)?.findings ?? []).filter((f) => !f.allowedBy);
  const covers = named.length
    ? ` "${GRANT}" records an exception, with the worker's reason, for: ${named.map(formatFinding).join("; ")}, at no worse than these values.`
    : "";
  const q = ledger.askQuestion({
    agent_id: escalationTag(task.id),
    kind: "choose",
    text: `${task.id} failed its code-health ratchets ${failures} times: ${reason}${covers}`,
    // No "Make it a spike": a spike explores an open question; it is not a way past production checks (#136).
    options: ["Re-plan the task", GRANT, "Drop it"],
    recommend: "Re-plan the task",
    why: `It failed the same checks ${failures} times; a new approach is likelier to pass than another try.`,
  });
  const scope: EscalationScope = { question: q.id, findings: named.map((f) => ({ metric: f.metric, scope: f.scope, value: f.value })) };
  ledger.setSetting(ESCALATION(task.id), named.length ? JSON.stringify(scope) : undefined);
  return q;
}

/**
 * The owner's "Grant an exception" on the task's escalation, when its question named this finding
 * at this value or better: the question that authorizes the exception, else undefined.
 */
function grantedByEscalation(ledger: Ledger, task: string, finding: Finding): number | undefined {
  const raw = ledger.getSetting(ESCALATION(task));
  if (!raw) return undefined;
  const scope = JSON.parse(raw) as EscalationScope;
  const q = ledger.getQuestion(scope.question);
  if (!q || !ownerAnswered(q) || q.answer !== GRANT) return undefined;
  const noWorse = (named: number) => (finding.metric === "coverage" ? finding.value >= named : finding.value <= named);
  const named = scope.findings.find((f) => f.metric === finding.metric && f.scope === finding.scope);
  if (!named || !noWorse(named.value)) return undefined;
  consumeAnswer(ledger, q);
  return q.id;
}

function pending(ledger: Ledger): PendingException[] {
  return JSON.parse(ledger.getSetting(EXCEPTIONS) ?? "[]") as PendingException[];
}

/**
 * Ask for an exception: a deliberate step backwards with a reason. The owner's own request
 * applies at once. An agent's for a warn-only metric is recorded with its reason and applies at
 * once too (owner, 2026-12-05: questions should be rare); only a metric that blocks (type and
 * lint errors) asks the owner. Strict tasks, which the owner chose for one task, get none.
 */
export function requestException(
  ledger: Ledger,
  input: { metric: MetricName; scope: string; task: string; reason: string; until?: string; strict: boolean; blocks?: boolean },
  who: { owner: boolean; actor: string },
): { granted: boolean; question?: number; message: string } {
  if (input.strict) return { granted: false, message: `${input.task} is strict: no ratchet exceptions. Rethink the approach, or ask the owner to change the task.` };
  if (!METRICS.includes(input.metric)) throw new Error(`No metric ${input.metric}. Metrics: ${METRICS.join(", ")}.`);
  const record = healthRecord(ledger, input.task);
  const finding = record?.findings.find((f) => f.metric === input.metric && f.scope === input.scope);
  if (!finding) throw new Error(`No ${input.metric} finding for ${input.scope} in ${input.task}'s last health check. Run orchid health --task ${input.task} first.`);
  const list = pending(ledger);
  const entry: PendingException = { metric: input.metric, scope: input.scope, value: finding.value, reason: input.reason, task: input.task, by: who.actor, ...(input.until ? { until: input.until } : {}) };
  const blocks = input.blocks ?? BEHAVIOURAL.has(input.metric);
  if (!who.owner && !blocks) {
    entry.approved = `recorded by ${who.actor} (warn-only metric)`;
    list.push(entry);
    ledger.setSetting(EXCEPTIONS, JSON.stringify(list));
    ledger.logEvent("ratchet.exception", { ...entry, granted: true }, who.actor);
    return { granted: true, message: `Recorded the exception for ${input.metric} ${input.scope} with its reason (a warn-only metric, so the owner is not asked).` };
  }
  const escalation = who.owner ? undefined : grantedByEscalation(ledger, input.task, finding);
  if (escalation !== undefined) {
    entry.grant = escalation;
    list.push(entry);
    ledger.setSetting(EXCEPTIONS, JSON.stringify(list));
    ledger.logEvent("ratchet.exception", { ...entry, granted: true }, who.actor);
    return { granted: true, message: `Recorded the exception for ${input.metric} ${input.scope}: the owner granted it in question #${escalation}, which named it.` };
  }
  if (!who.owner) {
    const q = ledger.askQuestion({
      agent_id: exceptionTag(input.task, input.metric, input.scope),
      kind: "confirm",
      text: `Allow ${input.metric} in ${input.scope} to be ${finding.value} (bar ${finding.bar}) for ${input.task}? Reason: ${input.reason}`,
      recommend: "reject",
      why: "Fixing it keeps the bar; approve only if the reason convinces you.",
    });
    entry.question = q.id;
  }
  list.push(entry);
  ledger.setSetting(EXCEPTIONS, JSON.stringify(list));
  ledger.logEvent("ratchet.exception", { ...entry, granted: who.owner }, who.actor);
  return who.owner
    ? { granted: true, message: `Exception recorded for ${input.metric} ${input.scope}; the next orchid health --write keeps it in the baseline with its reason.` }
    : { granted: false, question: entry.question, message: `Asked the owner (question #${entry.question}). Run orchid health again once they answer.` };
}

/** Exceptions the owner has granted (directly, or by answering yes), as baseline notes. Refused ones are dropped. */
function grantedNotes(ledger: Ledger): Baseline["notes"] {
  const out: Baseline["notes"] = [];
  const keep: PendingException[] = [];
  for (const e of pending(ledger)) {
    let approved: string | undefined;
    if (e.grant !== undefined) {
      const q = consumeAnswer(ledger, e.grant);
      if (q && ownerAnswered(q) && q.answer === GRANT) approved = `owner, question #${e.grant} (${GRANT})`;
    } else if (e.question === undefined) approved = e.approved ?? "owner";
    else {
      const q = consumeAnswer(ledger, e.question);
      if (!q || q.status === "open") {
        keep.push(e);
        continue;
      }
      if (isYes(q)) approved = `owner, question #${e.question}`;
    }
    keep.push(e);
    if (approved) out.push({ metric: e.metric, scope: e.scope, value: e.value, reason: e.reason, ...(e.until ? { until: e.until } : {}), approved, at: new Date().toISOString() });
  }
  return out;
}

export interface HealthCheckInput {
  ledger: Ledger;
  config: OrchidConfig;
  /** The main checkout, measured for a first baseline when the branch has none. */
  root: string;
  /** The worktree to judge. */
  cwd: string;
  task?: Task;
  base?: string;
  /** Write tightened bars and granted exceptions into the worktree's baseline file. */
  write?: boolean;
  /** Judge every scope, not just what the branch touched. */
  all?: boolean;
  run?: (command: string, cwd: string) => string;
}

export interface HealthCheckResult {
  judgement: Judgement;
  open: Finding[];
  changed: string[];
  baselineFile: string;
  createdBaseline: boolean;
  scout: string;
}

/**
 * The bars a branch is judged against: the baseline as it was where the branch started (owner,
 * 2026-12-05). Bars tighten only when work lands on main, so a bar tightened after a branch
 * started applies to branches started after it, never to work already under way, even once main
 * is merged into it. On main itself, or before the branch has commits of its own, that is the
 * checkout's file. Exceptions the branch recorded in its own file still count.
 */
export function branchBaseline(cwd: string, file: string, base: string): Baseline | undefined {
  const own = readBaseline(file);
  const point = must(branchStart(cwd, base), "tell where this branch started");
  if (!point) return own;
  const rel = path.relative(must(topLevel(cwd), "find this checkout's top folder"), file).split(path.sep).join("/");
  const entry = must(blobAt(cwd, point, rel, "base"), `read the health baseline where this branch started`);
  // Main had no baseline when the branch started: the branch's own (a first baseline) applies.
  if (entry.kind !== "file") return own;
  let atPoint: Baseline;
  try {
    const raw = JSON.parse(entry.text) as Partial<Baseline>;
    atPoint = { version: 1, bars: raw.bars ?? {}, notes: raw.notes ?? [] };
  } catch {
    // A baseline main had but that doesn't parse sets no bars: the branch's own applies, as before.
    return own;
  }
  const notes = [...atPoint.notes, ...(own?.notes ?? []).filter((n) => !atPoint!.notes.some((x) => x.metric === n.metric && x.scope === n.scope && x.value === n.value))];
  return { ...atPoint, notes };
}

export function runHealthCheck(input: HealthCheckInput): HealthCheckResult {
  const { ledger, config } = input;
  const areas = projectAreas(ledger);
  const file = path.join(input.cwd, config.health.baseline);
  let baseline = branchBaseline(input.cwd, file, input.base ?? baseOf(config));
  let createdBaseline = false;
  if (!baseline) {
    // First run: today's main sets the bars for what is already over budget, so nothing is flagged retroactively.
    baseline = initialBaseline(measure({ cwd: input.root, config: config.health, areas, run: input.run }, { duplicateMinLines: config.checks.duplicateMinLines }), config.health);
    createdBaseline = true;
  }
  baseline = { ...baseline, notes: [...baseline.notes, ...grantedNotes(ledger).filter((n) => !baseline!.notes.some((x) => x.metric === n.metric && x.scope === n.scope && x.value === n.value))] };
  const measured = measure({ cwd: input.cwd, config: config.health, areas, run: input.run }, { duplicateMinLines: config.checks.duplicateMinLines });
  const touched = input.all ? undefined : touchedScopes(input.cwd, areas, input.base ?? baseOf(config));
  const planText = input.task?.plan_path && existsSync(input.task.plan_path) ? readText(input.task.plan_path) : "";
  const planned = planText && plannedApproved(ledger, input.task!) ? plannedRegressions(planText) : [];
  const judgement = judge(measured, baseline, config.health, { touched, planned });
  const open = judgement.findings.filter((f) => !f.allowedBy);
  let changed: string[] = [];
  if (input.write || createdBaseline) {
    const next = updateBaseline(baseline, judgement);
    changed = next.changed;
    if (createdBaseline || changed.length || next.baseline.notes.length !== (readBaseline(file)?.notes.length ?? 0)) writeBaseline(file, next.baseline);
  }
  if (input.task) {
    // No commit when git can't read HEAD: the record then matches no commit, so the ratchet gate asks for a new run.
    const head = commitAt(input.cwd, "HEAD");
    const commit: string | null = head.ok ? head.out ?? null : null;
    const record: HealthRecord = { commit, at: new Date().toISOString(), findings: judgement.findings, improved: judgement.improved.length };
    ledger.setSetting(recordKey(input.task.id), JSON.stringify(record));
    ledger.logEvent("health.checked", { task: input.task.id, commit, open: open.length, allowed: judgement.findings.length - open.length, improved: judgement.improved.length });
  }
  // The scout rule, as a nudge: never blocks, because it is easy to fake.
  const scout = judgement.improved.length
    ? `Scout rule: ${judgement.improved.length} number(s) in the areas you touched got better.`
    : "Scout rule: no number in the areas you touched got better. Leave it a little better if you can (a warning fixed, a long file split where it reads better).";
  return { judgement, open, changed, baselineFile: file, createdBaseline, scout };
}

/** A plan's planned regressions count only once the owner approved them at planning (question tagged regression:<task>). */
export function plannedApproved(ledger: Ledger, task: Task): boolean {
  return isYes(latestOwnerDecision(ledger, `regression:${task.id}`));
}

/** Failed ratchet checks and flagged gaming for a task: they share the task's retry budget. A missing health check is not a failure. */
export function ratchetFailures(ledger: Ledger, taskId: string): number {
  const blocked = ledger
    .listEvents({ kind: "gate.blocked", limit: 100_000 })
    .filter((e) => e.payload.task === taskId && String(e.payload.gate ?? "").startsWith("ratchet") && !String(e.payload.reason ?? "").includes(NO_CHECK)).length;
  const gaming = ledger.listEvents({ kind: "ratchet.gaming", limit: 100_000 }).filter((e) => e.payload.task === taskId).length;
  return blocked + gaming;
}

/**
 * The done gate's ratchet check: a health record for the task's head commit, with nothing open.
 * Behavioural findings use the "ratchet" gate; vanity ones "ratchet_vanity" (warn by default).
 */
export function ratchetGate(ledger: Ledger, config: OrchidConfig, task: Task, head: string): { ok: false; reason: string; gate: GateName } | undefined {
  if (!healthOn(config) || isSpike(ledger, task.id)) return undefined;
  const behaviouralOn = (["lintErrors", "typeErrors"] as MetricName[]).some((m) => config.health.metrics[m].on);
  const record = healthRecord(ledger, task.id);
  if (!record || record.commit !== head) {
    return { ok: false, reason: `${task.id} ${NO_CHECK} on ${head.slice(0, 10)}. Run \`orchid health --task ${task.id} --write\` and commit the baseline if it changed.`, gate: behaviouralOn ? "ratchet" : "ratchet_vanity" };
  }
  // A foundation builds the structure later work leans on: new-code budgets warn only, but
  // existing code's ratchets still hold (a worse number needs a reason, not necessarily a fix).
  const foundation = taskKind(ledger, task.id) === "foundation";
  const open = record.findings.filter((f) => !f.allowedBy && !(foundation && f.kind === "over-budget"));
  const behavioural = open.filter((f) => f.behavioural);
  const list = behavioural.length ? behavioural : open;
  if (!list.length) return undefined;
  return {
    ok: false,
    reason: `${task.id} makes code health worse: ${list.slice(0, 5).map(formatFinding).join("; ")}${list.length > 5 ? `; and ${list.length - 5} more` : ""}.`,
    gate: behavioural.length ? "ratchet" : "ratchet_vanity",
  };
}

export { emptyBaseline };
