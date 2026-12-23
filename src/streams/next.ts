import { findingsToLook } from "./pre-merge.js";
import { heldLabel, taskHold } from "./env-hold.js";
import { MAINTENANCE_LANE } from "../maintenance/sweep.js";
import { isSpikeStream, isSpikeTask } from "./spike.js";
import { fixesAllowed, HOURS, idleLiftText, idleStatus, maintenanceWork } from "../actors/index.js";
import { existsSync } from "node:fs";
import { filesInPlan, GENERATED_ROADMAP, roadmapGaps } from "../ledger/plans.js";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { type Budget, usageBudget } from "./usage.js";
import { holdReason, slotsReason } from "./usage-hold.js";
import { accountAllows, accountFromEnv, type Account, type ProjectClaim } from "./account.js";
import type { Agent, Ledger, Stream, Task } from "../ledger/ledger.js";
import { readText } from "../text/lines.js";
import { taskOrder } from "../ledger/rank.js";
import { blockedBy, floorReason, integrationPressure, pressureLines, type Pressure } from "./pressure.js";
import { questionRefs, reviewWaitsFor, taskWaitsFor } from "./worker-status.js";
import { savedPr } from "./work-state.js";
import { finishOffer } from "./finish.js";
import { pendingBlindReviews } from "./blind-review.js";
import { awaitingVerification, closeQuestion } from "./verify.js";
import { landsLocally } from "./merge.js";
import { reviewHold } from "./task-review.js";
import { tasksWithOpenQuestion } from "../ledger/questions.js";
import { roadmapPath } from "../authority/owner-files.js";

/**
 * The queue (design doc, "Queue, lanes and intake"). The orchestrator no longer picks
 * what to do next; it asks `orchid next`, which works this out from the ledger.
 */

/** Streams that hold a slot: open ones, and ones in review (their PR is still running checks). */
const HOLDS_SLOT = new Set(["open", "review"]);

/**
 * Whether a stream holds one of the `maxStreams` slots: it is open or in review and still has
 * work (an unfinished task, or an editor at work). A stream whose tasks are all done waits to
 * be merged without blocking new work (round 3: finished, unmerged streams starved the rest).
 */
export function holdsSlot(ledger: Ledger, stream: Stream): boolean {
  if (!HOLDS_SLOT.has(stream.status)) return false;
  const tasks = ledger.streamTasks(stream.id);
  if (!tasks.length) return true; // just opened
  return tasks.some((t) => t.status !== "done" && t.status !== "dropped") || !!activeEditor(ledger, stream.id);
}

/** Open or in-review streams whose tasks are all done: waiting for a merge, holding no slot. */
export function awaitingMerge(ledger: Ledger, stream: Stream): boolean {
  return HOLDS_SLOT.has(stream.status) && !holdsSlot(ledger, stream);
}

/**
 * Whether routing by area may give the stream new work: it is not merged or dropped, not
 * finished and waiting to merge, and not a spike. A finished stream's PR is what lands next, so new work starts
 * a stream of its own (first self-run: #62 was routed into a finishing stream's PR).
 */
export function takesNewWork(ledger: Ledger, stream: Stream): boolean {
  // A spike stream takes no routed work: it never lands, so the work would not either (#136).
  return stream.status !== "merged" && stream.status !== "dropped" && !awaitingMerge(ledger, stream) && !isSpikeStream(ledger, stream);
}

export { usageBudget, type Budget, type UsageLevel } from "./usage.js";

export { effectivePriorities } from "../ledger/rank.js";

export type NextResult =
  | { action: "continue"; stream: Stream; task: Task; resumed: boolean; notes: string; /** An unstreamed task in the stream's area, to attach to it first. */ adopt?: boolean }
  | { action: "open"; lane: string; task: Task; suggestedName: string; critical: boolean }
  /** A planned task whose dependencies are done needs its plan checked (`orchid next` drafts one if missing). */
  | { action: "plan"; task: Task; plan: string; exists: boolean; waiting?: string }
  /** Roadmap sections with no task yet: add them before anything else can be planned. */
  | { action: "roadmap"; sections: string[]; roadmap: string; waiting?: string }
  /** A ready task that changes a file an open stream already changes: `orchid next` queues it on that stream (#638). */
  | { action: "queue"; stream: Stream; task: Task; file: string }
  /** A stuck PR of an approved stream with no fix round under way: `orchid next` admits one fix task for it (finish.ts, #428). */
  | { action: "finish"; stream: Stream; pr: number; kinds: string[]; authorisedBy: string }
  /** The orchestrator's own step (#623): pre-merge findings not called corrections need its recommendation, or a mark, before the PR merges. */
  | { action: "look"; stream: Stream; findings: string[] }
  | { action: "wait"; reason: string };

