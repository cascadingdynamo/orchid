import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger, Question } from "../ledger/ledger.js";
import { draftPlan } from "../ledger/plans.js";
import { getGoal, goalKey, NEXT_RELEASE, setGoal } from "./goals.js";
import { getIntent } from "./intent.js";
import { getPurpose, shortPurpose } from "./purpose.js";
import { recordServes, setFoundBy } from "./record.js";

/**
 * The plan, approved piece by piece (#97). The orchestrator drafts the first plan from the
 * owner's intent (intent.ts) as pieces: release goals, then the tasks under each, each task naming
 * its goal. Each piece is one question with Accept, Change and Drop, recommending Accept with a
 * reason. No answer covers more than one piece, and there is no accept-all: nothing becomes a
 * goal, a milestone or a task until the owner accepted that piece.
 *
 * - A goal piece the owner accepts becomes a release goal (setGoal, as the owner's).
 * - A task piece is asked only once its goal is accepted, never under a dropped goal; accepted, it
 *   becomes a planned task that serves the goal, in the goal's milestone.
 * - Change asks for the owner's wording (a text question with the draft as the recommendation);
 *   their answer is accepted as it stands. An answer that is not one of the three is read the
 *   same way: the owner's own wording.
 * - Drop drops the piece (and a goal's task drafts). Unanswered pieces stay drafts.
 *
 * At most PIECE_BATCH piece questions are open at once: goals first, then tasks goal by goal.
 * The answers apply in the daemon's approvals pass, beside the archive's (`applyPieces`).
 * Pieces live in the kv table (`piece:<id>`), so this needs no migration.
 */

export type PieceKind = "goal" | "task";
export type PieceStatus = "draft" | "asked" | "accepted" | "dropped";

export interface Piece {
  id: string;
  kind: PieceKind;
  /** The goal's name, or the task's title. */
  name: string;
  /** What it is for, in a line. */
  text: string | null;
  /** A goal: how it serves the purpose. */
  serves_purpose?: string | null;
  /** A task: the goal it serves. */
  goal?: string;
  /** A task: the id it gets once accepted. */
  task?: string;
  /** Why the drafter recommends accepting it. */
  why?: string | null;
  status: PieceStatus;
  /** The Accept / Change / Drop question. */
  question?: number;
  /** The question asking for the owner's wording, after Change. */
  change?: number;
  by: string;
  at: string;
  /** Order of proposal. */
  n: number;
}

/** Open piece questions at once: few enough to answer in one sitting. */
export const PIECE_BATCH = 5;
export const ACCEPT = "Accept";
export const CHANGE = "Change";
export const DROP = "Drop";

const KEY = (id: string) => `piece:${id}`;
const SEQ = "piece.seq";
export const pieceTag = (id: string) => `piece:${id}`;
export const goalPieceId = (name: string) => `goal/${goalKey(name)}`;
export const taskPieceId = (task: string) => `task/${task}`;

export function listPieces(ledger: Ledger): Piece[] {
  const rows = ledger.db.prepare("SELECT value FROM kv WHERE key LIKE 'piece:%'").all() as { value: string }[];
  return rows.map((r) => JSON.parse(r.value) as Piece).sort((a, b) => a.n - b.n);
}

export function getPiece(ledger: Ledger, id: string): Piece | undefined {
  const raw = ledger.getSetting(KEY(id));
  return raw ? (JSON.parse(raw) as Piece) : undefined;
}

function save(ledger: Ledger, p: Piece): Piece {
  ledger.setSetting(KEY(p.id), JSON.stringify(p));
  return p;
}

function nextN(ledger: Ledger): number {
  const n = Number(ledger.getSetting(SEQ) ?? "0") + 1;
  ledger.setSetting(SEQ, String(n));
  return n;
}

const clean = (s: string | undefined) => s?.replace(/\s+/g, " ").trim() || null;

