import { baseRefs } from "../git/refs.js";
import type { GateName } from "./gate-names.js";
import { changes, mergeBase, WORKTREE, type Checked } from "../git/gate-read.js";
import { isYes, latestOwnerDecision } from "./answers.js";
import { TEST_FILE } from "../maintenance/diff.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { DocArea } from "../docs/docs-config.js";
import { ownsPath } from "../streams/next.js";
import { filesInPlan, filesSection, templateComments } from "./plans.js";
import type { Ledger, Question, Task } from "./ledger.js";
import { effectiveMode } from "./modes.js";
import { doneWhenLines, fixedDoneWhen } from "./selfcheck.js";
import { LINE_BREAK, readText, toLf } from "../text/lines.js";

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

/**
 * A new task's kind: the one asked for, else a foundation when its roadmap section is drafted as
 * "Foundation: ..." (orchid adopt does), else none set (normal). The one place `task add` works it
 * out, before admission reads it (#286 D2).
 */
export function kindFor(asked: TaskKind | undefined, roadmapRef: string | undefined): TaskKind | undefined {
  return asked ?? (/^\s*foundation:/i.test(roadmapRef ?? "") ? "foundation" : undefined);
}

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

export const ACCEPTANCE_GUIDE = `<!-- Give each outcome an id, for example "- AC1: Empty input exports an empty file."
Put each id in a test the branch adds or changes (in its name or a comment). -->`;

export const SPEC_TEMPLATE = `## Problem
Who needs this and why, in a sentence or two. The request as asked, then the need behind it.

## Extends
What already exists that this builds on or changes (modules, interfaces, patterns). Search
first: \`orchid catalog\`, \`orchid docs find <topic>\`. "Nothing yet" only after a search.

## Acceptance criteria
${ACCEPTANCE_GUIDE}

## Non-goals
What this deliberately does not do.

## Assumed reading
How an ambiguous request was read, and why. Ask the owner one question only when another
reading would change the design; otherwise record the reading here and go on.

## Easier next time
What would make this kind of change easier in future. If it is a foundation worth doing
first, say "Foundation: <title>" and add it as a foundation task this one depends on.

## Class and foundation
Needed for high-risk work and plans whose Files fall in a before-merge area. Four short answers:
- Class: the recurring bug class this belongs to, or "new class: <name>".
- Rule lives in: the one function that will own the rule, and every other place that makes the
  same judgment today (found by search).
- Enforced by: what holds the boundary (the OS sandbox, the real program, a ref permission). Any
  parsing may only over-refuse.
- Tests: where the reproduced cases will live as tests.
`;

export const FOUNDATION_SECTIONS = ["Unblocks"] as const;
/** Boundary work names its bug class and where its rule lives, at planning (#339 P1). */
export const CLASS_SECTION = "Class and foundation";

/** The class a plan's Class and foundation section names (its `- Class:` answer), if it names one. */
export function planClass(text: string): string | undefined {
  const m = /^\s*[-*]?\s*\**class\**\s*:\s*(.+?)\s*$/im.exec(planSections(text).get(CLASS_SECTION.toLowerCase()) ?? "");
  return m?.[1] ? [...m[1]].slice(0, 160).join("") : undefined;
}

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
 * look like one (a folder, an extension or a glob), so a lone word such as "Everything" counts, and
 * not be prose shaped as a path (`also/rewrite/the/session/store`): the same rule as a test
 * command's path argument (proseAsPath, #317 class 5).
 */
const isBarePath = (line: string) => /^[\w./@*{}[\]+~-]+$/.test(line) && /\/|\.\w+$|\*/.test(line) && !proseAsPath(line);

/** The project's configured checks: which test commands a plan may add without asking again (#286 D3). */
export type ProjectChecks = Pick<OrchidConfig, "release" | "jobKinds">;