export function streamNotesPath(orchidDir: string, streamId: string): string {
  return path.join(orchidDir, "streams", streamId, "NOTES.md");
}

/** The stream's one editor, if it has one working now. */
export function activeEditor(ledger: Ledger, streamId: string, except?: string): Agent | undefined {
  return ledger.runningEditor(streamId, except);
}

/**
 * This project's claim on the account's slots, saved so other projects see it. Under integration
 * pressure (pressure.ts, #319) it wants only work that does not worsen the jam, its place in the
 * line (`scale`) falls with how far past its own norm it is, and it keeps a floor for its fix
 * rounds (`finishing`): the slots it leaves go to other projects through accountAllows, and come
 * back as its PRs land.
 */
export function reportClaim(ledger: Ledger, config: OrchidConfig, root: string, account: Account, now = Date.now(), pressure?: Pressure): ProjectClaim {
  const p = pressure ?? integrationPressure(ledger, config, now);
  const open = ledger.listStreams().filter((s) => holdsSlot(ledger, s)).length;
  const claim = {
    root,
    name: path.basename(root),
    open,
    wanting: unstreamedReady(ledger).some((t) => !blockedBy(ledger, t, p)),
    share: config.usage.share,
    // Pressure lowers its place in the line here, once; accountAllows never lowers the floor by it.
    scale: p.on ? Math.min(1, p.history.baseline / p.stuck.length) : 1,
    priority: config.usage.priority,
    maxStreams: config.maxStreams,
    // Never more than the project could run itself; accountAllows also bounds it by its fair share.
    finishing: p.on ? Math.min(p.finishingNeeded, Math.max(0, config.maxStreams - open)) : 0,
  };
  account.claim(claim, now);
  return { ...claim, updated: new Date(now).toISOString() };
}

/** The account's total slots now: usage.accountStreams (or the largest maxStreams of the running projects), lowered by the shared usage budget. */
export function accountTotal(ledger: Ledger, config: OrchidConfig, claims: ProjectClaim[], account: Account): number {
  const total = config.usage.accountStreams ?? Math.max(config.maxStreams, ...claims.map((c) => c.maxStreams));
  return usageBudget(ledger, { ...config, maxStreams: total }, Date.now(), account).cap;
}

/**
 * Whether a new stream may open in `lane` now, and why not. `task` is the work it would open for:
 * under integration pressure (pressure.ts) work that overlaps or depends on a stuck PR waits, in
 * every lane, and a slot is kept for each fix round the stuck PRs need. Critical work keeps its
 * exception. `pressure`, when given, is the reading the caller already made.
 */
