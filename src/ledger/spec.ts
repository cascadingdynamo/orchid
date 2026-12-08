import { baseRefs } from "../git/refs.js";
import { execGit } from "../git/daemon-git.js";
import { isYes, latestOwnerDecision } from "./answers.js";
import { TEST_FILE } from "../maintenance/diff.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { ownsPath } from "../streams/next.js";
import type { Ledger, Question, Task } from "./ledger.js";
import { effectiveMode } from "./modes.js";

/**
 * Feature intake (Marc, 2026-12-05). People ask for features; the work should still be a
 * proper implementation. A feature, a foundation or a large task carries a short spec in its
 * plan file (the spec lives with its task), and code enforces it:
 *
 * - the spec gate (moving to ready): Problem, Extends (what exists to build on), Acceptance
 *   criteria with ids (AC1, AC2...), Non-goals, Assumed reading, and Easier next time. A strict
 *   task also needs the owner's approval of the spec.
 * - the acceptance gate (moving to done): every criterion id appears in a test the branch adds
 *   or changes, so each criterion maps to a test that the passing run covers.
 *
 * Ambiguity: the agent records the reading it assumed. It asks the owner one question only
 * when the reading would change the design, through `orchid question ask`.
 */

export type TaskKind = "normal" | "feature" | "foundation" | "spike";
export const TASK_KINDS: TaskKind[] = ["normal", "feature", "foundation", "spike"];

const KIND_KEY = (task: string) => `task.kind:${task}`;

export function taskKind(ledger: Ledger, taskId: string): TaskKind {
  const v = ledger.getSetting(KIND_KEY(taskId));
  return (TASK_KINDS as string[]).includes(v ?? "") ? (v as TaskKind) : "normal";
}

export function setTaskKind(ledger: Ledger, taskId: string, kind: TaskKind): void {
  ledger.setSetting(KIND_KEY(taskId), kind === "normal" ? undefined : kind);
  ledger.logEvent("task.kind", { task: taskId, kind });
}

export const SPEC_SECTIONS = ["Problem", "Extends", "Acceptance criteria", "Non-goals", "Assumed reading", "Easier next time"] as const;

export const SPEC_TEMPLATE = `## Problem
Who needs this and why, in a sentence or two. The request as asked, then the need behind it.

## Extends
What already exists that this builds on or changes (modules, interfaces, patterns). Search
first: \`orchid catalog\`, \`orchid docs find <topic>\`. "Nothing yet" only after a search.

## Acceptance criteria
- AC1: an outcome a test can check.
- AC2: ...
Each id must appear in a test the branch adds or changes (in its name or a comment).

## Non-goals
What this deliberately does not do.

## Assumed reading
How an ambiguous request was read, and why. Ask the owner one question only when another
reading would change the design; otherwise record the reading here and go on.

## Easier next time
What would make this kind of change easier in future. If it is a foundation worth doing
first, say "Foundation: <title>" and add it as a foundation task this one depends on.
`;

export const FOUNDATION_SECTIONS = ["Unblocks"] as const;

export const specTag = (taskId: string) => `spec:${taskId}`;
/** The plan-approval question for a high-risk task is tagged so it can be found again. */
export const approvalTag = (taskId: string) => `plan:${taskId}`;

/** The owner's yes to a high-risk plan (Approve, not just any yes), if they gave one. */
export function planApproval(ledger: Ledger, taskId: string): Question | undefined {
  const q = latestOwnerDecision(ledger, approvalTag(taskId));
  return q && isYes(q) && /^approved?$/i.test(q.answer ?? "") ? q : undefined;
}

/**
 * A line under ## Files that only names a path: `- src/a.ts`, `` `lib/b.js` ``, `* c.md`. It must
 * look like one (a folder, an extension or a glob), so a lone word such as "Everything" counts.
 */
const isBarePath = (line: string) => /^[\w./@*{}[\]+~-]+$/.test(line) && /\/|\.\w+$|\*/.test(line);

