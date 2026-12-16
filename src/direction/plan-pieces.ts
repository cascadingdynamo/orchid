import { commandPreview } from "../ledger/redact.js";
import type { Actor } from "../authority/actor.js";
import { requireOwnerDecision } from "../authority/owner-only.js";
import { reservedIdReason } from "../ledger/task-ids.js";
import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger, Question } from "../ledger/ledger.js";
import { asksToRunCommand } from "../ledger/questions.js";
import { draftPlan } from "../ledger/plans.js";
import { getGoal, goalKey, NEXT_RELEASE, setGoal } from "./goals.js";
import { getIntent } from "./intent.js";
import { getPurpose, shortPurpose } from "./purpose.js";
import { checkLane, laneFor } from "../streams/lane.js";
import { recordServes, setFoundBy } from "./record.js";
import { sentence } from "../text/sentence.js";

/**
 * The plan, approved piece by piece (#97). The orchestrator drafts the first plan from the
 * owner's intent (intent.ts) as pieces: release goals, then the tasks under each, each task naming
 * its goal. Each piece is one question with Accept, Change and Drop, recommending Accept with a
 * reason. Nothing becomes a goal, a milestone or a task until the owner accepted it.
 *
 * - A goal piece the owner accepts becomes a release goal (setGoal, as the owner's).
 * - A goal's question lists the task drafts under it (up to LISTED_MAX, saying how many more are
 *   asked on their own), and Accept on it accepts exactly those listed tasks with it (#286 D1).
 *   The list is frozen on the piece when the question is asked and the card is never updated in
 *   place, so an Accept can only cover what the owner saw. A listed task is accepted only if it
 *   still reads as listed (same title, same goal, still a draft); one drafted, retitled or moved
 *   while the card is open is asked on its own later. Each can still be changed or dropped on its
 *   own afterwards. After Change, the goal is accepted in the owner's words and its tasks are
 *   asked on their own, since the owner answered about the goal's wording, not the list.
 * - A task drafted later, or not listed, is asked only once its goal is accepted, never under a
 *   dropped goal; accepted, it becomes a planned task that serves the goal, in its milestone.
 * - Change asks for the owner's wording (a text question with the draft as the recommendation);
 *   their answer is accepted as it stands. Yes, y and ok read as Accept; any other answer that
 *   is not a button is asked again, quoting it.
 * - Drop drops the piece (and a goal's task drafts). Unanswered pieces stay drafts.
 * - Wording its questions would refuse (one that asks the owner to run a command) is refused
 *   when the piece is proposed; a piece whose question still can't be asked is marked failed,
 *   and the rest are asked. Only the orchestrator and the owner propose, at most
 *   MAX_OPEN_PIECES unsettled at once.
 *
 * At most PIECE_BATCH piece questions are open at once: goals first, then tasks goal by goal.
 * The answers apply in the daemon's approvals pass, beside the archive's (`applyPieces`).
 * Pieces live in the kv table (`piece:<id>`), so this needs no migration.
 */

export type PieceKind = "goal" | "task";
/** failed: its question could not be asked (`reason` says why); proposing it again replaces it. */
export type PieceStatus = "draft" | "asked" | "accepted" | "dropped" | "failed";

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
  /** A task: the lane the drafter chose. Unset, it is decided on accept (`pieceLane`). */
  lane?: string;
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
  /** Failed: why its question could not be asked. */
  reason?: string;
  /** A goal: the task drafts its question lists, accepted with it (#286 D1). */
  listed?: { task: string; title: string }[];
  /** A goal: further task drafts under it when it was asked, beyond the listed ones. */
  more?: number;
  /** The owner's last answer that was not a button, quoted when it is asked again. */
  unclear?: string;
}

