import type { Ledger, Stream, Task } from "../ledger/ledger.js";
import { questionTaskId } from "../ledger/questions.js";
import type { StreamStatus, TaskStatus } from "../ledger/schema.js";
import { taskKind } from "../ledger/spec.js";
import { awaitingMerge } from "../streams/next.js";
import { workState } from "../streams/work-state.js";

/**
 * Tags on the tasks forum's posts: a state tag and a kind tag on every post, so the forum filters
 * at a glance (first run: most posts had no tag, because only six task statuses had one). The
 * maps are typed over every status, so a new status without a tag does not compile. A finished
 * task is tagged built, landed or verified (work-state.ts), never done. Discord allows 20 tags per
 * forum; this set is 19, leaving room for the owner's own.
 */

export const STATE_TAGS = ["inbox", "planned", "ready", "running", "in review", "blocked", "paused", "built", "landed", "verified", "dropped", "in progress", "needs you", "ready to merge"] as const;
/** Tags Orchid made once and no longer uses; the adapter removes them so the set fits in 20. */
export const RETIRED_TAGS: readonly string[] = ["done", "waiting"];
export const KIND_TAGS = ["fix", "feature", "maintenance", "foundation", "spike"] as const;
export const FORUM_TAGS = [...STATE_TAGS, ...KIND_TAGS];
type StateTag = (typeof STATE_TAGS)[number];
type KindTag = (typeof KIND_TAGS)[number];

/** A done task's tag is its work state; this map's `done` is the fallback, the honest minimum. */
export const TASK_TAG: Record<TaskStatus, StateTag> = {
  inbox: "inbox",
  planned: "planned",
  ready: "ready",
  running: "running",
  verifying: "in review",
  blocked: "blocked",
  paused: "paused",
  done: "built",
  dropped: "dropped",
};

export const STREAM_TAG: Record<StreamStatus, StateTag> = {
  waiting: "blocked",
  open: "in progress",
  review: "in review",
  merged: "landed",
  dropped: "dropped",
};

function kindTag(lane: string, kind?: string): KindTag | undefined {
  if (kind && (KIND_TAGS as readonly string[]).includes(kind)) return kind as KindTag;
  return (KIND_TAGS as readonly string[]).includes(lane) ? (lane as KindTag) : undefined;
}

/** Tasks with an open question for the owner (by tag, or from an agent working on them). */
export function tasksWaitingOnOwner(ledger: Ledger): Set<string> {
  const out = new Set<string>();
  for (const q of ledger.listQuestions("open")) {
    const t = questionTaskId(q, (a) => ledger.getAgent(a)?.task_id);
    if (t) out.add(t);
  }
  return out;
}

export function taskTags(ledger: Ledger, task: Task, waiting = tasksWaitingOnOwner(ledger)): string[] {
  const live = task.status !== "done" && task.status !== "dropped";
  const state: StateTag = live && waiting.has(task.id) ? "needs you" : (workState(ledger, task) ?? TASK_TAG[task.status]);
  const kind = kindTag(task.lane, taskKind(ledger, task.id));
  return kind ? [state, kind] : [state];
}

/**
 * A stream's state: needs you (an open question about one of its tasks or from one of its
 * agents, or a task paused for the owner), blocked, ready to merge (all tasks built; in review while
 * a review of them holds the owner's merge, `inReview`), in progress, or its status tag.
 */
export function streamState(ledger: Ledger, stream: Stream, inReview: (s: Stream) => boolean, waiting = tasksWaitingOnOwner(ledger)): StateTag {
  if (stream.status === "merged" || stream.status === "dropped") return STREAM_TAG[stream.status];
  const agents = new Set(ledger.streamAgents(stream.id).map((a) => a.id));
  const tasks = ledger.streamTasks(stream.id);
  if (ledger.listQuestions("open").some((q) => q.agent_id && agents.has(q.agent_id))) return "needs you";
  if (tasks.some((t) => waiting.has(t.id) || t.status === "paused")) return "needs you";
  if (tasks.some((t) => t.status === "blocked") || stream.status === "waiting") return "blocked";
  if (awaitingMerge(ledger, stream)) return inReview(stream) ? "in review" : "ready to merge";
  return STREAM_TAG[stream.status];
}

export function streamTags(ledger: Ledger, stream: Stream, inReview: (s: Stream) => boolean, waiting?: Set<string>): string[] {
  const kind = kindTag(stream.lane);
  const state = streamState(ledger, stream, inReview, waiting);
  return kind ? [state, kind] : [state];
}

/** Tag names to the forum's ids, dropping any the forum lacks. */
export function tagIdsFor(tags: Record<string, string>, names: string[]): string[] {
  return names.map((n) => tags[n]).filter((x): x is string => !!x);
}
