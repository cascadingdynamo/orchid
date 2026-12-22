import { vi } from "vitest";
import { enterIdle, leaveIdle } from "../../src/actors/index.js";
import { forgetSession, recordSession } from "../../src/authority/session-record.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { Agent, Ledger } from "../../src/ledger/ledger.js";
import { bindReviewer } from "../../src/streams/blind-review.js";
import { noteBuilt } from "../../src/streams/local-land.js";
import { awaitingMerge } from "../../src/streams/next.js";
import { clearUnread, noteUnread, reviewHold } from "../../src/streams/task-review.js";
import { bindChecker } from "../../src/streams/verify.js";
import { noteToolCall } from "../../src/streams/worker-status.js";

/**
 * Random histories of one stream's tasks and reviewers (#710), written to a real ledger as Orchid writes
 * them. Beside it the world keeps its own notes, and `must` judges by those alone: it is written from the
 * invariants (docs/decisions/2026-12-22-a-task-review-holds-the-merge-offer.md), never from reviewHold.
 */

const STALL = DEFAULT_CONFIG.stallMinutes * 60_000;
const sha = (n: number) => n.toString(16).padStart(8, "0").padEnd(40, "c");

/** The same numbers for the same seed (mulberry32). */
function random(seed: number): () => number {
  let a = seed * 0x9e3779b1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Task {
  id: string;
  finished: boolean;
  /** When its last round of work began. */
  round: number;
  /** The commit it was last called done at: commits are numbered along the one branch. */
  own: number;
  /** Its done move is still to be read by the orchestrator: how its worker ended, and whether that was told. */
  unread?: { how: "ok" | "hang" | "crash"; session: string; told: boolean; lastSign: number };
}

interface Reviewer {
  id: string;
  /** The one task it was registered for; none for the whole stream. */
  of?: string;
  registered: number;
  began?: number;
  state: "queued" | "open" | "ended" | "given up";
  lastSign: number;
  /** The tasks that were finished when its session began, and those finished at any time while it was open. */
  finished: Set<string>;
  met: Set<string>;
  /** Those finished while its session slept: resumed, it counts as having been there. */
  slept: Set<string>;
  session?: string;
}

interface Verdict {
  task: string;
  by?: string;
  clean: boolean;
  at: number;
  began: number;
  commit: number;
}

export interface Fault {
  seed: number;
  invariant: string;
  what: string;
}

export function play(ledger: Ledger, seed: number, steps = 24): Fault[] {
  const rand = random(seed);
  const pick = <T>(of: readonly T[]): T => of[Math.floor(rand() * of.length)]!;
  const chance = (p: number) => rand() < p;
  const stream = "web";
  const faults: Fault[] = [];
  const story: string[] = [];
  const fault = (invariant: string, what: string) => faults.push({ seed, invariant, what: `${what}\n  ${story.join("\n  ")}` });
  let clock = 0;
  let head = 1;
  let built = 0;
  let serial = 0;
  const log = (what: string) => {
    clock++;
    story.push(`${clock}. ${what}`);
  };

  ledger.addStream({ id: stream, display_name: stream, lane: "feature" });
  const tasks: Task[] = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) => ({ id: `T${i + 1}`, finished: false, round: 0, own: 0 }));
  for (const t of tasks) ledger.addTask({ id: t.id, title: t.id, status: "ready", stream_id: stream });
  const reviewers: Reviewer[] = [];
  const verdicts: Verdict[] = [];
  let working: { task: Task; session: string; agent: string } | undefined;

  // Reviewers of other work, open and silent throughout: a verifier, a blind reviewer, one of another task.
  const other = (id: string, task: string | undefined, bind: (id: string) => void) => {
    ledger.registerAgent({ id, role: "worker", kind: "reviewer", stream_id: stream, task_id: task, worktree_path: `/checks/${id}` });
    bind(id);
    ledger.updateAgent(id, { status: "running", session_id: `s-${id}` });
  };
  other("w-verify", "T1", (id) => bindChecker(ledger, id, "T1", "verify"));
  other("w-blind", undefined, (id) => bindReviewer(ledger, id, stream));
  other("w-else", "X1", () => {});

  // ---- what happens ---------------------------------------------------------

  const advance = (minutes: number) => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    log(`${minutes} minutes pass`);
  };
  const startWork = (t: Task) => {
    log(`a worker takes ${t.id}`);
    if (t.finished) ledger.updateTask(t.id, { status: "ready" });
    ledger.updateTask(t.id, { status: "running" });
    Object.assign(t, { finished: false, round: clock, unread: undefined });
    const agent = `w-impl-${++serial}`;
    ledger.registerAgent({ id: agent, role: "worker", task_id: t.id, stream_id: stream, status: "running", session_id: `s-${agent}` });
    recordSession(ledger, { session: `s-${agent}`, role: "worker", agent });
    working = { task: t, session: `s-${agent}`, agent };
  };
  const finishWork = (how: "ok" | "hang" | "crash") => {
    const { task: t, session, agent } = working!;
    working = undefined;
    if (chance(0.8)) head++;
    log(`${agent} calls ${t.id} done at ${head}, then ${how === "ok" ? "ends" : how === "hang" ? "hangs before its last message" : "crashes before it reports"}`);
    if (chance(0.5)) ledger.updateTask(t.id, { status: "verifying" });
    noteBuilt(ledger, stream, sha(head), t.id);
    noteUnread(ledger, t.id, session);
    ledger.updateTask(t.id, { status: "done" });
    ledger.updateAgent(agent, { status: how === "crash" ? "failed" : "done" });
    if (how !== "hang") forgetSession(ledger, session);
    built = head;
    Object.assign(t, { finished: true, own: head, unread: { how, session, told: how !== "crash", lastSign: Date.now() } });
    for (const r of reviewers) if (r.state === "open" || r.state === "ended") (r.state === "open" ? r.met : r.slept).add(t.id);
  };
  /** The heal tick, which tells the orchestrator of a worker that failed. */
  const heal = () => {
    log("a heal tick");
    ledger.setSetting("heal.lastEvent", String(ledger.lastEventId()));
    for (const t of tasks) if (t.unread) t.unread.told = true;
  };
  const turnEnds = () => {
    log("a turn of the orchestrator ends with nothing left to read");
    clearUnread(ledger);
    for (const t of tasks) if (t.unread?.told && t.unread.how !== "hang") t.unread = undefined;
  };
  const register = (of?: string): Reviewer => {
    const id = `w-rev-${++serial}`;
    log(`${id} is registered for ${of ?? "the stream"}`);
    ledger.registerAgent({ id, role: "worker", kind: "reviewer", stream_id: stream, task_id: of });
    const r: Reviewer = { id, of, registered: clock, state: "queued", lastSign: Date.now(), finished: new Set(), met: new Set(), slept: new Set() };
    reviewers.push(r);
    return r;
  };
  const begin = (r: Reviewer) => {
    log(`${r.id}'s session begins`);
    const session = `s-${r.id}-${clock}`;
    ledger.updateAgent(r.id, { status: "running", session_id: session });
    recordSession(ledger, { session, role: "worker", agent: r.id });
    const now = tasks.filter((t) => t.finished).map((t) => t.id);
    Object.assign(r, { state: "open", began: clock, session, lastSign: Date.now(), finished: new Set(now), met: new Set(now), slept: new Set() });
  };
  /** Its row runs again in the session it had, as when a subagent is resumed: it saw no more than it had, so `began` stays. */
  const wake = (r: Reviewer) => {
    log(`${r.id} runs again, the same session`);
    ledger.updateAgent(r.id, { status: "running" });
    recordSession(ledger, { session: r.session!, role: "worker", agent: r.id });
    Object.assign(r, { state: "open", lastSign: Date.now() });
    for (const t of tasks) if (t.finished) [r.finished, r.met].forEach((s) => s.add(t.id));
    for (const id of r.slept) r.met.add(id);
  };
  const say = (r: Reviewer, t: Task, clean: boolean) => {
    log(`${r.id} says ${clean ? "clean" : "issues"} of ${t.id} at ${head}`);
    noteToolCall(ledger, r.id, "Bash", { command: "orchid task review" });
    ledger.logEvent("task.reviewed", { task: t.id, verdict: clean ? "clean" : "issues", commit: sha(head) }, r.id);
    r.lastSign = Date.now();
    verdicts.push({ task: t.id, by: r.id, clean, at: clock, began: r.began!, commit: head });
  };
  const byPerson = (t: Task, clean: boolean) => {
    log(`the owner says ${clean ? "clean" : "issues"} of ${t.id} at ${head}`);
    ledger.logEvent("task.reviewed", { task: t.id, verdict: clean ? "clean" : "issues", commit: sha(head) }, "reviewer");
    verdicts.push({ task: t.id, clean, at: clock, began: clock, commit: head });
  };
  const end = (r: Reviewer, status: Agent["status"]) => {
    log(`${r.id} is ${status}`);
    ledger.updateAgent(r.id, { status });
    if (r.session) forgetSession(ledger, r.session);
    r.state = r.state === "queued" ? "given up" : "ended";
  };

  // ---- what must hold, by the notes above -----------------------------------

  const covers = (r: Reviewer, t: Task) => !r.of || r.of === t.id;
  const own = (r: Reviewer, t: Task) => verdicts.some((v) => v.by === r.id && v.task === t.id && v.at > (r.began ?? r.registered));
  /** Passed by a reviewer that began after `since`, at a commit that has the task's work and would land. */
  const passed = (t: Task, since: number) => verdicts.some((v) => v.task === t.id && v.clean && v.began > since && v.commit >= t.own && v.commit <= built);
  const left = (r: Reviewer, t: Task) => {
    if (r.state === "open" || r.state === "given up" || !covers(r, t) || own(r, t)) return false;
    // It ended with a word on another task, and this one had a review before it began.
    const spoke = r.state === "ended" && !r.of && tasks.some((x) => own(r, x));
    return !(spoke && verdicts.some((v) => v.task === t.id && v.at < r.began!));
  };
  const must = (): string | undefined => {
    for (const r of reviewers) if (r.state === "open" && tasks.some((t) => covers(r, t) && !own(r, t))) return `I1 ${r.id} is open and owes a verdict`;
    for (const t of tasks) {
      const said = verdicts.filter((v) => v.task === t.id);
      if (said.some((v) => !v.clean && !passed(t, v.at))) return `I2 a request for changes stands on ${t.id}`;
      if (said.length && !passed(t, t.round)) return `I3 no review of ${t.id}'s last round passed it`;
      for (const r of reviewers) if (left(r, t) && (r.state === "queued" || r.finished.has(t.id)) && !passed(t, r.began ?? r.registered)) return `I4 ${r.id} left no verdict on ${t.id}`;
      const u = t.unread;
      if (u && !said.length && !reviewers.some((r) => left(r, t) && (r.state === "queued" || r.met.has(t.id))) && (u.how === "ok" || Date.now() - u.lastSign < STALL)) return `I6 the result of ${t.id} is not read`;
    }
    return undefined;
  };
  /** What may hold besides: a reviewer that began early, still open when the task was finished, may have been its review. */
  const may = () => tasks.some((t) => reviewers.some((r) => left(r, t) && r.met.has(t.id) && !passed(t, r.began!)));

  const ask = () => (awaitingMerge(ledger, ledger.getStream(stream)!) ? reviewHold(ledger, stream, DEFAULT_CONFIG) : undefined);
  const check = () => {
    if (!awaitingMerge(ledger, ledger.getStream(stream)!)) return;
    const hold = ask();
    const why = must();
    if (!hold && why) fault(why.slice(0, 2), `offered, but ${why}`);
    if (hold && !why && !may()) fault("over-hold", `held for nothing: ${hold.why}`);
  };

  // ---- I5: do literally what the hold says, until the offer is back ---------

  const follow = () => {
    for (let step = 6 * (tasks.length + reviewers.length + 1); step; step--) {
      const hold = ask();
      check();
      if (faults.length || !hold) return;
      const ends = /`orchid agent update (\S+) --status (\w+)`/.exec(hold.why);
      const back = /`orchid task update (\S+) --status ready`/.exec(hold.why);
      const person = /`orchid task review (\S+) --verdict clean`/.exec(hold.why);
      if (ends) {
        const r = reviewers.find((x) => x.id === ends[1])!;
        // What the row says and what ends the session are two things: only an abandoned row is closed (WorkerPool.stopAbandoned).
        if (ends[2] === "abandoned") end(r, "abandoned");
        else ledger.updateAgent(r.id, { status: ends[2] as Agent["status"] });
      } else if (hold.why.includes("orchid idle off")) {
        if (person && chance(0.5)) byPerson(tasks.find((t) => t.id === person[1])!, true);
        else {
          log("the owner lifts Idle");
          leaveIdle(ledger, "owner");
        }
      } else if (hold.next === "redo" && back) {
        startWork(tasks.find((t) => t.id === back[1])!);
        finishWork("ok");
        turnEnds();
      } else if (hold.next === "review") {
        const r = register(chance(0.3) ? undefined : hold.task);
        begin(r);
        for (const t of tasks) if (covers(r, t)) say(r, t, true);
        end(r, "done");
      } else if (reviewers.some((r) => r.state === "open" && Date.now() - r.lastSign < STALL && tasks.some((t) => covers(r, t) && !own(r, t)))) advance(25);
      else if (tasks.some((t) => t.unread && (t.unread.how === "ok" || Date.now() - t.unread.lastSign < STALL))) {
        heal();
        turnEnds();
        if (ask()) advance(25);
      } else return fault("I5", `held with nobody at work and no way out: ${hold.why}`);
    }
    fault("I5", `still held after doing all it said: ${ask()?.why}`);
  };

  // ---- the history ----------------------------------------------------------

  for (let i = 0; i < steps && !faults.length; i++) {
    const unfinished = tasks.filter((t) => !t.finished);
    const open = reviewers.filter((r) => r.state === "open");
    const moves: (() => void)[] = [() => advance(pick([1, 8, 25])), heal, turnEnds, turnEnds];
    if (working) moves.push(...Array(4).fill(() => finishWork(pick(["ok", "ok", "hang", "crash"]))));
    else if (unfinished.length) moves.push(...Array(4).fill(() => startWork(pick(unfinished))));
    else moves.push(() => startWork(pick(tasks)));
    if (reviewers.length < 3) moves.push(...Array(2).fill(() => register(chance(0.4) ? undefined : pick(tasks).id)));
    for (const r of reviewers) if (r.state === "queued") moves.push(() => begin(r), () => begin(r), () => end(r, "abandoned"));
    for (const r of reviewers) if (r.state === "ended" && chance(0.1)) moves.push(() => begin(r), () => wake(r));
    for (const r of open) {
      const t = pick(tasks.filter((x) => covers(r, x)));
      moves.push(...Array(3).fill(() => say(r, t, chance(0.7))), () => end(r, "done"), () => end(r, pick(["failed", "stalled", "paused", "abandoned"] as const)));
      moves.push(() => (log(`${r.id} makes a tool call`), noteToolCall(ledger, r.id, "Read", {}), (r.lastSign = Date.now())));
      // Its own word that it is done, its session still open: it ended nothing.
      if (chance(0.3)) moves.push(() => (log(`${r.id}'s row says done, its session open`), ledger.updateAgent(r.id, { status: "done" }), (r.lastSign = Date.now())));
    }
    if (chance(0.1)) moves.push(() => (head++, log(`someone commits ${head}`)));
    if (chance(0.1) && verdicts.length) moves.push(() => byPerson(pick(tasks), chance(0.7)));
    if (chance(0.05)) moves.push(() => (log("Idle"), enterIdle(ledger, "owner")));
    pick(moves)();
    check();
  }
  if (faults.length) return faults;
  while (working || tasks.some((t) => !t.finished)) {
    if (!working) startWork(tasks.find((t) => !t.finished)!);
    finishWork("ok");
  }
  follow();
  return faults;
}