export function canOpen(
  ledger: Ledger,
  config: OrchidConfig,
  lane: string,
  options: { critical?: boolean; root?: string; account?: Account; task?: Task[]; pressure?: Pressure } = {},
): { ok: boolean; reason?: string; budget: Budget } {
  const account = options.root ? (options.account ?? accountFromEnv()) : undefined;
  const budget = usageBudget(ledger, config, Date.now(), account);
  const streams = ledger.listStreams().filter((s) => holdsSlot(ledger, s));
  const inLane = (l: string) => streams.filter((s) => s.lane === l).length;
  // Critical work may open a fix stream even over the cap, if none is open.
  if (options.critical && lane === "fix" && inLane("fix") === 0 && budget.level !== "limited") return { ok: true, budget };
  // Each refusal names the setting that holds it and what to change (usage-hold.ts, #232).
  if (budget.level === "limited" || budget.level === "hard") return { ok: false, reason: holdReason(budget, config.usage, { lane, cmd: config.hookCommand }) ?? budget.reason, budget };
  // Maintenance keeps its share in fix-only mode: it is small and pays down what causes fixes.
  if (budget.fixOnly && lane !== "fix" && lane !== MAINTENANCE_LANE) return { ok: false, reason: holdReason(budget, config.usage, { lane, cmd: config.hookCommand }) ?? budget.reason, budget };
  const pressure = options.pressure ?? integrationPressure(ledger, config);
  // Finish before starting (#319): never a fix-only mode, and no lane is exempt; only critical work is.
  if (!options.critical) {
    for (const t of options.task ?? []) {
      const blocked = blockedBy(ledger, t, pressure);
      if (blocked) return { ok: false, reason: blocked, budget };
    }
  }
  if (streams.length >= budget.cap) {
    return { ok: false, reason: slotsReason(streams.length, budget, config.maxStreams, config.usage, lane, config.hookCommand), budget };
  }
  // Each stuck PR Orchid can act on will need a slot for its fix round: those stay free.
  // Critical work is never held by the floor (its exception, as for the overlap check).
  const floor = pressure.on && !options.critical ? pressure.finishingNeeded : 0;
  if (floor && budget.cap - streams.length - floor <= 0) {
    return { ok: false, reason: floorReason(pressure, budget.cap - streams.length), budget };
  }
  const min = config.lanes[lane]?.min ?? 0;
  if (inLane(lane) < min) return { ok: true, budget };
  // Keep slots for other lanes that are below their minimum and have work waiting.
  const waiting = unstreamedReady(ledger);
  let reserved = 0;
  for (const [other, def] of Object.entries(config.lanes)) {
    if (other === lane || !waiting.some((t) => t.lane === other)) continue;
    reserved += Math.max(0, def.min - inLane(other));
  }
  if (budget.cap - streams.length - reserved - floor <= 0) {
    return { ok: false, reason: `the free slot is kept for another lane's waiting work (lane minimums: ${JSON.stringify(config.lanes)})`, budget };
  }
  if (account && options.root) {
    const me = reportClaim(ledger, config, options.root, account, Date.now(), pressure);
    const claims = account.claims();
    const shared = accountAllows(me, claims, accountTotal(ledger, config, claims, account), { critical: options.critical });
    if (!shared.ok) return { ok: false, reason: shared.reason, budget };
  }
  return { ok: true, budget };
}

/** The paths a task's plan names under `## Files` (filesInPlan). */
export function planFiles(task: Task): string[] {
  if (!task.plan_path) return [];
  try {
    return filesInPlan(readText(task.plan_path));
  } catch {
    return [];
  }
}

function depsDone(ledger: Ledger, t: Task): boolean {
  return t.depends_on.every((id) => ledger.getTask(id)?.status === "done");
}

export function unstreamedReady(ledger: Ledger): Task[] {
  return ledger.tasksWithStatus(["ready"]).filter((t) => !t.stream_id && depsDone(ledger, t));
}

const GENERIC_DIRS = new Set(["src", "lib", "test", "tests", "app", "packages", "pkg", "internal", "cmd", "docs", "__tests__", "spec"]);

/** The folder a plan's files share, as a name ("src/math/sum.js" gives "math"). */
function areaName(task: Task): string | undefined {
  for (const f of planFiles(task)) {
    const dir = f.split("/").slice(0, -1).filter((d) => d && !d.includes("*") && !GENERIC_DIRS.has(d.toLowerCase()));
    if (dir.length) return dir.at(-1)!.toLowerCase();
  }
  return undefined;
}

/**
 * The paths a stream works in: its owned paths, or else the folders its tasks' plans named.
 * A stream opened without --owns still takes later work in the same place (round 4).
 */
export function streamArea(ledger: Ledger, stream: Stream): string[] {
  if (stream.owned_paths.length) return stream.owned_paths;
  const dirs = new Set<string>();
  for (const t of ledger.listTasks()) {
    if (t.stream_id !== stream.id) continue;
    for (const f of planFiles(t)) {
      const dir = f.split("/").slice(0, -1).join("/");
      if (dir && !GENERIC_DIRS.has(dir.toLowerCase())) dirs.add(`${dir}/**`);
    }
  }
  return [...dirs];
}