/**
 * What the owner approves in a high-risk plan, as a digest of every line in order, whitespace
 * aside, headings included (#286 D3). One thing is left out: a line under ## Files that only names
 * a path, so touching a different set of files is not a departure on its own. Anything else in
 * Files, all of Test plan, and any added heading count, since prose there can widen the scope.
 */
export function planFingerprint(text: string): string {
  const kept: string[] = [];
  let section: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const h = /^#{1,6} (.+)$/.exec(line);
    if (h) section = h[1]!.toLowerCase();
    else if (section === "files" && isBarePath(line.replace(/^[-*+] /, "").replace(/`/g, ""))) continue;
    kept.push(line);
  }
  return createHash("sha256").update(kept.join("\n")).digest("hex").slice(0, 16);
}

const askedKey = (taskId: string) => `plan.asked:${taskId}`;

/** Keep what the plan said when the owner was asked to approve it, so a later departure is seen. */
export function recordPlanAsked(ledger: Ledger, taskId: string, question: number, planText: string): void {
  ledger.setSetting(askedKey(taskId), JSON.stringify({ question, digest: planFingerprint(planText) }));
}

function askedRecord(ledger: Ledger, taskId: string): { question: number; digest: string } | undefined {
  try {
    return JSON.parse(ledger.getSetting(askedKey(taskId)) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}

/** The owner approved this plan as it reads now: what they were asked is what the file says. */
export function approvedAsWritten(ledger: Ledger, taskId: string, planText: string): boolean {
  const q = planApproval(ledger, taskId);
  const asked = askedRecord(ledger, taskId);
  return !!q && asked?.question === q.id && asked.digest === planFingerprint(planText);
}

/**
 * Whether the owner's approval of a task's high-risk plan still covers its work (#286 D3):
 * undefined when it does, else why not. It stops covering when the plan's scope, risk or spec
 * changed since they were asked, or a gate on the task was forced past after their yes.
 */
export function planDeparture(ledger: Ledger, task: Task): string | undefined {
  const q = planApproval(ledger, task.id);
  if (!q) return `${task.id}'s plan has no approval from you`;
  const asked = askedRecord(ledger, task.id);
  const text = task.plan_path && existsSync(task.plan_path) ? readFileSync(task.plan_path, "utf8") : undefined;
  if (!asked || asked.question !== q.id || text === undefined) return `${task.id}'s plan as approved (#${q.id}) is not on record`;
  if (planFingerprint(text) !== asked.digest) return `${task.id}'s plan changed since you approved it (#${q.id})`;
  const forced = ledger.listEvents({ kind: "gate.forced", limit: 100_000 }).find((e) => e.payload.task === task.id && e.ts >= (q.answered_at ?? ""));
  if (forced) return `${task.id} was forced past the ${String(forced.payload.gate ?? "")} gate after you approved its plan`;
  return undefined;
}

/** The plan's sections, by lower-case heading. */
export function planSections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const h = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = h[1]!.toLowerCase();
      out.set(current, "");
    } else if (current) out.set(current, out.get(current)! + line + "\n");
  }
  return out;
}

/** Criterion ids in the Acceptance criteria section: `- AC1: ...`. */
export function acceptanceIds(text: string): string[] {
  const body = planSections(text).get("acceptance criteria") ?? "";
  return [...new Set([...body.matchAll(/^\s*[-*]\s*\**(AC\d+)\b/gm)].map((m) => m[1]!))];
}