/** A task piece's title at most, in characters: the goal's question lists titles in full. */
export const TITLE_MAX = 100;
/** Task drafts a goal's question lists at most; more are asked on their own once it is accepted. */
export const LISTED_MAX = 10;
/** Open piece questions at once: few enough to answer in one sitting. */
export const PIECE_BATCH = 5;
/** Pieces drafted or asked and not yet settled: a plan the owner can still read through. */
export const MAX_OPEN_PIECES = 30;
export const ACCEPT = "Accept";
export const CHANGE = "Change";
export const DROP = "Drop";
const ACCEPTS = /^(accept|accepted|yes|y|ok)$/i;
const DROPS = /^(drop|dropped)$/i;
const CHANGES = /^(change|changed)$/i;

const KEY = (id: string) => `piece:${id}`;
const SEQ = "piece.seq";
export const pieceTag = (id: string) => `piece:${id}`;
export const goalPieceId = (name: string) => `goal/${goalKey(name)}`;
export const taskPieceId = (task: string) => `task/${task}`;

export function listPieces(ledger: Ledger): Piece[] {
  const rows = ledger.settingsWithPrefix("piece:");
  return rows.map((r) => JSON.parse(r.value) as Piece).sort((a, b) => a.n - b.n);
}

export function getPiece(ledger: Ledger, id: string): Piece | undefined {
  const raw = ledger.getSetting(KEY(id));
  return raw ? (JSON.parse(raw) as Piece) : undefined;
}

/** Store a piece as it is. For callers that already checked it (and tests). */
export function savePiece(ledger: Ledger, p: Piece): Piece {
  return save(ledger, p);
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

/** Pieces the owner has not settled yet. */
const openPieces = (ledger: Ledger) => listPieces(ledger).filter((p) => p.status === "draft" || p.status === "asked");

function refuseCap(ledger: Ledger, before: Piece | undefined): void {
  if (before && (before.status === "draft" || before.status === "asked")) return;
  if (openPieces(ledger).length >= MAX_OPEN_PIECES) throw new Error(`${MAX_OPEN_PIECES} plan pieces already wait for the owner. Wait for their answers before drafting more.`);
}

/**
 * Refuse wording its questions would refuse: the same check every question gets (questions.ts),
 * here before the draft is saved, so the drafter hears it and no draft is left that can't be asked.
 */
function refuseCommandWording(p: Piece): void {
  for (const text of [pieceQuestionText(p), changeQuestionText(p)]) {
    const command = asksToRunCommand(text);
    if (command) throw new Error(`Refused: the piece's wording asks the owner to run a command (${commandPreview(command, 80)}). The owner runs none; reword it without the command.`);
  }
}

/**
 * A goal piece as it holds its name: one the owner accepted lets go of it once the owner dropped
 * that goal (`goal drop`), so the goal can be proposed again as a new piece (#211).
 */
/** Whether the goal `name`'s piece still waits on the owner: drafted or asked, not settled. */
function goalWaits(ledger: Ledger, name: string): boolean {
  const g = getPiece(ledger, goalPieceId(name));
  return g?.status === "draft" || g?.status === "asked";
}

/**
 * Whether a piece still holds its name, given whether its goal is set: every piece does, except a
 * goal piece the owner accepted whose goal they dropped since (`goal drop`). That one holds nothing:
 * a new proposal of the same goal takes its place (#211). The one rule for both proposing
 * (goalPieceHolding) and the daemon's watch, which takes only a settled piece that still holds as
 * the owner's to keep (src/authority/watch.ts).
 */
export function pieceHolds(p: Pick<Piece, "kind" | "status">, goalSet: boolean): boolean {
  return !(p.kind === "goal" && p.status === "accepted" && !goalSet);
}

function goalPieceHolding(ledger: Ledger, name: string): Piece | undefined {
  const p = getPiece(ledger, goalPieceId(name));
  return p && !pieceHolds(p, !!getGoal(ledger, p.name)) ? undefined : p;
}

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
  const before = goalPieceHolding(ledger, name);
  refuseTaken(before, `the goal "${name}"`);
  refuseCap(ledger, before);
  const draft: Piece = {
    id,
    kind: "goal",
    name,
    text: clean(input.text),
    serves_purpose: clean(input.servesPurpose),
    why: clean(input.why),
    status: "draft",
    by,
    at: new Date().toISOString(),
    n: before?.n ?? 0,
  };
  refuseCommandWording(draft);
  const p = save(ledger, { ...draft, n: before?.n ?? nextN(ledger) });
  ledger.logEvent("piece.proposed", { id, kind: "goal", name, text: p.text }, by);
  return p;
}

