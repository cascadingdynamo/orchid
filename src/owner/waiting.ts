import type { OrchidConfig } from "../config.js";
import type { Ledger, Question } from "../ledger/ledger.js";
import { questionTaskId, tasksWithOpenQuestion } from "../ledger/questions.js";
import { TERMINAL_ASKER } from "../ledger/answer-how.js";
import { remoteOf } from "../streams/landed.js";
import path from "node:path";
import { joinStamps, resolveGitDirs, StampCache, stampPaths } from "../fs/stamp-cache.js";
import { CI_PATHS, prRequired } from "../streams/merge.js";
import { awaitingMerge } from "../streams/next.js";
import { builtCommit, LAND_APPROVED_PREFIX, landHold } from "../streams/local-land.js";
import { isSpikeStream } from "../streams/spike.js";
import { reviewHold } from "../streams/task-review.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * "Waiting on you", decided once (#544 slice 2, design §2.4; #317 class 5). Discord's pinned
 * message, the dashboard and the terminal each used to collect it with rules of their own; now
 * each reads these entries and only formats them, in its own order:
 * - Discord's pin (src/discord/waiting.ts): every kind but a halt and proposals, unsorted;
 * - the dashboard (src/dashboard-view.ts): every kind but proposals, critical first, then oldest;
 * - the owner's state (src/owner/snapshot.ts), which the supervise window, `orchid status`, the
 *   dashboard and Discord print: every kind but proposals.
 *
 * Entries come in collection order, never sorted here (review L1): a halted orchestrator, open
 * questions, finished streams waiting to merge, blocked tasks, then proposed work.
 */

export type WaitingKind = "question" | "approval" | "merge" | "blocked" | "halted" | "proposal";

export interface WaitingEntry {
  /** Stable across reads: "q:7", "merge:web", "t:T12", "halted", "p:T31". */
  key: string;
  /** approval: a question that runs or applies something once answered (an owner action, a plan piece, a terminal confirm). */
  kind: WaitingKind;
  /** One line: the question's first line, the task, or the halt's reason. Agent text, unescaped: each surface makes it safe for where it goes. */
  title: string;
  /** Where it came from in the owner's terms. An agent id alone does not identify the work. */
  from: string;
  /** When it started waiting (ISO). */
  since: string;
  critical: boolean;
  /** Reminded once: it waited past questionReminderMinutes (Discord's reminder). */
  overdue: boolean;
  /** What the answer lets go ahead, when the asker said. */
  unblocks?: string;
  question?: Question;
  /** The task it is about: the question's task, or the blocked or proposed task itself. */
  task?: { id: string; title: string; lane: string; severity: string };
  /** A merge: the stream, Discord's post about it, and, for a ✅'d one held on the owner, why and Discord's #alerts post. */
  stream?: { id: string; name: string; post?: string; held?: string; alert?: string };
}

/** What waitingOnOwner reads. With `root` and `config`, merges the owner does not land are left out (landsLocally). */
export interface WaitingSource {
  ledger: Ledger;
  root?: string;
  config?: OrchidConfig;
  supervisor?: { readonly state: string; readonly haltReason?: string };
}

/** Discord's markers, kept in the ledger's settings (src/discord/control.ts). */
export const SETTING_REMINDED = (id: number) => `remind:${id}`;
/** Discord's post about a finished stream: one to react ✅ to has a `react:<id>` shortcut, else it says why it can't be merged yet. */
export const SETTING_MERGE_POST = (stream: string) => `merge-wait:${stream}`;
/** Discord's #alerts post saying why the owner's ✅'d merge is held on the owner. */
export const SETTING_HELD_POST = (stream: string) => `merge-held:${stream}`;

const firstLine = (s: string) => s.split(LINE_BREAK)[0]!.trim();

/** A question that runs or applies something once answered. */
function isApproval(q: Question): boolean {
  return q.kind === "action" || q.agent_id === TERMINAL_ASKER || !!q.subject?.startsWith("piece:");
}

/**
 * Whether the owner lands finished streams (landsLocally: the owner's ✅ merges into local main), not
 * Orchid through a PR or the orchestrator by hand: the same decision Discord's merge post makes
 * (src/discord/control.ts offerMerges). prRequired's part of it is kept while the repository's git config and its CI files are unchanged
 * (src/fs/stamp-cache.ts): it runs git, and the daemon and Discord read this every few seconds (#539).
 * shortcut: a remote defined in an [include]d file, config.worktree or the global or system config
 * is not stamped, so adding one there shows only once .git/config or a CI path changes; stamp those
 * files too if a project ever defines its remote there.
 */
const landing = new StampCache<boolean>("whether the owner lands finished streams");
export function ownerLands(root: string, config: OrchidConfig): boolean {
  const key = JSON.stringify([root, config.merge?.requirePr, remoteOf(config), config.github?.repo, config.forge]);
  const dirs = resolveGitDirs(root);
  const stamp = () => (dirs ? joinStamps(stampPaths([path.join(dirs.common, "config"), ...CI_PATHS.map((p) => path.join(root, p))])) : undefined);
  // A failed read (a timeout, a lock) is the safe guess, not git's answer: thrown out of the cache, which keeps no thrown answer.
  let guess: boolean | undefined;
  try {
    return landing.get(key, stamp, () => {
      const r = prRequired(root, config);
      if (r.unsure) {
        guess = false;
        throw UNSURE;
      }
      // landsLocally, with prRequired's answer read once.
      return !r.on && (config.merge?.requirePr === false || !(config.github?.repo || config.forge));
    });
  } catch (err) {
    if (err === UNSURE) return guess!;
    throw err;
  }
}
const UNSURE = Symbol("git could not be read");
/**
 * Why a finished stream with no built commit can't merge, and the two moves that make one, with its task:
 * the owner's line, Discord's merge post and `orchid stream merge` all say this. (`orchid task done` on a
 * done task records nothing.)
 */