function planFiles(text: string): string[] {
  const body = planSections(text).get("files") ?? "";
  return body
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s*/, "").replace(/`/g, "").trim())
    .filter(Boolean);
}

/** A spec is needed for features and foundations, for high-risk work, and for plans that touch many files. */
export function needsSpec(ledger: Ledger, config: Pick<OrchidConfig, "intake">, task: Task, planText: string, risk?: string): boolean {
  const kind = taskKind(ledger, task.id);
  if (kind === "feature" || kind === "foundation") return true;
  if (kind === "spike") return false;
  if ((risk ?? task.risk) === "high") return true;
  return planFiles(planText).length >= config.intake.specFiles;
}

export interface SpecCheck {
  missing: string[];
  criteria: string[];
}

export function checkSpec(text: string, kind: TaskKind): SpecCheck {
  const sections = planSections(text);
  const missing: string[] = [];
  for (const s of [...SPEC_SECTIONS, ...(kind === "foundation" ? FOUNDATION_SECTIONS : [])]) {
    if (!(sections.get(s.toLowerCase()) ?? "").trim()) missing.push(s);
  }
  const criteria = acceptanceIds(text);
  if (!missing.includes("Acceptance criteria") && !criteria.length) missing.push("Acceptance criteria with ids (- AC1: ...)");
  return { missing, criteria };
}

type GateResult = { ok: false; reason: string; gate: string } | undefined;

/** The spec gate, run when a task with a plan moves to ready. */
export function specGate(ledger: Ledger, config: OrchidConfig, task: Task, planFile: string, planText: string, risk?: string): GateResult {
  if (!needsSpec(ledger, config, task, planText, risk)) return undefined;
  const kind = taskKind(ledger, task.id);
  const spec = checkSpec(planText, kind);
  const why = kind === "feature" || kind === "foundation" ? `is a ${kind}` : (risk ?? task.risk) === "high" ? "is high risk" : `touches ${config.intake.specFiles} or more files`;
  if (spec.missing.length) {
    return { ok: false, gate: "spec", reason: `${task.id} ${why}, so its plan needs a spec: ${spec.missing.join(", ")}. Add the sections to ${planFile} (template: \`orchid spec template\`).` };
  }
  // A high-risk plan's approval approves its spec too, when the owner saw it: the same file, unchanged since they were asked (#286 D3).
  if ((risk ?? task.risk) === "high" && approvedAsWritten(ledger, task.id, planText)) return undefined;
  if (effectiveMode(ledger, config, "spec", { ...task, risk: (risk ?? task.risk) as Task["risk"] }) === "strict") {
    const q = latestOwnerDecision(ledger, specTag(task.id));
    if (!q || !isYes(q)) {
      return { ok: false, gate: "spec", reason: `${task.id} is strict, so the owner approves its spec first${q?.status === "open" ? ` (question #${q.id} is waiting)` : ""}.` };
    }
  }
  return undefined;
}

/** Test files the branch added or changed since it left main. */
export function changedTests(cwd: string, base?: string): string[] | undefined {
  const git = (...args: string[]) => execGit(["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 50 * 1024 * 1024 });
  let mergeBase: string | undefined;
  for (const b of baseRefs(base)) {
    try {
      mergeBase = git("merge-base", "HEAD", b).trim();
      break;
    } catch {
      // Next.
    }
  }
  if (!mergeBase) return undefined;
  return git("diff", "--name-only", "--diff-filter=AM", mergeBase)
    .split("\n")
    .filter((f) => f && TEST_FILE.test(f) && existsSync(path.join(cwd, f)));
}

/** The acceptance gate, run at done: each criterion id appears in a test this branch adds or changes. */
export function acceptanceGate(ledger: Ledger, task: Task, planFile: string | null | undefined, cwd: string, extraTests: string[] = []): GateResult {
  if (!planFile || !existsSync(planFile)) return undefined;
  const ids = acceptanceIds(readFileSync(planFile, "utf8"));
  if (!ids.length) return undefined;
  const tests = changedTests(cwd);
  if (!tests) return undefined;
  const files = [...new Set([...tests, ...extraTests.filter((f) => !ownsPath(tests, f))])];
  const text = files.map((f) => readFileSync(path.join(cwd, f), "utf8")).join("\n");
  const missing = ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(text));
  if (!missing.length) return undefined;
  return {
    ok: false,
    gate: "acceptance",
    reason: `${task.id}'s acceptance criteria ${missing.join(", ")} have no test: put each id in the name or a comment of a test this branch adds or changes${tests.length ? ` (changed tests: ${tests.slice(0, 4).join(", ")})` : " (it changes no test file)"}.`,
  };
}
