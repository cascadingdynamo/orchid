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

/** A command's first word, after any `VAR=value` settings: lower case, a path or a tool name, never a capitalised word of prose. */
const COMMAND_START = /^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*[a-z0-9_./@-]+(?:\s|$)/;

/**
 * A line under ## Test plan that is only a command, with no prose: one backticked command
 * (`` `npm run e2e` ``) or an `orchid run ... -- <command>` line. "Also rotate keys" is prose,
 * backticked or not, and so is a command with a sentence after it.
 */
export function isBareCommand(line: string): boolean {
  const l = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
  const ticked = /^`([^`]+)`$/.exec(l);
  if (ticked) return COMMAND_START.test(ticked[1]!.trim());
  return /^orchid run \S+(?: --task \S+)? -- \S[^`]*$/.test(l) && !/[,;:]\s|\.\s|\.$/.test(l.slice(l.indexOf(" -- ") + 4));
}

/** What the owner approved in a high-risk plan: a digest of its content, and the bare test commands it listed. */
export interface PlanDigest {
  digest: string;
  /** The Test plan's bare commands, whitespace collapsed: removing or editing one departs from the plan. */
  tests: string[];
}

/**
 * What the owner approves in a high-risk plan (#286 D3), read so that only a material change
 * departs from it:
 *
 * - HTML comments are left out: they are the template's guidance (the high-risk definition), not
 *   the plan, so rewording them asks nothing;
 * - each section counts as its heading and its text with whitespace collapsed across the section,
 *   so re-wrapping a paragraph is the same plan; sections are compared as a set, so moving one is
 *   too, while renaming, adding or removing one is not;
 * - under ## Files, a line that only names a path is left out, so touching a different set of
 *   files is not a departure on its own; any other line there counts;
 * - under ## Test plan, a bare command (isBareCommand) may be added without a departure, but
 *   removing or editing an approved one departs (`tests`); prose there counts like anywhere else.
 */
export function planDigest(text: string): PlanDigest {
  const sections: { heading: string; lines: string[] }[] = [{ heading: "", lines: [] }];
  const tests: string[] = [];
  for (const raw of text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const h = /^#{1,6} (.+)$/.exec(line);
    if (h) {
      sections.push({ heading: h[1]!.toLowerCase(), lines: [] });
      continue;
    }
    const at = sections.at(-1)!;
    if (at.heading === "files" && isBarePath(line.replace(/^[-*+] /, "").replace(/`/g, ""))) continue;
    if (at.heading === "test plan" && isBareCommand(line)) {
      tests.push(line.replace(/^(?:[-*+]|\d+[.)])\s+/, ""));
      continue;
    }
    at.lines.push(line);
  }
  const perLine = (heading: string) => heading === "files" || heading === "test plan";
  const parts = sections
    .filter((s, i) => i > 0 || s.lines.length)
    .map((s) => `## ${s.heading}\n${perLine(s.heading) ? s.lines.join("\n") : s.lines.join(" ")}`)
    .sort();
  return { digest: createHash("sha256").update(parts.join("\n\n")).digest("hex").slice(0, 16), tests: [...new Set(tests)].sort() };
}

/** The plan's digest alone (planDigest). */
export function planFingerprint(text: string): string {
  return planDigest(text).digest;
}

/** Whether `text` departs from the plan the owner approved: its content changed, or an approved test command went. */
export function departsFrom(approved: PlanDigest, text: string): boolean {
  const now = planDigest(text);
  return now.digest !== approved.digest || approved.tests.some((t) => !now.tests.includes(t));
}

const askedKey = (taskId: string) => `plan.asked:${taskId}`;

/** Keep what the plan said when the owner was asked to approve it, so a later departure is seen. */
export function recordPlanAsked(ledger: Ledger, taskId: string, question: number, planText: string): void {
  ledger.setSetting(askedKey(taskId), JSON.stringify({ question, ...planDigest(planText) }));
}

function askedRecord(ledger: Ledger, taskId: string): ({ question: number } & PlanDigest) | undefined {
  try {
    const r = JSON.parse(ledger.getSetting(askedKey(taskId)) ?? "null");
    return r ? { ...r, tests: Array.isArray(r.tests) ? r.tests : [] } : undefined;
  } catch {
    return undefined;
  }
}

/** The owner approved this plan as it reads now: what they were asked is what the file says. */
export function approvedAsWritten(ledger: Ledger, taskId: string, planText: string): boolean {
  const q = planApproval(ledger, taskId);
  const asked = askedRecord(ledger, taskId);
  return !!q && asked?.question === q.id && !departsFrom(asked, planText);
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
  if (departsFrom(asked, text)) return `${task.id}'s plan changed since you approved it (#${q.id})`;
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
