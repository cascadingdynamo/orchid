import { consumeAnswer, isYes } from "../ledger/answers.js";
import { taskKind } from "../ledger/spec.js";
import { effectiveMode } from "../ledger/modes.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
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
  return ledger.getSetting(SPIKE_KEY(taskId)) === "spike";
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

/**
 * A spike skips ratchets while it explores, but cannot reach main until they pass. `block` is
 * the refusal when a spike in the stream holds the merge; `notes` are warnings to show. Both
 * `orchid stream merge` and Orchid's own landing pass ask here.
 */
export function spikeHold(ledger: Ledger, config: OrchidConfig, stream: string, force = false): { block?: string; notes: string[] } {
  const notes: string[] = [];
  if (!healthOn(config)) return { notes };
  for (const t of ledger.listTasks().filter((x) => x.stream_id === stream && isSpike(ledger, x.id))) {
    const record = healthRecord(ledger, t.id);
    const findings = record?.findings.filter((f) => !f.allowedBy) ?? [];
    if (record && !findings.length) continue;
    const gate = findings.some((f) => f.behavioural) || !record ? "ratchet" : "ratchet_vanity";
    const mode = effectiveMode(ledger, config, gate, t);
    const what = `${t.id} is a spike and cannot merge until its ratchets pass: ${record ? findings.slice(0, 3).map(formatFinding).join("; ") : "it has no health check"}. Run orchid health --task ${t.id}.`;
    if ((mode === "block" || mode === "strict") && !force) {
      ledger.logEvent("gate.blocked", { gate, stream, task: t.id, reason: what });
      return { block: what, notes };
    }
    if (mode !== "off") {
      ledger.logEvent(force ? "gate.forced" : "gate.would_block", { gate, stream, task: t.id, reason: what });
      notes.push(what);
    }
  }
  return { notes };
}

interface Touched {
  files: Set<string>;
  areas: Set<string>;
  deletedOnly: Set<string>;
}

const gitIn = (cwd: string) => (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 50 * 1024 * 1024 });

/** Where the branch at `cwd` left `base` (main or master by default). */
export function branchPoint(cwd: string, base?: string): string | undefined {
  const git = gitIn(cwd);
  for (const b of base ? [base] : ["main", "master", "origin/main", "origin/master"]) {
    try {
      return git("merge-base", "HEAD", b).trim();
    } catch {
      // Next.
    }
  }
  return undefined;
}

/**
 * The commit the branch at `cwd` started from: the parent of its oldest own commit on its
 * first-parent line. Unlike the merge base, it stays put when main is merged into the branch,
 * which Orchid does to every open stream after each merge. Undefined on main itself or before
 * the branch has a commit of its own.
 */
