import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { activeEditor, usageBudget, type Budget } from "./next.js";

export const BOARD_STAGES = ["ready", "running", "verifying", "done"] as const;

export interface BoardCard {
  id: string;
  title: string;
  status: Task["status"];
  severity: Task["severity"];
}

export interface BoardRow {
  stream: string;
  display: string;
  lane: string;
  status: string;
  editor: { id: string; task: string | null } | null;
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
}

const card = (t: Task): BoardCard => ({ id: t.id, title: t.title, status: t.status, severity: t.severity });

/** One row per stream and a column per task stage (design doc, "Names in the feed and board"). */
export function buildBoard(ledger: Ledger, config: OrchidConfig): Board {
  const tasks = ledger.listTasks();
  const streams = ledger.listStreams().filter((s) => s.status !== "dropped");
  const rows: BoardRow[] = streams.map((s) => {
    const mine = tasks.filter((t) => t.stream_id === s.id && t.status !== "dropped");
    const stage = (t: Task) => (t.status === "running" || t.status === "verifying" || t.status === "done" ? t.status : "ready");
    const stages = Object.fromEntries(BOARD_STAGES.map((st) => [st, mine.filter((t) => stage(t) === st).map(card)])) as BoardRow["stages"];
    const editor = activeEditor(ledger, s.id);
    return { stream: s.id, display: s.display_name, lane: s.lane, status: s.status, editor: editor ? { id: editor.id, task: editor.task_id } : null, stages };
  });
  const loose = tasks.filter((t) => !t.stream_id);
  return {
    slots: streams.filter((s) => s.status === "open" || s.status === "review").length,
    budget: usageBudget(ledger, config),
    maxStreams: config.maxStreams,
    rows,
    waiting: {
      inbox: loose.filter((t) => t.status === "inbox").map(card),
      planned: loose.filter((t) => t.status === "planned").map(card),
      ready: loose.filter((t) => t.status === "ready" || t.status === "paused").map(card),
    },
  };
}