/**
 * Files many changes touch without colliding in code: hub docs, the changelog, manifests and
 * lockfiles. Sharing one of them is no reason to queue work on one stream (#638 review). The one list.
 */
const SHARED_FILES = /^(docs\/|(README|CHANGELOG)(\.md)?$|package(-lock)?\.json$|yarn\.lock$|pnpm-lock\.yaml$|bun\.lockb?$)/i;

/** The source files a task's plan names: no folders, globs, or shared hub files (SHARED_FILES). */
const sourceFiles = (task: Task) => planFiles(task).filter((f) => !f.endsWith("/") && !/[*?[\]{}]/.test(f) && !SHARED_FILES.test(f));

/**
 * The open stream `task` queues on instead of opening a stream of its own (#638, gate run 2: fixes
 * to one file in parallel streams made each merge queue a merge of main for the others): one
 * whose tasks' plans name a source file `task`'s plan names (sourceFiles), in its lane, open and
 * not waiting on a dependency or on the owner, and within its tier (#339 P9: no low-risk work beside
 * unfinished high-risk work). A critical task never queues: it keeps its own stream and the
 * critical path. Work in other files still opens its own stream and runs in parallel.
 */
export function sameFileStream(ledger: Ledger, task: Task): { stream: Stream; file: string } | undefined {
  const mine = new Set(sourceFiles(task));
  if (!mine.size || task.severity === "critical" || isSpikeTask(ledger, task.id)) return undefined;
  const high = (t: Task) => t.risk === "high";
  for (const stream of ledger.listStreams()) {
    if (stream.lane !== task.lane || stream.status !== "open" || !takesNewWork(ledger, stream)) continue;
    const tasks = ledger.streamTasks(stream.id).filter((t) => t.status !== "dropped");
    if (tasks.some((t) => (t.status !== "done" && high(t) !== high(task)) || taskWaitsFor(ledger, t).length)) continue;
    const file = tasks.flatMap(sourceFiles).find((f) => mine.has(f));
    if (file) return { stream, file };
  }
  return undefined;
}

/**
 * A short slug for a new stream, unique among streams: the folder its plan works in, else its
 * roadmap section, else its title (round 4: titles gave names like "inbox-check-add").
 */
export function suggestName(ledger: Ledger, task: Pick<Task, "title" | "roadmap_ref" | "plan_path">): string {
  const source = areaName(task as Task) ?? task.roadmap_ref ?? task.title;
  const base =
    source
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w && !["the", "a", "an", "to", "of", "and", "for", "in"].includes(w))
      .slice(0, 3)
      .join("-")
      .slice(0, 24)
      .replace(/-+$/, "") || "stream";
  let name = base;
  for (let i = 2; ledger.getStream(name); i++) name = `${base}-${i}`;
  return name;
}

/** The wait reason when nothing is left: where src/streams/roadmap-done.ts checks whether the roadmap is done. */
export const ROADMAP_MAY_BE_DONE = "Every task is done. The roadmap may be done.";

/**
 * `throughHours`: judge as if a working-hours Idle were not on. Only checkRoadmapDone asks this, to
 * see whether the roadmap is done while the schedule's Idle holds (#415): Maintenance replaces
 * that Idle, and the Idle's own "wait" would otherwise hide that the roadmap is done. nextWork
 * writes nothing, so asking starts nothing.
 */