/**
 * Propose a task piece under a goal that is proposed or set. `lane` is the drafter's choice, checked
 * against the built-in lanes and `lanes` (orchid.config.json's). Once accepted, its task's lane is fixed.
 */
export function proposeTask(
  ledger: Ledger,
  input: { task: string; title: string; goal: string; text?: string; why?: string; lane?: string; lanes?: Record<string, unknown> },
  by: string,
): Piece {
  const task = input.task.trim();
  const title = clean(input.title) ?? "";
  if (!task || !title) throw new Error("A task needs an id and a title.");
  // The goal's question lists each title in full, so a title is kept short enough to read there.
  if (title.length > TITLE_MAX) throw new Error(`The title is ${title.length} characters; keep it to ${TITLE_MAX} or fewer, and put the detail in --text.`);
  const lane = input.lane?.trim() ? checkLane(input.lane, input.lanes) : undefined;
  if (ledger.getTask(task)) throw new Error(`There is already a task ${task}.`);
  const reserved = reservedIdReason(ledger, task);
  if (reserved) throw new Error(`Refused: ${reserved}.`);
  const goal = getGoal(ledger, input.goal);
  const goalPiece = getPiece(ledger, goalPieceId(input.goal));
  if (!goal) {
    if (!goalPiece) throw new Error(`No goal "${input.goal}" is proposed or set. Propose it first: orchid plan propose-goal "${input.goal}".`);
    // Dropped as a piece, or accepted and later dropped with `goal drop`: no task goes under it.
    if (goalPiece.status === "dropped") throw new Error(`The owner dropped the goal "${goalPiece.name}"; no task goes under it.`);
    if (goalPiece.status === "accepted") throw new Error(`The owner dropped the goal "${goalPiece.name}" after accepting it; no task goes under it until it is accepted again: propose it again only if the owner asks for it.`);
  }
  const id = taskPieceId(task);
  const before = getPiece(ledger, id);
  refuseTaken(before, `the task ${task}`);
  refuseCap(ledger, before);
  const draft: Piece = {
    id,
    kind: "task",
    name: title,
    text: clean(input.text),
    goal: goal?.name ?? goalPiece!.name,
    task,
    ...(lane ? { lane } : {}),
    why: clean(input.why),
    status: "draft",
    by,
    at: new Date().toISOString(),
    n: before?.n ?? 0,
  };
  refuseCommandWording(draft);
  const p = save(ledger, { ...draft, n: before?.n ?? nextN(ledger) });
  ledger.logEvent("piece.proposed", { id, kind: "task", task, title, goal: p.goal }, by);
  return p;
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** The Accept / Change / Drop question's text for a piece. */
export function pieceQuestionText(p: Piece): string {
  const again = p.unclear ? `Your answer "${cut(p.unclear, 80)}" is not Accept, Change or Drop. ` : "";
  return again + pieceAsk(p);
}

function pieceAsk(p: Piece): string {
  if (p.kind === "goal") {
    const head = `Accept the goal "${p.name}"${p.text ? `: ${sentence(p.text, "?")}` : "?"}${p.serves_purpose ? ` It serves the purpose by: ${sentence(p.serves_purpose)}` : ""}`;
    if (!p.listed?.length) return [head, "Accept makes it a release goal; its tasks come next, each asked on its own. Change lets you reword it. Drop discards it."].join("\n");
    const more = p.more ? [`${p.more} more drafted task${p.more === 1 ? "" : "s"} will be asked on ${p.more === 1 ? "its" : "their"} own once the goal is accepted.`] : [];
    return [
      head,
      `Accept makes it a release goal and adds these ${p.listed.length} task${p.listed.length === 1 ? "" : "s"} as planned work for it:`,
      ...p.listed.map((t) => `- ${t.task} "${t.title}"`),
      ...more,
      "Each can still be changed or dropped on its own afterwards; a task drafted or reworded after this question is asked on its own. Change lets you reword the goal (its tasks are then asked one by one). Drop discards it with its tasks.",
    ].join("\n");
  }
  return [
    `Accept the task ${p.task} "${p.name}" for the goal "${p.goal}"${p.text ? `: ${sentence(p.text, "?")}` : "?"}`,
    "Accept adds it as planned work for that goal. Change lets you reword it. Drop discards it.",
  ].join("\n");
}

function defaultWhy(ledger: Ledger, p: Piece): string {
  if (p.kind === "task") return `It is a step toward the goal "${p.goal}".`;
  const release = getIntent(ledger, "release");
  return release ? `Drafted from your answer about the next release: "${cut(release.text, 100)}".` : "Drafted as a step toward the project's purpose.";
}

/**
 * The task drafts a goal's question lists (drafts under it, not yet tasks, in the order proposed),
 * frozen when the question is asked, and how many more there are beyond LISTED_MAX.
 */
function listedUnder(ledger: Ledger, goal: Piece): { listed: { task: string; title: string }[]; more?: number } {
  const drafts = listPieces(ledger).filter((t) => t.kind === "task" && t.status === "draft" && goalKey(t.goal ?? "") === goalKey(goal.name) && !ledger.getTask(t.task!));
  const listed = drafts.slice(0, LISTED_MAX).map((t) => ({ task: t.task!, title: t.name }));
  const more = drafts.length - listed.length;
  return more > 0 ? { listed, more } : { listed, more: undefined };
}

function goalQuestion(ledger: Ledger, p: Piece): Question {
  return ledger.askQuestion({
    agent_id: pieceTag(p.id),
    subject: pieceTag(p.id),
    kind: "choose",
    text: pieceQuestionText(p),
    options: [ACCEPT, CHANGE, DROP],
    recommend: ACCEPT,
    why: cut(p.why ?? defaultWhy(ledger, p), 200),
    unblocks: `the goal "${p.name}" and its tasks`,
  });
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
    let q: Question;
    // A goal's list is frozen here: the card is never updated in place (#286 D1).
    const piece = p.kind === "goal" ? { ...p, ...listedUnder(ledger, p) } : p;
    try {
      q =
        piece.kind === "goal"
          ? goalQuestion(ledger, piece)
          : ledger.askQuestion({
              agent_id: pieceTag(p.id),
              subject: pieceTag(p.id),
              kind: "choose",
              text: pieceQuestionText(p),
              options: [ACCEPT, CHANGE, DROP],
              recommend: ACCEPT,
              why: cut(p.why ?? defaultWhy(ledger, p), 200),
              unblocks: `task ${p.task} for "${p.goal}"`,
            });
    } catch (err) {
      // One piece that can't be asked must not hold up the rest: it fails, once, with the reason.
      const reason = (err as Error).message;
      save(ledger, { ...p, status: "failed", reason });
      ledger.logEvent("piece.failed", { id: p.id, reason }, "plan");
      continue;
    }
    const next = save(ledger, { ...piece, status: "asked", question: q.id, change: undefined, unclear: undefined });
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

function changeQuestionText(p: Piece): string {
  return p.kind === "goal"
    ? `How should the goal "${p.name}" read? Write it as "name: what it is for". Your wording is accepted as it stands.`
    : `How should the task ${p.task} "${p.name}" read? Write its title. Your wording is accepted as it stands.`;
}

function askChange(ledger: Ledger, p: Piece): Piece {
  const q = ledger.askQuestion({
    agent_id: `${pieceTag(p.id)}:change`,
    subject: `${pieceTag(p.id)}:change`,
    kind: "text",
    text: changeQuestionText(p),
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

/** `tasks`: an accepted goal's listed tasks, accepted with it (#286 D1). */
export type PieceOutcome = { piece: Piece; outcome: "accepted" | "dropped" | "change-asked" | "skipped" | "unclear"; question: number; reason?: string; tasks?: string[] };

export interface PiecePaths {
  /** The project's .orchid folder, for the accepted task's plan. */
  orchidDir: string;
  root: string;
  roadmap: string;
}

/**
 * Accept one piece. The goal or task and the piece's state are written in one transaction, so a
 * crash cannot leave a task without its accepted piece (which the next pass would mark dropped).
 * The task's plan file is drafted after it; if that fails, the piece stays accepted (its task exists),
 * and the failure is logged: the plan check asks for the plan when the task moves on.
 */
function accept(ledger: Ledger, p: Piece, q: Question, paths: PiecePaths, caller: Actor, by: string, withListed = true): PieceOutcome {
  const out = ledger.db.transaction(() => acceptInLedger(ledger, p, q, caller, by, withListed))();
  const added = out.outcome !== "accepted" ? [] : p.kind === "task" ? [p.task!] : (out.tasks ?? []);
  for (const id of added) {
    const task = ledger.getTask(id)!;
    try {
      const plan = draftPlan(paths.orchidDir, paths.root, paths.roadmap, task);
      if (plan.created) ledger.logEvent("plan.drafted", { task: task.id, path: plan.path }, by);
    } catch (err) {
      ledger.logEvent("plan.draft_failed", { task: task.id, error: (err as Error).message }, by);
    }
  }
  return out;
}

/** Add an accepted task piece as a planned task serving its goal, in the goal's milestone, in its lane (`pieceLane`). */
function addAcceptedTask(ledger: Ledger, p: Piece, goal: { name: string }, q: Question, by: string, withGoal?: string): Piece {
  const task = ledger.addTask({ id: p.task!, title: p.name, status: "planned", milestone: goal.name, lane: pieceLane(p) });
  setFoundBy(ledger, task.id, "owner");
  recordServes(ledger, task.id, { kind: "goal", ref: goal.name }, by);
  const next = save(ledger, { ...p, goal: goal.name, status: "accepted" });
  ledger.logEvent("piece.accepted", { id: p.id, kind: "task", task: task.id, goal: goal.name, question: q.id, answered_at: q.answered_at, ...(withGoal ? { with_goal: withGoal } : {}) }, by);
  return next;
}

function acceptInLedger(ledger: Ledger, p: Piece, q: Question, caller: Actor, by: string, withListed: boolean): PieceOutcome {
  if (p.kind === "goal") {
    // Proposed before the purpose was set, so it names no way it serves it: say so rather than invent one.
    const serves = p.serves_purpose ?? (getPurpose(ledger) ? "proposed before the purpose was set" : undefined);
    const r = setGoal(ledger, p.name, { text: p.text ?? undefined, servesPurpose: serves }, { owner: caller.kind === "owner", actor: by });
    if (!r.set) throw new Error("unreachable: the owner's goal applies at once");
    const was = getPiece(ledger, p.id);
    // A renamed goal carries its task drafts with it.
    if (was && goalKey(was.name) !== goalKey(p.name)) {
      for (const t of listPieces(ledger)) if (t.kind === "task" && goalKey(t.goal ?? "") === goalKey(was.name)) save(ledger, { ...t, goal: r.goal.name });
    }
    const next = save(ledger, { ...p, name: r.goal.name, status: "accepted" });
    ledger.logEvent("piece.accepted", { id: p.id, kind: "goal", name: r.goal.name, question: q.id, answered_at: q.answered_at }, by);
    // Exactly the tasks the question listed, each only if it still reads as listed (#286 D1).
    const tasks: string[] = [];
    for (const l of withListed ? (p.listed ?? []) : []) {
      const t = getPiece(ledger, taskPieceId(l.task));
      const reason = !t
        ? "its draft is gone"
        : ledger.getTask(l.task)
          ? `a task ${l.task} already exists`
          : t.status !== "draft"
            ? `it is ${t.status}, no longer a draft`
            : goalKey(t.goal ?? "") !== goalKey(r.goal.name)
              ? `it moved to the goal "${t.goal}" after the question was asked`
              : t.name !== l.title
                ? `it was retitled "${t.name}" after the question was asked`
                : undefined;
      if (reason) {
        // Not taken from the card: it stays as it is and, if still a draft, is asked on its own.
        ledger.logEvent("piece.skipped", { id: taskPieceId(l.task), reason, question: q.id, with_goal: r.goal.name }, by);
        continue;
      }
      addAcceptedTask(ledger, t!, r.goal, q, by, r.goal.name);
      tasks.push(l.task);
    }
    return { piece: next, outcome: "accepted", question: q.id, ...(tasks.length ? { tasks } : {}) };
  }
  const goal = getGoal(ledger, p.goal ?? "");
  if (!goal || ledger.getTask(p.task!)) {
    const reason = !goal ? `the goal "${p.goal}" is no longer set` : `a task ${p.task} already exists`;
    const next = save(ledger, { ...p, status: "dropped" });
    ledger.logEvent("piece.skipped", { id: p.id, reason, question: q.id }, by);
    return { piece: next, outcome: "skipped", question: q.id, reason };
  }
  const next = addAcceptedTask(ledger, p, goal, q, by);
  return { piece: next, outcome: "accepted", question: q.id };
}

/**
 * The lane of an accepted task piece (#241): the one the drafter chose, else fix when the task's
 * title reads as a bug report, else feature. Only the title, as for every other task (task add, an
 * issue, a recorded task): its text may mention bugs it does not fix ("report crashes to Sentry"). Neither its goal nor the owner's answer about the
 * next release decides it: either can ask for a fix and features at once, so the first-plan prompt
 * tells the drafter to pass `--lane fix` on the fix task instead (fix is opt-in).
 */
export function pieceLane(p: Pick<Piece, "lane" | "name">): string {
  return laneFor({ lane: p.lane, wording: [p.name] });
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
 * Apply the owner's answers to piece questions, one piece per answer, for a caller with the owner's
 * authority only (requireOwnerDecision: the daemon's approvals pass or the owner's own terminal).
 * `by` carries them out (the approvals actor); the owner's part is the question, recorded with each event. A question that
 * was cancelled puts its piece back to draft, to be asked again.
 */
export function applyPieces(ledger: Ledger, paths: PiecePaths, caller: Actor, by: string): PieceOutcome[] {
  requireOwnerDecision(caller);
  const out: PieceOutcome[] = [];
  for (const p of listPieces(ledger)) {
    if (p.status !== "asked") continue;
    // A task whose goal is not set while the goal's own piece still waits on the owner (a forged
    // Accept the watch put back, #507): its answer waits, untouched, for the goal's. Taken now, it
    // would be skipped and dropped for good although the owner may yet accept the goal.
    if (p.kind === "task" && !getGoal(ledger, p.goal ?? "") && goalWaits(ledger, p.goal ?? "")) continue;
    const q = consumeAnswer(ledger, p.change ?? p.question);
    if (!q || q.status === "cancelled") {
      save(ledger, { ...p, status: "draft", question: undefined, change: undefined });
      continue;
    }
    if (q.status !== "answered" || !q.answer?.trim()) continue;
    const answer = q.answer.trim();
    try {
      // The owner reworded the goal: its tasks are asked on their own, not taken from the old card.
      if (p.change !== undefined) out.push(accept(ledger, reworded(p, answer), q, paths, caller, by, false));
      else if (ACCEPTS.test(answer)) out.push(accept(ledger, p, q, paths, caller, by));
      else if (DROPS.test(answer)) out.push(drop(ledger, p, q, by));
      else if (CHANGES.test(answer)) out.push({ piece: askChange(ledger, p), outcome: "change-asked", question: q.id });
      else {
        // Not a button: asked again, quoting the answer, rather than guessing what it meant.
        const next = save(ledger, { ...p, status: "draft", question: undefined, change: undefined, unclear: answer });
        ledger.logEvent("piece.unclear", { id: p.id, question: q.id, answer }, by);
        out.push({ piece: next, outcome: "unclear", question: q.id });
      }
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
  const state = (p: Piece) => (p.status === "asked" ? `asked, question #${p.change ?? p.question}` : p.status === "failed" ? `failed: ${p.reason ?? "unknown"}` : p.status);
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
