import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { ownsPath } from "../streams/next.js";
import type { Ledger, Task } from "./ledger.js";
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
  if (effectiveMode(ledger, config, "spec", { ...task, risk: (risk ?? task.risk) as Task["risk"] }) === "strict") {
    const q = ledger.listQuestions().filter((x) => x.agent_id === specTag(task.id)).at(-1);
    if (!q || q.status !== "answered" || !/^(y|yes|approve|approved|ok)$/i.test((q.answer ?? "").trim())) {
      return { ok: false, gate: "spec", reason: `${task.id} is strict, so the owner approves its spec first${q?.status === "open" ? ` (question #${q.id} is waiting)` : ""}.` };
    }
  }
  return undefined;
}

const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;

/** Test files the branch added or changed since it left main. */
export function changedTests(cwd: string, base?: string): string[] | undefined {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 50 * 1024 * 1024 });
  let mergeBase: string | undefined;
  for (const b of base ? [base] : ["main", "master", "origin/main", "origin/master"]) {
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
