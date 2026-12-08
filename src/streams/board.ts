import type { Enforcement, OrchidConfig } from "../config.js";
import { describeStreamModes, effectiveMode } from "../ledger/modes.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { recommendationRates, type RecommendationRate } from "../ledger/questions.js";
import { warningLine } from "../ledger/warnings.js";
import { precision, precisionBadge } from "../direction/record.js";
import { activeEditor, holdsSlot, usageBudget, type Budget } from "./next.js";
import { workState } from "./work-state.js";
import { landedOutcomes, reworkLine, reworkRatio } from "./rework.js";

/** Finished work is split into built, landed and verified (work-state.ts); there is no done column. */
export const BOARD_STAGES = ["ready", "running", "verifying", "built", "landed", "verified"] as const;
/** Column headings where the stage key reads wrong next to "verified". */
export const STAGE_LABELS: Record<(typeof BOARD_STAGES)[number], string> = { ready: "ready", running: "running", verifying: "in review", built: "built", landed: "landed", verified: "verified" };

export interface BoardCard {
  id: string;
  title: string;
  status: Task["status"];
  severity: Task["severity"];
  /** The task's effective gate mode (warn, block, or strict). */
  mode: Enforcement;
}

export interface BoardRow {
  stream: string;
  display: string;
  lane: string;
  status: string;
  editor: { id: string; task: string | null } | null;
  /** The stream's gate modes, in one line. */
  gates: string;
  /** For the owner, once the stream has landed: commits that fix the stream's own earlier ones, beside findings after landing and a revert (rework.ts); empty before. */
  rework: string;
  /** Tasks per stage; paused and blocked tasks sit with ready. */
  stages: Record<(typeof BOARD_STAGES)[number], BoardCard[]>;
}

export interface Board {
  slots: number;
  budget: Budget;
  maxStreams: number;
  rows: BoardRow[];
  /** Work not in a stream yet, by stage. */
  waiting: { inbox: BoardCard[]; planned: BoardCard[]; ready: BoardCard[] };
  /** One line of warning counts per gate on unfinished tasks, or undefined when there are none. */
  warnings?: string;
  /** How often the owner took the asker's recommendation, per question kind. */
  recommendations: RecommendationRate[];
  /** Share of Orchid-found tasks that were fixed rather than dropped, as a badge; undefined before any settled. */
  precision?: string;
}

/** One row per stream and a column per task stage (design doc, "Names in the feed and board"). */
export function buildBoard(ledger: Ledger, config: OrchidConfig): Board {
  const card = (t: Task): BoardCard => ({ id: t.id, title: t.title, status: t.status, severity: t.severity, mode: effectiveMode(ledger, config, undefined, t) });
  const tasks = ledger.listTasks();
  const streams = ledger.listStreams().filter((s) => s.status !== "dropped");
  const rows: BoardRow[] = streams.map((s) => {
    const mine = tasks.filter((t) => t.stream_id === s.id && t.status !== "dropped");
    const stage = (t: Task): (typeof BOARD_STAGES)[number] => (t.status === "done" ? workState(ledger, t)! : t.status === "running" || t.status === "verifying" ? t.status : "ready");
    const stages = Object.fromEntries(BOARD_STAGES.map((st) => [st, mine.filter((t) => stage(t) === st).map(card)])) as BoardRow["stages"];
    const editor = activeEditor(ledger, s.id);
    return { stream: s.id, display: s.display_name, lane: s.lane, status: s.status, editor: editor ? { id: editor.id, task: editor.task_id } : null, gates: describeStreamModes(ledger, config, s.id), rework: reworkLine(reworkRatio(ledger, s.id), landedOutcomes(ledger, s.id)), stages };
  });
  const loose = tasks.filter((t) => !t.stream_id);
  return {
    slots: streams.filter((s) => holdsSlot(ledger, s)).length,
    budget: usageBudget(ledger, config),
    maxStreams: config.maxStreams,
    rows,
    waiting: {
      inbox: loose.filter((t) => t.status === "inbox").map(card),
      planned: loose.filter((t) => t.status === "planned").map(card),
      ready: loose.filter((t) => t.status === "ready" || t.status === "paused").map(card),
    },
    warnings: warningLine(ledger),
    recommendations: recommendationRates(ledger.listQuestions("answered")),
    precision: precisionBadge(precision(ledger)),
  };
}