export function nextWork(ledger: Ledger, config: OrchidConfig, orchidDir: string, root?: string, options: { throughHours?: boolean } = {}): NextResult {
  // Idle (src/actors/idle.ts): nothing new starts, so there is nothing next until the owner lifts it.
  // In Maintenance, the roadmap-done Idle (#130, #415), reproduced bug and security fixes still come next; everything else waits.
  const fixOnly = fixesAllowed(ledger);
  const idle = fixOnly ? undefined : idleStatus(ledger, config);
  if (idle?.idle && !(options.throughHours && idle.idle.by === HOURS)) {
    const until = idle.idle.by === HOURS && idle.untilText ? `until working hours start at ${idle.untilText}, or ${idleLiftText(undefined, config.hookCommand)}` : `until ${idleLiftText(undefined, config.hookCommand)}`;
    return { action: "wait", reason: `Orchid is idle${idle.idle.by === HOURS ? " outside working hours" : ""}, so no new development starts ${until}. File what the owner asks for with \`${config.hookCommand} task add\`; it goes to the inbox.` };
  }
  const allowed = (t: Task) => !fixOnly || maintenanceWork(ledger, t);
  const tasks = ledger.listTasks();
  const byRank = taskOrder(tasks, ledger);
  const pressure = integrationPressure(ledger, config);

  const openQuestions = ledger.listQuestions("open");

  // 0. The orchestrator's own look at pre-merge findings (#623): no slot, no worker, and its PR waits on it.
  for (const stream of ledger.listStreams().filter((s) => s.status === "open")) {
    const findings = findingsToLook(ledger, stream.id);
    if (findings.length) return { action: "look", stream, findings };
  }

  // 1. An open stream without a working editor continues with its best task.
  const open = ledger.listStreams().filter((s) => s.status === "open");
  const candidates: { stream: Stream; task: Task }[] = [];
  for (const stream of open) {
    if (activeEditor(ledger, stream.id)) continue;
    const mine = tasks
      .filter((t) => t.stream_id === stream.id && (t.status === "ready" || t.status === "paused" || (t.status === "running" && !t.owner_agent)))
      // A task a cause in the machine holds comes back only through the hold's re-check (#500).
      .filter((t) => depsDone(ledger, t) && allowed(t) && !taskHold(ledger, t.id))
      // Nor one its worker left until the owner answers (#615).
      .filter((t) => !taskWaitsFor(ledger, t, openQuestions).length)
      .sort(byRank);
    if (mine[0]) candidates.push({ stream, task: mine[0] });
  }
  // Under integration pressure, finishing comes first in any lane: a stream whose PR is open
  // (a fix round) goes before one that has none, after critical work (#319). Otherwise the order
  // is taskOrder's: critical, then interrupted work, in both cases.
  const finishing = (c: { stream: Stream }) => (pressure.on && savedPr(ledger, c.stream.id) ? 0 : 1);
  const crit = (c: { task: Task }) => (c.task.severity === "critical" ? 0 : 1);
  candidates.sort((a, b) => crit(a) - crit(b) || finishing(a) - finishing(b) || byRank(a.task, b.task));
  if (candidates[0]) {
    const { stream, task } = candidates[0];
    return { action: "continue", stream, task, resumed: task.status === "paused", notes: streamNotesPath(orchidDir, stream.id) };
  }

  // 1a. Under integration pressure, a stuck PR with no fix round gets one (finish.ts, #428): the
  // slot the floor keeps for it is used for finishing, never for new work. finishOffer holds the
  // rest: not in Maintenance, and critical work first.
  const finish = finishOffer(ledger, config);
  if (finish) return { action: "finish", stream: finish.stream, pr: finish.pr, kinds: finish.kinds, authorisedBy: finish.authorisedBy };

  // 1b. An idle open stream takes a ready task in its own area (by the files its plan names)
  // before a new stream opens for it (round 3: M2 and M3 waited while the math stream sat idle).
  // Only a stream that holds no work adopts here (the check below and takesNewWork), so tiers and
  // #317 classes never mix by area: low-risk work doesn't join a high-risk stream (#339 P9).
  for (const stream of open) {
    const area = streamArea(ledger, stream);
    if (!area.length || activeEditor(ledger, stream.id) || !takesNewWork(ledger, stream)) continue;
    if (tasks.some((t) => t.stream_id === stream.id && t.status !== "done" && t.status !== "dropped")) continue;
    const mine = unstreamedReady(ledger)
      .filter((t) => allowed(t) && planFiles(t).some((f) => ownsPath(area, f)) && !blockedBy(ledger, t, pressure))
      .sort(byRank);
    if (mine[0]) return { action: "continue", stream, task: mine[0], resumed: false, notes: streamNotesPath(orchidDir, stream.id), adopt: true };
  }

  // 2. Otherwise open a stream for the best ready task that has a slot in its lane. The upkeep
  // share is shown by `orchid next`, never used to reorder (#140).
  const ready = unstreamedReady(ledger).filter(allowed).sort(byRank);
  const refusals: string[] = [];
  for (const task of ready) {
    const same = sameFileStream(ledger, task);
    if (same) return { action: "queue", task, ...same };
    const critical = task.severity === "critical";
    const lane = critical ? "fix" : task.lane;
    const check = canOpen(ledger, config, lane, { critical, root, task: [task], pressure });
    if (check.ok) return { action: "open", lane, task, suggestedName: suggestName(ledger, task), critical };
    refusals.push(`${lane}: ${(check.reason ?? "no slot").replace(/\.$/, "")}`);
  }

  // 3. Nothing can start, but a planned task can be made ready: plan it while slots are busy.
  const plannable = tasks.filter((t) => t.status === "planned" && depsDone(ledger, t) && allowed(t)).sort(byRank);
  if (plannable[0]) {
    const plan = path.join(orchidDir, "plans", `${plannable[0].id}.md`);
    return {
      action: "plan",
      task: plannable[0],
      plan,
      exists: existsSync(plan),
      waiting: refusals.length ? `ready work is waiting for a slot (${[...new Set(refusals)].join("; ")})` : undefined,
    };
  }

  // 4. Roadmap sections nobody has turned into tasks yet (not when the roadmap is done: a new
  // section resumes work first, in src/streams/roadmap-done.ts).
  if (root && !fixOnly) {
    const file = roadmapPath(root, config);
    let text: string | undefined;
    try {
      text = readText(file);
    } catch {
      text = undefined;
    }
    const gaps = text && !text.includes(GENERATED_ROADMAP) ? roadmapGaps(text, tasks, config.roadmapTasks) : [];
    if (gaps.length) return { action: "roadmap", sections: gaps, roadmap: file, waiting: refusals.length ? `ready work is waiting for a slot (${[...new Set(refusals)].join("; ")})` : undefined };
  }

  // 5. Nothing to start. Say why.
  if (fixOnly) {
    const held = tasks.filter((t) => !allowed(t) && (t.status === "ready" || t.status === "planned" || t.status === "paused")).length;
    return {
      action: "wait",
      reason: `Orchid is in Maintenance: the roadmap is done, so only reproduced bug and security fixes start${held ? ` (${held} other task(s) wait)` : ""}. New features, planning from roadmap gaps and upkeep wait until a new ROADMAP task is merged or ${idleLiftText(undefined, config.hookCommand)}.`,
    };
  }
  const busy = open.filter((s) => activeEditor(ledger, s.id)).map((s) => s.id);
  const inbox = tasks.filter((t) => t.status === "inbox").length;
  const planned = tasks.filter((t) => t.status === "planned").length;
  const parts: string[] = [];
  if (refusals.length) parts.push(`ready work is waiting for a slot (${[...new Set(refusals)].join("; ")})`);
  if (busy.length) parts.push(`streams with an editor at work: ${busy.join(", ")}`);
  // Held by a cause in the machine (#500): shown with the cause, never offered as resumable.
  for (const t of tasks) {
    const hold = taskHold(ledger, t.id);
    if (hold) parts.push(`${t.id} is ${heldLabel(hold, config.hookCommand)}`);
  }
  if (planned) parts.push(`${planned} planned task(s) wait for the tasks they depend on`);
  for (const line of pressureLines(pressure)) parts.push(line.replace(/\.$/, ""));
  if (inbox) parts.push(`${inbox} inbox item(s) wait for the owner to promote them`);
  // What is under way, with what each waits for: never "done" while something is (#490).
  const asked = tasksWithOpenQuestion(openQuestions, (a) => ledger.getAgent(a)?.task_id);
  for (const t of tasks) {
    if (taskHold(ledger, t.id) || (t.stream_id && busy.includes(t.stream_id) && t.status !== "blocked" && t.status !== "verifying")) continue;
    const waits = taskWaitsFor(ledger, t, openQuestions).map((q) => q.id);
    if (waits.length) parts.push(`${t.id} waits for the owner's answer to ${questionRefs(waits)}`);
    else if (t.status === "verifying") parts.push(`${t.id} is built and being checked: record its self-check, then \`${config.hookCommand} task done ${t.id}\``);
    else if (t.status === "blocked") parts.push(`${t.id} is blocked${asked.has(t.id) ? " until the owner answers its question" : `: once what stopped it is gone, \`${config.hookCommand} task update ${t.id} --status ready\``}`);
    else if (t.status === "running" || t.status === "paused") parts.push(`${t.id} is ${t.status}`);
    else if (t.status === "ready" && !ready.includes(t)) parts.push(`${t.id} is ready${depsDone(ledger, t) ? "" : " and waits for the tasks it depends on"}`);
  }
  const local = !!root && landsLocally(root, config);
  for (const s of ledger.listStreams()) {
    if (!awaitingMerge(ledger, s) || !ledger.streamTasks(s.id).some((t) => t.status === "done") || isSpikeStream(ledger, s)) continue;
    const review = local ? reviewHold(ledger, s.id, config) : undefined;
    if (review) {
      parts.push(`stream ${s.id} is built, and ${review.why}`);
      continue;
    }
    parts.push(`stream ${s.id} is finished and waits to be merged${local ? ": the owner says yes with ✅ in Discord or `orchid stream merge " + s.id + "` in their terminal, and Orchid merges it" : ""}`);
  }
  for (const t of tasks) {
    const q = closeQuestion(ledger, t);
    if (q?.status === "open") parts.push(`${t.id} failed its check and waits for the owner's answer to question #${q.id}`);
  }
  for (const t of awaitingVerification(ledger)) parts.push(`${t.id} landed and waits for its verifier`);
  for (const r of pendingBlindReviews(ledger)) {
    const waits = reviewWaitsFor(ledger, r, openQuestions).map((q) => q.id);
    parts.push(`stream ${r.stream} waits for its blind review${waits.length ? `, which waits for the owner's answer to ${questionRefs(waits)}` : ""}`);
  }
  // Inbox items are the owner's to promote, not open work: alone, they do not hold "done" back (#621).
  const inboxOnly = !!inbox && parts.length === 1;
  if (parts.length && !(inboxOnly && tasks.some((t) => t.status === "done"))) return { action: "wait", reason: parts.join(". ") + "." };
  if (tasks.some((t) => t.status === "done")) return { action: "wait", reason: inboxOnly ? `${ROADMAP_MAY_BE_DONE} ${parts[0]}.` : ROADMAP_MAY_BE_DONE };
  const questions = openQuestions.map((q) => `#${q.id}`);
  return {
    action: "wait",
    reason: questions.length ? `No work is planned yet. It waits for the owner's answer to question${questions.length === 1 ? "" : "s"} ${questions.join(", ")}.` : "No work is planned yet, and no question is open. Ask the owner what they want built.",
  };
}

/** The approved work that waits while nothing is running: what `orchid next` would offer, as a task or a stream. The caller knows the orchestrator is idle. */
export function idleWork(ledger: Ledger, config: OrchidConfig, orchidDir: string, root: string): { task: Task } | { stream: Stream } | undefined {
  const next = nextWork(ledger, config, orchidDir, root);
  if (next.action === "finish" || next.action === "look") return { stream: next.stream };
  // A plan while ready work waits for a slot or usage pacing, or one that waits for the owner's yes, is no idle work.
  if (!("task" in next) || (next.action === "plan" && next.waiting)) return undefined;
  return tasksWithOpenQuestion(ledger.listQuestions("open"), (a) => ledger.getAgent(a)?.task_id).has(next.task.id) ? undefined : { task: next.task };
}

/** Does `file` (relative, forward slashes) fall in one of the stream's owned path globs? */
export function ownsPath(patterns: string[], file: string): boolean {
  return pathMatcher(patterns)(file);
}

/** ownsPath for many files: the globs are compiled once. */
export function pathMatcher(patterns: string[]): (file: string) => boolean {
  const compiled = patterns.map(globToRegExp);
  return (file) => compiled.some((re) => re.test(file));
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      // `**/` spans whole folders only: `**/generated/**` does not match `src/regenerated/`.
      // A trailing `**/` is a plain `**`: it covers everything under it.
      const slash = glob[i + 1] === "/";
      if (slash) i++;
      re += slash && i + 1 < glob.length ? "(?:.*/)?" : ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A bare folder name or a trailing slash covers everything under it.
  if (!/[*?]/.test(glob)) re = glob.endsWith("/") ? `${re}.*` : `${re}(/.*)?`;
  return new RegExp(`^${re}$`);
}