function refuseTaken(p: Piece | undefined, what: string): void {
  if (!p) return;
  if (p.status === "accepted") throw new Error(`${what} is already accepted.`);
  if (p.status === "asked") throw new Error(`${what} is already asked (question #${p.change ?? p.question}); the owner decides it.`);
  if (p.status === "dropped") throw new Error(`The owner dropped ${what}${p.question ? ` (question #${p.question})` : ""}; propose something else.`);
}

/** Propose a goal piece. Anyone may; it is a draft until the owner accepts it. */
export function proposeGoal(ledger: Ledger, input: { name: string; text?: string; servesPurpose?: string; why?: string }, by: string): Piece {
  const name = input.name.trim().replace(/\s*✅\s*$/u, "");
  if (!goalKey(name)) throw new Error("A goal needs a name: the milestone or release the work is for.");
  if (goalKey(name) === goalKey(NEXT_RELEASE)) throw new Error(`"${NEXT_RELEASE}" is where unpromoted work waits; it cannot be a goal.`);
  if (getGoal(ledger, name)) throw new Error(`"${name}" is already a release goal.`);
  const purpose = getPurpose(ledger);
  if (purpose && !input.servesPurpose?.trim()) throw new Error(`Say how ${name} serves the purpose ("${shortPurpose(purpose)}"): --serves-purpose "<one line>".`);
  const id = goalPieceId(name);
  const before = getPiece(ledger, id);
  refuseTaken(before, `the goal "${name}"`);
  const p = save(ledger, {
    id,
    kind: "goal",
    name,
    text: clean(input.text),
    serves_purpose: clean(input.servesPurpose),
    why: clean(input.why),
    status: "draft",
    by,
    at: new Date().toISOString(),
    n: before?.n ?? nextN(ledger),
  });
  ledger.logEvent("piece.proposed", { id, kind: "goal", name, text: p.text }, by);
  return p;
}

/** Propose a task piece under a goal that is proposed or set. */
export function proposeTask(ledger: Ledger, input: { task: string; title: string; goal: string; text?: string; why?: string }, by: string): Piece {
  const task = input.task.trim();
  const title = input.title.trim();
  if (!task || !title) throw new Error("A task needs an id and a title.");
  if (ledger.getTask(task)) throw new Error(`There is already a task ${task}.`);
  const goal = getGoal(ledger, input.goal);
  const goalPiece = getPiece(ledger, goalPieceId(input.goal));
  if (!goal) {
    if (!goalPiece) throw new Error(`No goal "${input.goal}" is proposed or set. Propose it first: orchid plan propose-goal "${input.goal}".`);
    if (goalPiece.status === "dropped") throw new Error(`The owner dropped the goal "${goalPiece.name}"; no task goes under it.`);
  }
  const id = taskPieceId(task);
  const before = getPiece(ledger, id);
  refuseTaken(before, `the task ${task}`);
  const p = save(ledger, {
    id,
    kind: "task",
    name: title,
    text: clean(input.text),
    goal: goal?.name ?? goalPiece!.name,
    task,
    why: clean(input.why),
    status: "draft",
    by,
    at: new Date().toISOString(),
    n: before?.n ?? nextN(ledger),
  });
  ledger.logEvent("piece.proposed", { id, kind: "task", task, title, goal: p.goal }, by);
  return p;
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** The Accept / Change / Drop question's text for a piece. */
export function pieceQuestionText(p: Piece): string {
  if (p.kind === "goal") {
    return [
      `Accept the goal "${p.name}"${p.text ? `: ${p.text}` : ""}?${p.serves_purpose ? ` It serves the purpose by: ${p.serves_purpose}.` : ""}`,
      "Accept makes it a release goal; its tasks come next, each asked on its own. Change lets you reword it. Drop discards it.",
    ].join("\n");
  }
  return [
    `Accept the task ${p.task} "${p.name}" for the goal "${p.goal}"${p.text ? `: ${p.text}` : ""}?`,
    "Accept adds it as planned work for that goal. Change lets you reword it. Drop discards it.",
  ].join("\n");
}

function defaultWhy(ledger: Ledger, p: Piece): string {
  if (p.kind === "task") return `It is a step toward the goal "${p.goal}".`;
  const release = getIntent(ledger, "release");
  return release ? `Drafted from your answer about the next release: "${cut(release.text, 100)}".` : "Drafted as a step toward the project's purpose.";
}

/** A piece is ready to ask: a goal with what it needs, a task whose goal the owner accepted. */
function askable(ledger: Ledger, p: Piece): boolean {
  if (p.status !== "draft") return false;
  if (p.kind === "goal") return !(getPurpose(ledger) && !p.serves_purpose) && !getGoal(ledger, p.name);
  return !!p.goal && !!getGoal(ledger, p.goal) && !ledger.getTask(p.task!);
}

/**
 * Ask the owner about drafted pieces, up to PIECE_BATCH open at once: goals first (in the order
 * proposed), then tasks goal by goal. Returns the pieces asked now.
 */
export function askPieces(ledger: Ledger, max = PIECE_BATCH): Piece[] {
  const pieces = listPieces(ledger);
  let free = max - pieces.filter((p) => p.status === "asked").length;
  if (free <= 0) return [];
  const goals = pieces.filter((p) => p.kind === "goal");
  const goalOrder = (name?: string) => {
    const i = goals.findIndex((g) => goalKey(g.name) === goalKey(name ?? ""));
    return i < 0 ? goals.length : i;
  };
  const tasks = pieces.filter((p) => p.kind === "task").sort((a, b) => goalOrder(a.goal) - goalOrder(b.goal) || a.n - b.n);
  const asked: Piece[] = [];
  for (const p of [...goals, ...tasks]) {
    if (free <= 0) break;
    if (!askable(ledger, p)) continue;
    const q = ledger.askQuestion({
      agent_id: pieceTag(p.id),
      subject: pieceTag(p.id),
      kind: "choose",
      text: pieceQuestionText(p),
      options: [ACCEPT, CHANGE, DROP],
      recommend: ACCEPT,
      why: cut(p.why ?? defaultWhy(ledger, p), 200),
      unblocks: p.kind === "goal" ? `the goal "${p.name}" and its tasks` : `task ${p.task} for "${p.goal}"`,
    });
    const next = save(ledger, { ...p, status: "asked", question: q.id, change: undefined });
    ledger.logEvent("piece.asked", { id: p.id, question: q.id }, "plan");
    asked.push(next);
    free--;
  }
  return asked;
}

/** The draft as the owner would write it: "name: what it is for" for a goal, the title for a task. */
export function draftWording(p: Piece): string {
  return p.kind === "goal" ? `${p.name}${p.text ? `: ${p.text}` : ""}` : p.name;
}

function askChange(ledger: Ledger, p: Piece): Piece {
  const q = ledger.askQuestion({
    agent_id: `${pieceTag(p.id)}:change`,
    subject: `${pieceTag(p.id)}:change`,
    kind: "text",
    text:
      p.kind === "goal"
        ? `How should the goal "${p.name}" read? Write it as "name: what it is for". Your wording is accepted as it stands.`
        : `How should the task ${p.task} "${p.name}" read? Write its title. Your wording is accepted as it stands.`,
    recommend: cut(draftWording(p), 300),
    why: "The draft as it stands; edit it.",
    unblocks: p.kind === "goal" ? `the goal "${p.name}"` : `task ${p.task}`,
  });
  ledger.logEvent("piece.change_asked", { id: p.id, question: q.id }, "plan");
  return save(ledger, { ...p, change: q.id });
}

/** The owner's wording applied to a piece. */
function reworded(p: Piece, wording: string): Piece {
  const w = wording.trim();
  if (p.kind === "task") return { ...p, name: w };
  const m = /^([^:]{1,80}):\s*(.+)$/s.exec(w);
  return m ? { ...p, name: m[1]!.trim(), text: m[2]!.replace(/\s+/g, " ").trim() } : { ...p, name: w, text: null };
}

export type PieceOutcome = { piece: Piece; outcome: "accepted" | "dropped" | "change-asked" | "skipped"; question: number; reason?: string };

export interface PiecePaths {
  /** The project's .orchid folder, for the accepted task's plan. */
  orchidDir: string;
  root: string;
  roadmap: string;
}

function accept(ledger: Ledger, p: Piece, q: Question, paths: PiecePaths, by: string): PieceOutcome {
  if (p.kind === "goal") {
    // A purpose set after the goal was asked: say so rather than invent how it serves it.
    const serves = p.serves_purpose ?? (getPurpose(ledger) ? "accepted before the purpose was set" : undefined);
    const r = setGoal(ledger, p.name, { text: p.text ?? undefined, servesPurpose: serves }, { owner: true, actor: by });
    if (!r.set) throw new Error("unreachable: the owner's goal applies at once");
    const was = getPiece(ledger, p.id);
    // A renamed goal carries its task drafts with it.
    if (was && goalKey(was.name) !== goalKey(p.name)) {
      for (const t of listPieces(ledger)) if (t.kind === "task" && goalKey(t.goal ?? "") === goalKey(was.name)) save(ledger, { ...t, goal: r.goal.name });
    }
    const next = save(ledger, { ...p, name: r.goal.name, status: "accepted" });
    ledger.logEvent("piece.accepted", { id: p.id, kind: "goal", name: r.goal.name, question: q.id, answered_at: q.answered_at }, by);
    return { piece: next, outcome: "accepted", question: q.id };
  }
  const goal = getGoal(ledger, p.goal ?? "");
  if (!goal || ledger.getTask(p.task!)) {
    const reason = !goal ? `the goal "${p.goal}" is no longer set` : `a task ${p.task} already exists`;
    const next = save(ledger, { ...p, status: "dropped" });
    ledger.logEvent("piece.skipped", { id: p.id, reason, question: q.id }, by);
    return { piece: next, outcome: "skipped", question: q.id, reason };
  }
  const task = ledger.addTask({ id: p.task!, title: p.name, status: "planned", milestone: goal.name });
  setFoundBy(ledger, task.id, "owner");
  recordServes(ledger, task.id, { kind: "goal", ref: goal.name }, by);
  const plan = draftPlan(paths.orchidDir, paths.root, paths.roadmap, task);
  if (plan.created) ledger.logEvent("plan.drafted", { task: task.id, path: plan.path }, by);
  const next = save(ledger, { ...p, status: "accepted" });
  ledger.logEvent("piece.accepted", { id: p.id, kind: "task", task: task.id, goal: goal.name, question: q.id, answered_at: q.answered_at }, by);
  return { piece: next, outcome: "accepted", question: q.id };
}

function drop(ledger: Ledger, p: Piece, q: Question, by: string): PieceOutcome {
  const next = save(ledger, { ...p, status: "dropped" });
  ledger.logEvent("piece.dropped", { id: p.id, kind: p.kind, name: p.name, question: q.id }, by);
  if (p.kind === "goal") {
    // Its tasks were never asked (a task waits for its goal); they go with it.
    for (const t of listPieces(ledger)) {
      if (t.kind !== "task" || t.status !== "draft" || goalKey(t.goal ?? "") !== goalKey(p.name)) continue;
      save(ledger, { ...t, status: "dropped" });
      ledger.logEvent("piece.dropped", { id: t.id, kind: "task", name: t.name, with_goal: p.name }, by);
    }
  }
  return { piece: next, outcome: "dropped", question: q.id };
}

/**
 * Apply the owner's answers to piece questions, one piece per answer. `by` carries them out (the
 * approvals actor); the owner's part is the question, recorded with each event. A question that
 * was cancelled puts its piece back to draft, to be asked again.
 */
export function applyPieces(ledger: Ledger, paths: PiecePaths, by: string): PieceOutcome[] {
  const out: PieceOutcome[] = [];
  for (const p of listPieces(ledger)) {
    if (p.status !== "asked") continue;
    const q = consumeAnswer(ledger, p.change ?? p.question);
    if (!q || q.status === "cancelled") {
      save(ledger, { ...p, status: "draft", question: undefined, change: undefined });
      continue;
    }
    if (q.status !== "answered" || !q.answer?.trim()) continue;
    const answer = q.answer.trim();
    try {
      if (p.change !== undefined) out.push(accept(ledger, reworded(p, answer), q, paths, by));
      else if (answer.toLowerCase() === ACCEPT.toLowerCase()) out.push(accept(ledger, p, q, paths, by));
      else if (answer.toLowerCase() === DROP.toLowerCase()) out.push(drop(ledger, p, q, by));
      else if (answer.toLowerCase() === CHANGE.toLowerCase()) out.push({ piece: askChange(ledger, p), outcome: "change-asked", question: q.id });
      // Their own words instead of a button: the change, accepted as it stands.
      else out.push(accept(ledger, reworded(p, answer), q, paths, by));
    } catch (err) {
      // Back to draft, so it is asked again instead of failing on every pass.
      save(ledger, { ...p, status: "draft", question: undefined, change: undefined });
      ledger.logEvent("piece.failed", { id: p.id, question: q.id, error: (err as Error).message }, by);
    }
  }
  return out;
}

/** The plan in lines: each goal piece with its tasks under it, and its state. */
export function planView(ledger: Ledger): string {
  const pieces = listPieces(ledger);
  if (!pieces.length) return "No plan pieces yet. The orchestrator drafts them from your answers: goals first, then the tasks under each.";
  const state = (p: Piece) => (p.status === "asked" ? `asked, question #${p.change ?? p.question}` : p.status);
  const lines: string[] = [];
  const goals = pieces.filter((p) => p.kind === "goal");
  const goalNames = new Set(goals.map((g) => goalKey(g.name)));
  for (const g of goals) {
    lines.push(`Goal "${g.name}"${g.text ? `: ${g.text}` : ""} [${state(g)}]`);
    for (const t of pieces.filter((x) => x.kind === "task" && goalKey(x.goal ?? "") === goalKey(g.name))) lines.push(`  ${t.task} "${t.name}" [${state(t)}]`);
  }
  for (const t of pieces.filter((x) => x.kind === "task" && !goalNames.has(goalKey(x.goal ?? "")))) lines.push(`${t.task} "${t.name}" for the goal "${t.goal}" [${state(t)}]`);
  return lines.join("\n");
}
