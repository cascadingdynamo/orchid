import { existsSync } from "node:fs";
import path from "node:path";
import { enterIdle, fixesAllowed, HOURS, idleState, leaveIdleOf, maintenanceKeeps, ROADMAP_DONE } from "../actors/index.js";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { GENERATED_ROADMAP, roadmapGaps } from "../ledger/plans.js";
import { roadmapRefs } from "../ledger/context.js";
import { pendingBlindReviews } from "./blind-review.js";
import { awaitingVerification, closeQuestion } from "./verify.js";
import { isYes } from "../ledger/answers.js";
import { objectiveOf } from "./checklist.js";
import { workState } from "./work-state.js";
import { nextWork, ROADMAP_MAY_BE_DONE } from "./next.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { roadmapPath } from "../authority/owner-files.js";
import { ownerAnswered } from "../authority/tags.js";
import { awaitedIntents, getIntent } from "../direction/intent.js";
import { listGoals } from "../direction/goals.js";
import { OwnerQueue } from "../discord/owner-queue.js";
import { listPieces } from "../direction/plan-pieces.js";
import { taskServes } from "../direction/serves.js";

/**
 * When the roadmap is done, Orchid stops by itself (#130). No new mechanism: it enters Idle as
 * the `roadmap done` variant (src/actors/idle.ts), which lets fixes through. Nothing runs on a
 * timer of its own: the daemon checks at the end of each issue sync pass, and on its minute tick
 * where no sync runs (no forge, #608). Never `orchid next`: agents run that, and only Orchid itself
 * turns Idle on or off.
 *
 * Enters when the project has a ROADMAP file and at least one ROADMAP task, or else when the owner
 * asked for work on its own (a request, #621) and no plan from their setup answers is on its way
 * (no roadmap and no request means nothing was planned, not that it is done), `nextWork` reaches "the roadmap may be done", no
 * stream or task is open, what landed is reviewed and verified, and the forge confirms every ROADMAP task's issue is closed. A forge it
 * can't reach means it doesn't enter, and says so once. Leaves when other work is queued (a new
 * ROADMAP task, or any task out of the inbox that is not a fix) or a roadmap section has no task;
 * the owner's resume is the ordinary `orchid idle off` or Discord's Resume.
 */

/** Read one issue's state from the forge; throws when the forge can't be reached. */
export type IssueLookup = (n: number) => Promise<{ state: "open" | "closed" } | undefined>;

export interface RoadmapDoneResult {
  /** Idle changed here: entered as roadmap done, or left for a new ROADMAP task. */
  changed?: "entered" | "left";
  /** A line for the owner, once: why Orchid could not confirm the roadmap is done, or that what they asked for is done (#621). */
  say?: string;
}

/** The roadmap's set of tasks when Orchid entered; after the owner resumes, the same set does not re-enter. */
const FIRED_KEY = "idle.roadmapDone.fired";
/** Set once the owner was told the forge could not confirm, so it is said once. */
const UNCONFIRMED_KEY = "idle.roadmapDone.unconfirmed";

/**
 * ROADMAP tasks: tasks of a roadmap phase or section, the set the roadmap view renders, less the
 * work Maintenance keeps (maintenanceKeeps, the rule its gates start by: a fix filed under a milestone is not new roadmap work, and must not end the roadmap-done Idle).
 */
export function roadmapTasks(ledger: Ledger): Task[] {
  return ledger.listTasks().filter((t) => t.status !== "dropped" && t.status !== "inbox" && (t.milestone || t.roadmap_ref) && !maintenanceKeeps(t));
}

function gaps(ledger: Ledger, config: OrchidConfig, root: string | undefined): string[] {
  if (!root) return [];
  let text: string;
  try {
    text = readText(roadmapPath(root, config));
  } catch {
    return [];
  }
  return text.includes(GENERATED_ROADMAP) ? [] : roadmapGaps(text, roadmapRefs(ledger), config.roadmapTasks);
}