export function branchStart(cwd: string, base?: string): string | undefined {
  const git = gitIn(cwd);
  for (const b of base ? [base] : ["main", "master", "origin/main", "origin/master"]) {
    try {
      git("rev-parse", "--verify", "-q", `${b}^{commit}`);
    } catch {
      continue;
    }
    try {
      const own = git("rev-list", "--first-parent", "HEAD", `^${b}`).trim().split("\n").filter(Boolean);
      return own.length ? git("rev-parse", `${own.at(-1)}^1`).trim() : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Files and areas a branch changed since it left `base` (main or master by default). */
export function touchedScopes(cwd: string, areas: Record<string, string[]>, base?: string): Touched | undefined {
  const git = gitIn(cwd);
  const mergeBase = branchPoint(cwd, base);
  if (!mergeBase) return undefined;
  const files = new Set<string>();
  const changed = new Map<string, boolean>(); // area → any change other than a deletion
  for (const line of git("diff", "--name-status", "--no-renames", mergeBase).split("\n")) {
    const [status, file] = line.split("\t");
    if (!status || !file) continue;
    const area = areaOf(file, areas);
    if (status !== "D") files.add(file);
    changed.set(area, (changed.get(area) ?? false) || status !== "D");
  }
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
}

/** Whether a metric can block a merge: type and lint errors, or every metric with health.blockVanity. */
export function metricBlocks(config: OrchidConfig, metric: MetricName): boolean {
  return BEHAVIOURAL.has(metric) || config.health.blockVanity;
}

function pending(ledger: Ledger): PendingException[] {
  return JSON.parse(ledger.getSetting(EXCEPTIONS) ?? "[]") as PendingException[];
}

/**
 * Ask for an exception: a deliberate step backwards with a reason. The owner's own request
 * applies at once. An agent's for a warn-only metric is recorded with its reason and applies at
 * once too (owner, 2026-12-05: questions should be rare); only a metric that blocks (type and
 * lint errors) asks the owner. Strict tasks get none.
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
    if (e.question === undefined) approved = e.approved ?? "owner";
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
export function branchBaseline(cwd: string, file: string, base?: string): Baseline | undefined {
  const own = readBaseline(file);
  const point = branchStart(cwd, base);
  if (!point) return own;
  let atPoint: Baseline | undefined;
  try {
    const rel = path.relative(gitIn(cwd)("rev-parse", "--show-toplevel").trim(), file).split(path.sep).join("/");
    const raw = JSON.parse(gitIn(cwd)("show", `${point}:${rel}`)) as Partial<Baseline>;
    atPoint = { version: 1, bars: raw.bars ?? {}, notes: raw.notes ?? [] };
  } catch {
    // Main had no baseline when the branch started: the branch's own (a first baseline) applies.
    return own;
  }
  const notes = [...atPoint.notes, ...(own?.notes ?? []).filter((n) => !atPoint!.notes.some((x) => x.metric === n.metric && x.scope === n.scope && x.value === n.value))];
  return { ...atPoint, notes };
}

export function runHealthCheck(input: HealthCheckInput): HealthCheckResult {
  const { ledger, config } = input;
  const areas = projectAreas(ledger);
  const file = path.join(input.cwd, config.health.baseline);
  let baseline = branchBaseline(input.cwd, file, input.base);
  let createdBaseline = false;
  if (!baseline) {
    // First run: today's main sets the bars for what is already over budget, so nothing is flagged retroactively.
    baseline = initialBaseline(measure({ cwd: input.root, config: config.health, areas, run: input.run }, { duplicateMinLines: config.checks.duplicateMinLines }), config.health);
    createdBaseline = true;
  }
  baseline = { ...baseline, notes: [...baseline.notes, ...grantedNotes(ledger).filter((n) => !baseline!.notes.some((x) => x.metric === n.metric && x.scope === n.scope && x.value === n.value))] };
  const measured = measure({ cwd: input.cwd, config: config.health, areas, run: input.run }, { duplicateMinLines: config.checks.duplicateMinLines });
  const touched = input.all ? undefined : touchedScopes(input.cwd, areas, input.base);
  const planText = input.task?.plan_path && existsSync(input.task.plan_path) ? readFileSync(input.task.plan_path, "utf8") : "";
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
    let commit: string | null = null;
    try {
      commit = execFileSync("git", ["-C", input.cwd, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      commit = null;
    }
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
  return isYes(consumeAnswer(ledger, ledger.listQuestions().filter((x) => x.agent_id === `regression:${task.id}`).at(-1)));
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
export function ratchetGate(ledger: Ledger, config: OrchidConfig, task: Task, head: string): { ok: false; reason: string; gate: string } | undefined {
  if (!healthOn(config) || isSpike(ledger, task.id)) return undefined;
  const behaviouralOn = (["lintErrors", "typeErrors"] as MetricName[]).some((m) => config.health.metrics[m].on);
  const record = healthRecord(ledger, task.id);
  if (!record || record.commit !== head) {
    return { ok: false, reason: `${task.id} ${NO_CHECK} on ${head.slice(0, 10)}. Run \`orchid health --task ${task.id} --write\` and commit the baseline if it changed.`, gate: behaviouralOn ? "ratchet" : "ratchet_vanity" };
  }
  // A foundation builds the structure later work leans on: new-code budgets warn only, but
  // existing code must not get worse (its ratchets still hold).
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