export function unbuiltText(ledger: Ledger, stream: string): string {
  const id = ledger.streamTasks(stream).filter((t) => t.status === "done").at(-1)?.id ?? "<task>";
  const place = ledger.getStream(stream)?.worktree ?? "its worktree";
  return `Orchid has no record of a commit whose checks passed: make a task in it ready again (\`orchid task update ${id} --status ready\`) and a worker finishes it, or run its tests on the branch (\`orchid run test --task ${id} -- <test command>\` in ${place}).`;
}

/** Everything that waits on the owner now, in collection order. */
export function waitingOnOwner(src: WaitingSource, now: number = Date.now()): WaitingEntry[] {
  const { ledger } = src;
  const entries: WaitingEntry[] = [];
  const streamName = (id: string | null | undefined) => (id ? ledger.getStream(id)?.display_name : undefined);
  const agentTask = (a: string) => ledger.getAgent(a)?.task_id;
  if (src.supervisor?.state === "halted") {
    entries.push({ key: "halted", kind: "halted", critical: true, title: firstLine(src.supervisor.haltReason ?? "The orchestrator halted."), from: "Orchid", since: new Date(now).toISOString(), overdue: false });
  }
  const open = ledger.listQuestions("open");
  for (const q of open) {
    const taskId = questionTaskId(q, agentTask);
    const task = taskId ? ledger.getTask(taskId) : undefined;
    const from = streamName(task?.stream_id) ?? (task ? `${task.id} ${task.title}` : "Orchid");
    entries.push({
      key: `q:${q.id}`,
      kind: isApproval(q) ? "approval" : "question",
      critical: task?.severity === "critical",
      title: firstLine(q.text),
      from,
      since: q.created_at,
      overdue: !!ledger.getSetting(SETTING_REMINDED(q.id)),
      unblocks: q.unblocks ?? undefined,
      question: q,
      task: task ? { id: task.id, title: task.title, lane: task.lane, severity: task.severity } : undefined,
    });
  }
  // Only the streams the owner lands, the ones Discord offers a merge for (offerMerges): Orchid merges
  // PRs itself, the orchestrator merges a PR with no CI, and a spike never lands.
  // Asked only once a stream waits, and kept while git config and CI files are unchanged (ownerLands), since prRequired reads git and the daemon and Discord read this every few seconds (#539).
  const finished = ledger.listStreams().filter((s) => awaitingMerge(ledger, s) && !isSpikeStream(ledger, s) && ledger.streamTasks(s.id).some((t) => t.status === "done"));
  const ownersToLand = finished.length > 0 && (src.root === undefined || src.config === undefined || ownerLands(src.root, src.config));
  for (const s of ownersToLand ? finished : []) {
    // A review of its tasks is not over (#710): the orchestrator's move, not the owner's.
    if (reviewHold(ledger, s.id, src.config)) continue;
    let held: string | undefined;
    if (ledger.getSetting(`${LAND_APPROVED_PREFIX}${s.id}`)) {
      // ✅'d: it is landing, or held; listed only while the hold is the owner's to clear (landApproved).
      const hold = landHold(ledger, s.id);
      if (hold?.who !== "owner") continue;
      held = firstLine(hold.text);
    } else if (src.root !== undefined && !builtCommit(ledger, src.root, s.id)) {
      // No commit whose checks passed (finished before v0.6.3 kept one, or its last task done with no worktree of its own): it can't merge yet, and the owner is told why and what to do.
      // shortcut: a stream finished before Orchid kept its built commit reads git here on each look; cache it if such streams linger.
      held = unbuiltText(ledger, s.id);
    }
    const post = ledger.getSetting(SETTING_MERGE_POST(s.id)) ?? undefined;
    const alert = held ? (ledger.getSetting(SETTING_HELD_POST(s.id)) ?? undefined) : undefined;
    entries.push({ key: `merge:${s.id}`, kind: "merge", critical: false, title: `Merge ${s.display_name}?`, from: s.display_name, since: s.updated_at, overdue: false, stream: { id: s.id, name: s.display_name, post, held, alert } });
  }
  // A blocked task with its own open question is listed once, as that question.
  const asked = tasksWithOpenQuestion(open, agentTask);
  for (const t of ledger.tasksWithStatus(["blocked"])) {
    if (asked.has(t.id)) continue;
    entries.push({ key: `t:${t.id}`, kind: "blocked", critical: t.severity === "critical", title: `${t.id} ${t.title}`, from: streamName(t.stream_id) ?? "the task list", since: t.updated_at, overdue: false, task: { id: t.id, title: t.title, lane: t.lane, severity: t.severity } });
  }
  // Work an agent proposed, waiting for the owner to promote or drop it (`orchid task promote`).
  for (const t of ledger.tasksWithStatus(["inbox"])) {
    entries.push({ key: `p:${t.id}`, kind: "proposal", critical: t.severity === "critical", title: `${t.id} ${t.title}`, from: streamName(t.stream_id) ?? "an agent", since: t.created_at, overdue: false, task: { id: t.id, title: t.title, lane: t.lane, severity: t.severity } });
  }
  return entries;
}