export async function checkRoadmapDone(ledger: Ledger, config: OrchidConfig, orchidDir: string, root: string | undefined, lookup: IssueLookup | undefined, now = new Date()): Promise<RoadmapDoneResult> {
  const idle = idleState(ledger);
  // The owner's Idle (or idle.after) is theirs to end; this only manages its own variant. A
  // working-hours Idle is weaker: roadmap done replaces it (#415), so the schedule cannot hide it.
  if (idle && idle.by !== ROADMAP_DONE && idle.by !== HOURS) return {};
  const tasks = roadmapTasks(ledger);

  if (fixesAllowed(ledger)) {
    // Queued work that is not a fix: a new ROADMAP task, or a task the owner added or promoted.
    const fresh = ledger.listTasks().find((t) => t.status !== "done" && t.status !== "dropped" && t.status !== "inbox" && !maintenanceKeeps(t));
    const section = fresh ? undefined : gaps(ledger, config, root)[0];
    // The owner answered a setup question they had left (#621): Orchid applies it outside Maintenance.
    const plan = fresh || section ? false : answerPending(ledger);
    if (!fresh && !section && !plan) return {};
    // Left for the owner's setup answer: if no task follows it, the same work may settle into Maintenance again.
    if (plan) ledger.setSetting(FIRED_KEY, undefined);
    const what = fresh ? `${fresh.milestone || fresh.roadmap_ref ? "a new ROADMAP task" : "a new task"} (${fresh.id})` : section ? `a new ROADMAP section (${section})` : "the owner's answer about what comes next";
    return leaveIdleOf(ledger, ROADMAP_DONE, what) ? { changed: "left" } : {};
  }

  // No ROADMAP task: an objective the owner asked for on its own (#621) is the planned work, once
  // all of it is done. Nothing asked for and nothing on the roadmap is nothing planned, not done.
  const roadmap = !!root && existsSync(roadmapPath(root, config)) && tasks.length > 0;
  const asked = roadmap ? [] : requestedTasks(ledger);
  // What ends Maintenance, and an answer nothing was planned from yet, hold its start in both modes:
  // one check never undoes the last, and the owner's answer is planned before work settles (no parked answer).
  if (planComing(ledger)) return {};
  if (!roadmap && !asked.length) return {};

  // Through a working-hours Idle: its "wait" says nothing about whether the roadmap is done (#415).
  const next = nextWork(ledger, config, orchidDir, root, { throughHours: true });
  if (next.action !== "wait" || !next.reason.startsWith(ROADMAP_MAY_BE_DONE)) return {};
  if (ledger.listStreams().some((s) => s.status === "open" || s.status === "review")) return {};
  // An owner message not yet delivered, or whose turn is still running, may be new work.
  if (new OwnerQueue(ledger).list().length) return {};
  // Inbox items wait for the owner's promote; they are named in the line, never waited on (#621).
  if (ledger.listTasks().some((t) => t.status !== "done" && t.status !== "dropped" && t.status !== "inbox")) return {};
  const inbox = ledger.listTasks().filter((t) => t.status === "inbox").length;
  // Work that landed is not done until it is checked: in Idle nobody would be started to check it (#608).
  if (awaitingVerification(ledger).length || pendingBlindReviews(ledger).length) return {};
  // The whole request is checked on its objective's root (#620): not done until that check passed on main.
  // A root the owner closed anyway through the close question is settled, with what was left unverified named (#620).
  const roots = asked.filter((t) => objectiveOf(ledger, t)?.root.id === t.id && workState(ledger, t) !== "verified");
  if (roots.some((t) => !isYes(closeQuestion(ledger, t)))) return {};
  const unverified = roots.flatMap((t) => (ledger.listEvents({ kind: "task.verify_failed", limit: 100_000 }).filter((e) => e.payload.task === t.id).at(-1)?.payload.wrong as string[] | undefined) ?? []);
  const signature = (roadmap ? tasks : asked)
    .map((t) => t.id)
    .sort()
    .join(",");
  if (ledger.getSetting(FIRED_KEY) === signature) return {};

  const withIssue = (roadmap ? tasks : asked).filter((t) => t.issue !== null);
  let problem: string | undefined;
  if (withIssue.length && !lookup) problem = "no forge is set up for this project";
  for (const t of lookup ? withIssue : []) {
    let issue: { state: "open" | "closed" } | undefined;
    try {
      issue = await lookup!(t.issue!);
    } catch (err) {
      problem = (err as Error).message.split(LINE_BREAK)[0];
      break;
    }
    // Still open on the forge (or gone): not done yet. The next check sees it again.
    if (issue?.state !== "closed") return {};
  }
  if (problem) {
    if (ledger.getSetting(UNCONFIRMED_KEY) !== undefined) return {};
    ledger.setSetting(UNCONFIRMED_KEY, now.toISOString());
    ledger.logEvent("idle.roadmapDone.unconfirmed", { problem }, "orchid");
    return { say: `The roadmap looks done, but Orchid could not confirm every ROADMAP task's issue is closed (${problem}), so it keeps working as usual.` };
  }
  ledger.setSetting(UNCONFIRMED_KEY, undefined);
  ledger.setSetting(FIRED_KEY, signature);
  if (!enterIdle(ledger, ROADMAP_DONE, now, roadmap ? undefined : { asked: asked.map((t) => t.title), inbox, unverified })) return {};
  return roadmap ? { changed: "entered" } : { changed: "entered", say: requestDoneLine(asked.map((t) => t.title), inbox, unverified) };
}