/** Shell operators, and a backtick inside the command: any of them makes a line more than one configured command. */
const SHELL_OPERATOR = /&&|\|\||[;|&<>`]|\$\(/;

/**
 * Words a shell or a person reads as a command or a step of their own (`rm`, `curl`, `and`,
 * `then`): no argument after a configured command may be one, with its dashes, folder or `=`
 * value aside (`--exec=rm`, `/bin/rm`). The list only adds refusals; the token shape below is the rule.
 */
const SHELL_WORDS = new Set(
  "rm rmdir curl wget sh bash zsh dash fish ksh eval exec source sudo su doas nc ncat netcat socat ssh scp rsync chmod chown mv cp dd ln tee xargs env kill pkill mkfifo nohup git node npx python python3 perl ruby php and or then also plus after before do done if fi else elif while until for in delete remove rewrite replace drop migrate move install uninstall publish push deploy".split(" "),
);

/**
 * Each test runner's own subcommand words (#286 D3): after a configured command that ends in the
 * runner's name (`npx vitest`, `vitest`, `cargo`), the first arguments may be one of these, read as
 * the runner's word, not plan prose. The one table: a runner not here takes none. Each entry is the
 * words in order; a RegExp matches one word (npm's script name, kept to test scripts).
 */
const RUNNER_SUBCOMMANDS: Record<string, readonly (readonly (string | RegExp)[])[]> = {
  vitest: [["run"], ["watch"], ["related"]],
  jest: [],
  cargo: [["test"], ["nextest", "run"]],
  go: [["test"]],
  dotnet: [["test"]],
  npm: [["test"], ["run", /^test(?:[:-][a-z0-9-]+)*$/]],
};

/** How many of `words` are the runner's own subcommand, after configured command `configured`; 0 when none. */
function subcommandWords(configured: string, words: string[]): number {
  const table = RUNNER_SUBCOMMANDS[configured.split(" ").at(-1)!.toLowerCase()];
  for (const sub of table ?? []) {
    if (sub.length <= words.length && sub.every((w, i) => (typeof w === "string" ? w === words[i] : w.test(words[i]!)))) return sub.length;
  }
  return 0;
}

/**
 * Folders and names a project path is made of: a path of nothing but plain words is prose shaped as
 * a path (`also/rewrite/the/session/store`), unless one of its words is one of these.
 */
const PATH_WORDS = new Set("test tests spec specs __tests__ e2e unit integration src lib fixtures docs".split(" "));
/** A file extension a path ends in: left out before its words are read. */
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|rs|go|cs|java|kt|rb|php|swift|c|cc|cpp|h|hpp|json|snap|mdx?|txt|ya?ml|toml|css|scss|html|sql)$/;

/** A path's words, its file extension and any `:test` suffix left out, and whether it had an extension. */
function pathWords(token: string): { words: string[]; named: boolean } {
  const bare = token.replace(/:.*$/, "");
  return { words: bare.replace(FILE_EXTENSION, "").split(/[/.]/).filter(Boolean), named: FILE_EXTENSION.test(bare) };
}

/** A plain word (two letters or more, no digits or `_`) that is not a project folder word (PATH_WORDS). */
const plainWord = (w: string) => /^[a-z]{2,}$/i.test(w) && !PATH_WORDS.has(w.toLowerCase());

/**
 * The one rule for prose shaped as a path (#286 D3, #317 class 5), for a test command's path
 * argument (plainArgument) and a path line under ## Files (isBarePath) alike: whether `token` is
 * only plain words, and more than one word or no file extension (`export.js` and `README.md` are
 * file names; `also/rewrite/the/store` and `rewrite.` are prose). Simple and over-refusing: a false
 * departure only asks the owner again.
 */
function proseAsPath(token: string): boolean {
  const { words, named } = pathWords(token);
  if (named && words.length === 1) return false;
  return words.length > 0 && words.every(plainWord);
}

/**
 * One argument after a configured command: a flag (`-x`, `--grep=keys`) or a path (`test/a.ts`,
 * `a.spec.js`), and nothing a shell reads specially. Prose shaped as either departs: a flag of more
 * than three dash-joined words (`--and-also-rewrite-the-session-store`), a path of nothing but
 * plain words (proseAsPath), or a lone file name of one plain word. Simple and over-refusing: a
 * false departure only asks the owner again.
 */
function plainArgument(token: string): boolean {
  if (!/^[A-Za-z0-9_./=:@,+%*-]+$/.test(token)) return false;
  if (!token.startsWith("-") && !/[/.]/.test(token)) return false;
  const name = token.replace(/^-+/, "").split("=")[0]!;
  if (token.startsWith("-") && name.split("-").filter(Boolean).length > 3) return false;
  if (!token.startsWith("-") && proseAsPath(token)) return false;
  // A test argument names tests: a lone file name of one plain word (`evil.mjs`) is no test file,
  // and could be a config or script the runner loads. Under ## Files it is just a file name.
  if (!token.startsWith("-") && !token.includes("/") && pathWords(token).words.every(plainWord)) return false;
  return !token
    .replace(/^-+/, "")
    .split("=")
    .some((part) => SHELL_WORDS.has((part.split("/").at(-1) ?? "").toLowerCase()) || (part.includes("/") && proseAsPath(part)));
}

/**
 * Whether a line under ## Test plan only adds one of the project's configured test commands, so
 * adding it is no departure from an approved plan (#286 D3). Plan prose can hide behind a test
 * command (`npm test and also rewrite the session store`), so the grammar is refused wholesale
 * rather than modelled (#317 class 1): the line, list marker and one pair of surrounding backticks
 * aside, must be
 *
 * - exactly a configured command: a `release.checks` entry, or a pattern of the test job kind (the
 *   defaults count, such as `npm test`, `npm run test` or `pytest`, and any the project
 *   configured); or such a command followed by the runner's own subcommand words
 *   (RUNNER_SUBCOMMANDS: `vitest run`, `cargo nextest run`), then arguments that are each a flag or
 *   a path (plainArgument), none of them a shell word such as `rm`, `curl` or `and`, nor prose
 *   shaped as a flag or a path;
 * - optionally wrapped as `orchid run test|check [--task <id>] -- <such a command>`;
 * - plain ASCII, with no shell operator (`&&`, `||`, `;`, `|`, `&`, `>`, `<`, `$(`, a backtick),
 *   no `$` anywhere, and no `VAR=` prefix.
 *
 * Anything else, a command the project did not configure included, is plan text.
 */
export function isConfiguredTestLine(line: string, checks: ProjectChecks): boolean {
  const l = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
  const ticked = /^`([^`]+)`$/.exec(l);
  const whole = (ticked ? ticked[1]! : l).replace(/\s+/g, " ").trim();
  // Any non-ASCII character (a fullwidth ＆ or ｜ reads as an operator to a person) or `$` departs.
  if (!whole || /[^\x20-\x7e]|\$/.test(whole) || SHELL_OPERATOR.test(whole)) return false;
  const wrapped = /^orchid run (?:test|check)(?: --task [A-Za-z0-9_.-]+)? -- (.+)$/.exec(whole);
  const command = (wrapped ? wrapped[1]! : whole).trim();
  const norm = (c: string) => c.replace(/\s+/g, " ").trim();
  const configured = [...checks.release.checks, ...(checks.jobKinds.test?.patterns ?? [])].map(norm).filter(Boolean);
  return configured.some((c) => {
    if (command === c) return true;
    if (!command.startsWith(`${c} `)) return false;
    const args = command.slice(c.length + 1).split(" ");
    return args.slice(subcommandWords(c, args)).every(plainArgument);
  });
}

/** What the owner approved in a high-risk plan: a digest of its content, and the configured test commands it listed. */
export interface PlanDigest {
  digest: string;
  /** The Test plan's configured test command lines, whitespace collapsed: removing or editing one departs from the plan. */
  tests: string[];
}

/**
 * What the owner approves in a high-risk plan (#286 D3), read so that only a material change
 * departs from it:
 *
 * - the template's own comments (plans.ts templateComments: the draft line and the high-risk
 *   definition, exactly as Orchid writes them) are left out, so removing them asks nothing; any
 *   other comment is plan text, so nothing can hide in one;
 * - each section counts as its heading and its text with whitespace collapsed across the section,
 *   so re-wrapping a paragraph is the same plan; sections are compared as a set, so moving one is
 *   too, while renaming, adding or removing one is not;
 * - under ## Files, a line that only names a path is left out, so touching a different set of
 *   files is not a departure on its own; any other line there counts;
 * - under ## Test plan, a line that only adds one of the project's configured test commands
 *   (isConfiguredTestLine) may be added without a departure, but removing or editing an approved
 *   one departs (`tests`); anything else there counts like anywhere else.
 */
export function planDigest(text: string, checks: ProjectChecks): PlanDigest {
  const sections: { heading: string; lines: string[] }[] = [{ heading: "", lines: [] }];
  const tests: string[] = [];
  const own = templateComments().reduce((t, c) => t.split(c).join(""), toLf(text));
  for (const raw of own.split(LINE_BREAK)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const h = /^#{1,6} (.+)$/.exec(line);
    if (h) {
      sections.push({ heading: h[1]!.toLowerCase(), lines: [] });
      continue;
    }
    const at = sections.at(-1)!;
    if (at.heading === "files" && isBarePath(line.replace(/^[-*+] /, "").replace(/`/g, ""))) continue;
    if (at.heading === "test plan" && isConfiguredTestLine(line, checks)) {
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
export function planFingerprint(text: string, checks: ProjectChecks): string {
  return planDigest(text, checks).digest;
}

/** Whether `text` departs from the plan the owner approved: its content changed, or an approved test command went. */
export function departsFrom(approved: PlanDigest, text: string, checks: ProjectChecks): boolean {
  const now = planDigest(text, checks);
  return now.digest !== approved.digest || approved.tests.some((t) => !now.tests.includes(t));
}

const askedKey = (taskId: string) => `plan.asked:${taskId}`;

/** Keep what the plan said when the owner was asked to approve it, so a later departure is seen. */
export function recordPlanAsked(ledger: Ledger, checks: ProjectChecks, taskId: string, question: number, planText: string): void {
  ledger.setSetting(askedKey(taskId), JSON.stringify({ question, ...planDigest(planText, checks) }));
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
export function approvedAsWritten(ledger: Ledger, checks: ProjectChecks, taskId: string, planText: string): boolean {
  const q = planApproval(ledger, taskId);
  const asked = askedRecord(ledger, taskId);
  return !!q && asked?.question === q.id && !departsFrom(asked, planText, checks);
}

/**
 * Whether the owner's approval of a task's high-risk plan still covers its work (#286 D3):
 * undefined when it does, else why not. It stops covering when the plan's scope, risk or spec
 * changed since they were asked, or a gate on the task was forced past after their yes.
 */
export function planDeparture(ledger: Ledger, checks: ProjectChecks, task: Task): string | undefined {
  const q = planApproval(ledger, task.id);
  if (!q) return `${task.id}'s plan has no approval from you`;
  const asked = askedRecord(ledger, task.id);
  const text = task.plan_path && existsSync(task.plan_path) ? readText(task.plan_path) : undefined;
  if (!asked || asked.question !== q.id || text === undefined) return `${task.id}'s plan as approved (#${q.id}) is not on record`;
  if (departsFrom(asked, text, checks)) return `${task.id}'s plan changed since you approved it (#${q.id})`;
  const forced = ledger.listEvents({ kind: "gate.forced", limit: 100_000 }).find((e) => e.payload.task === task.id && e.ts >= (q.answered_at ?? ""));
  if (forced) return `${task.id} was forced past the ${String(forced.payload.gate ?? "")} gate after you approved its plan`;
  return undefined;
}

/** The plan's sections, by lower-case heading. */
export function planSections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | undefined;
  for (const line of text.split(LINE_BREAK)) {
    const h = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = h[1]!.toLowerCase();
      out.set(current, "");
    } else if (current) out.set(current, out.get(current)! + line + "\n");
  }
  return out;
}

function criterionIds(lines: string[]): string[] {
  return lines.flatMap((line) => /^\**(AC\d+)\b/.exec(line)?.[1] ?? []);
}

/** Criterion ids in the Acceptance criteria section: `- AC1: ...`. */
export function acceptanceIds(text: string): string[] {
  return [...new Set(criterionIds(doneWhenLines(text, "acceptance criteria")))];
}

/** A spec is needed for features and foundations, for high-risk work, and for plans that touch many files. */
export function needsSpec(ledger: Ledger, config: Pick<OrchidConfig, "intake">, task: Task, planText: string, risk?: string): boolean {
  const kind = taskKind(ledger, task.id);
  if (kind === "feature" || kind === "foundation") return true;
  if (kind === "spike") return false;
  if ((risk ?? task.risk) === "high") return true;
  // The larger of the paths found and the Files lines, so Files written as prose still count.
  const lines = (filesSection(planText) ?? "").split(LINE_BREAK).filter((l) => l.trim()).length;
  return Math.max(filesInPlan(planText).length, lines) >= config.intake.specFiles;
}

export interface SpecCheck {
  missing: string[];
  criteria: string[];
}

export function checkSpec(text: string, kind: TaskKind, boundary = false): SpecCheck {
  const sections = planSections(text);
  const missing: string[] = [];
  for (const s of [...SPEC_SECTIONS, ...(kind === "foundation" ? FOUNDATION_SECTIONS : []), ...(boundary ? [CLASS_SECTION] : [])]) {
    if (!(sections.get(s.toLowerCase()) ?? "").trim()) missing.push(s);
  }
  const criteria = acceptanceIds(text);
  if (!missing.includes("Acceptance criteria") && !criteria.length) missing.push("Acceptance criteria with ids (- AC1: ...)");
  return { missing, criteria };
}

type GateResult = { ok: false; reason: string; gate: GateName } | undefined;

/**
 * The spec gate, run when a task with a plan moves to ready. High-risk work, and a plan whose
 * Files fall in a before-merge area of `areas` (the doc map's), answer Class and foundation too;
 * the latter needs only that section when it needs no spec otherwise (#339 P1).
 */
export function specGate(ledger: Ledger, config: OrchidConfig, task: Task, planFile: string, planText: string, risk?: string, areas: DocArea[] = []): GateResult {
  const high = (risk ?? task.risk) === "high";
  const files = filesInPlan(planText);
  // Both ways, as blockedBy does: a broad Files path (`src/**`) reaches the area's code too.
  const boundary = areas.filter((a) => a.review === "before-merge" && files.some((f) => ownsPath(a.code ?? [], f) || (a.code ?? []).some((c) => ownsPath([f], c)))).map((a) => a.name);
  const full = needsSpec(ledger, config, task, planText, risk);
  if (!full && !boundary.length) return undefined;
  const kind = taskKind(ledger, task.id);
  // A high-risk plan's approval approves its spec too, when the owner saw it: the same file, unchanged since they were asked (#286 D3).
  // A plan approved as written before the class section existed is not asked for it.
  const owned = high && approvedAsWritten(ledger, config, task.id, planText);
  const spec = checkSpec(planText, kind, !owned && (high || boundary.length > 0));
  const template = `Add the sections to ${planFile} (template: \`orchid spec template\`).`;
  const area = `its Files fall in a before-merge area: ${boundary.join(", ")}`;
  if (!full) {
    return spec.missing.includes(CLASS_SECTION) ? { ok: false, gate: "spec", reason: `${task.id}'s plan Files fall in a before-merge area (${boundary.join(", ")}), so its plan needs: ${CLASS_SECTION}. ${template}` } : undefined;
  }
  const why = kind === "feature" || kind === "foundation" ? `is a ${kind}` : high ? "is high risk" : `touches ${config.intake.specFiles} or more files`;
  const missing = spec.missing.map((m) => (m === CLASS_SECTION && !high ? `${m} (${area})` : m));
  if (missing.length) return { ok: false, gate: "spec", reason: `${task.id} ${why}, so its plan needs a spec: ${missing.join(", ")}. ${template}` };
  if (owned) return undefined;
  if (effectiveMode(ledger, config, "spec", { ...task, risk: (risk ?? task.risk) as Task["risk"] }) === "strict") {
    const q = latestOwnerDecision(ledger, specTag(task.id));
    if (!q || !isYes(q)) {
      return { ok: false, gate: "spec", reason: `${task.id} is strict, so the owner approves its spec first${q?.status === "open" ? ` (question #${q.id} is waiting)` : ""}.` };
    }
  }
  return undefined;
}

/**
 * Test files the branch added or changed since it left main: undefined when there is no main to
 * compare with, not ok when git can't say (#307), never an empty list in its place.
 */
export function changedTests(cwd: string, base: string): Checked<string[]> | undefined {
  const from = mergeBase(cwd, baseRefs(base));
  if (!from.ok) return from;
  if (!from.out) return undefined;
  const listed = changes(cwd, from.out, WORKTREE, "AM");
  if (!listed.ok) return listed;
  return { ok: true, out: listed.out.filter((f) => TEST_FILE.test(f) && existsSync(path.join(cwd, f))) };
}

/** The acceptance gate, run at done: each criterion id appears in a test this branch adds or changes. */
export function acceptanceGate(ledger: Ledger, task: Task, planFile: string | null | undefined, cwd: string, base: string, extraTests: string[] = []): GateResult {
  const current = planFile && existsSync(planFile) ? acceptanceIds(readText(planFile)) : [];
  const ids = [...new Set([...criterionIds(fixedDoneWhen(ledger, task)), ...current])];
  if (!ids.length) return undefined;
  const changed = changedTests(cwd, base);
  if (!changed) return undefined;
  if (!changed.ok) return { ok: false, gate: "acceptance", reason: `${task.id}'s acceptance criteria can't be checked: ${changed.why}. ${changed.fix}` };
  const tests = changed.out;
  const files = [...new Set([...tests, ...extraTests.filter((f) => !ownsPath(tests, f))])];
  const text = files.map((f) => readText(path.join(cwd, f))).join("\n");
  const missing = ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(text));
  if (!missing.length) return undefined;
  return {
    ok: false,
    gate: "acceptance",
    reason: `${task.id}'s acceptance criteria ${missing.join(", ")} have no test: put each id in the name or a comment of a test this branch adds or changes${tests.length ? ` (changed tests: ${tests.slice(0, 4).join(", ")})` : " (it changes no test file)"}.`,
  };
}