/**
 * The owner's own objective when there is no ROADMAP task (#621): the tasks that serve their request
 * (a Discord message, an issue, a task they added or promoted), less fix work Maintenance keeps.
 */
function requestedTasks(ledger: Ledger): Task[] {
  return ledger.listTasks().filter((t) => t.status !== "dropped" && t.status !== "inbox" && !maintenanceKeeps(t) && !t.parent && taskServes(ledger, t)?.kind === "request");
}

/**
 * New planned work is on its way: an answer the owner gave about the next release or scope that Orchid
 * has not applied yet, or plan pieces still being drafted or asked. Setup questions the owner left
 * open hold nothing: they are not asked again, and leaving them is not a plan.
 */
function planComing(ledger: Ledger): boolean {
  // An applied answer about the next release with nothing planned from it yet (no goal, no piece, no task
  // since the owner answered): the orchestrator drafts next. It holds Maintenance's start; it never ends
  // Maintenance (a steady state, not news), so the two can't alternate.
  const release = getIntent(ledger, "release");
  const answered = release ? ledger.getQuestion(release.question)?.answered_at ?? release.at : undefined;
  const planned = !!answered && ledger.listTasks().some((t) => t.status !== "dropped" && !maintenanceKeeps(t) && t.created_at >= answered);
  const drafting = !!release && !planned && !listGoals(ledger).length && !listPieces(ledger).length;
  return drafting || answerPending(ledger);
}

/**
 * The owner's say on what comes next is on its way in: a setup answer not applied yet, or plan pieces
 * drafted or asked. It ends Maintenance (Orchid applies it outside Maintenance) and holds its start.
 */
function answerPending(ledger: Ledger): boolean {
  return awaitedIntents(ledger).some(ownerAnswered) || listPieces(ledger).some((p) => p.status === "draft" || p.status === "asked");
}

/** What the owner is told once, when the work they asked for is done and Orchid settles into Maintenance (#621). */
export function requestDoneLine(titles: string[], inbox = 0, unverified: string[] = []): string {
  const named = titles.slice(0, 3).join("; ") + (titles.length > 3 ? `; and ${titles.length - 3} more` : "");
  const how = unverified.length ? `It is merged and reviewed. You closed it anyway with these requirements unverified: ${unverifiedList(unverified)}.` : "It is merged, verified and reviewed.";
  return `What you asked for is done: ${named}. ${how} Orchid is in Maintenance: reproduced bug and security fixes still run. A new request goes to your inbox, and promoting it, or Resume, starts development again.${inboxLine(inbox)}`;
}

/** The requirements a closed-anyway check left, as the owner reads them. */
export const unverifiedList = (wrong: string[]) => wrong.map((w) => `"${w}"`).join("; ");

/** The inbox items still waiting for the owner, said with the completion (#621). */
export const inboxLine = (n: number) => (n ? ` ${n} finding${n === 1 ? "" : "s"} in the inbox wait${n === 1 ? "s" : ""} for you to promote or drop.` : "");

/** The terminal's line for the roadmap-done Idle: on entering, and at each start while it lasts. */
export function roadmapDoneLine(cmd = "orchid"): string {
  return `The roadmap is done: every ROADMAP task's issue is closed, so Orchid is in Maintenance. Reproduced bug and security fixes still run and open PRs still land; new features wait. A new ROADMAP task or \`${cmd} idle off\` resumes development.`;
}
