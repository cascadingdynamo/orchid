import { readFileSync } from "node:fs";
import path from "node:path";
import { enterIdle, fixesAllowed, idleState, isFixWork, leaveIdle, ROADMAP_DONE } from "../actors/index.js";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { GENERATED_ROADMAP, roadmapGaps } from "../ledger/plans.js";
import { nextWork, ROADMAP_MAY_BE_DONE } from "./next.js";

/**
 * When the roadmap is done, Orchid stops by itself (#130). No new mechanism: it enters Idle as
 * the `roadmap done` variant (src/actors/idle.ts), which lets fixes through. Nothing runs on a
 * timer for it: this check runs where Orchid already looks (`orchid next`, the issue sync pass,
 * the daemon's start), so entering and resuming are noticed on the next event.
 *
 * Enters when `nextWork` reaches "the roadmap may be done", no stream or task is open, and the
 * forge confirms every ROADMAP task's issue is closed. A forge it can't reach means it doesn't
 * enter, and says so once. Leaves when a new ROADMAP task (or an untasked roadmap section)
 * appears; the owner's resume is the ordinary `orchid idle off` or Discord's Resume.
 */

/** Read one issue's state from the forge; throws when the forge can't be reached. */
export type IssueLookup = (n: number) => Promise<{ state: "open" | "closed" } | undefined>;

export interface RoadmapDoneResult {
  /** Idle changed here: entered as roadmap done, or left for a new ROADMAP task. */
  changed?: "entered" | "left";
  /** A line for the owner, once: why Orchid could not confirm the roadmap is done. */
  say?: string;
}

/** The roadmap's set of tasks when Orchid entered; after the owner resumes, the same set does not re-enter. */
const FIRED_KEY = "idle.roadmapDone.fired";
/** Set once the owner was told the forge could not confirm, so it is said once. */
const UNCONFIRMED_KEY = "idle.roadmapDone.unconfirmed";

/**
 * ROADMAP tasks: tasks of a roadmap phase or section, the set the roadmap view renders, less fix
 * work (a fix filed under a milestone is not new roadmap work, and must not end the roadmap-done Idle).
 */
export function roadmapTasks(ledger: Ledger): Task[] {
  return ledger.listTasks().filter((t) => t.status !== "dropped" && t.status !== "inbox" && (t.milestone || t.roadmap_ref) && !isFixWork(t));
}

function gaps(ledger: Ledger, config: OrchidConfig, root: string | undefined): string[] {
  if (!root) return [];
  let text: string;
  try {
    text = readFileSync(path.resolve(root, config.roadmap), "utf8");
  } catch {
    return [];
  }
  return text.includes(GENERATED_ROADMAP) ? [] : roadmapGaps(text, ledger.listTasks(), config.roadmapTasks);
}

export async function checkRoadmapDone(ledger: Ledger, config: OrchidConfig, orchidDir: string, root: string | undefined, lookup: IssueLookup | undefined, now = new Date()): Promise<RoadmapDoneResult> {
  const idle = idleState(ledger);
  // The owner's Idle (or idle.after) is theirs to end; this only manages its own variant.
  if (idle && idle.by !== ROADMAP_DONE) return {};
  const tasks = roadmapTasks(ledger);

  if (fixesAllowed(ledger)) {
    const fresh = tasks.find((t) => t.status !== "done");
    const section = fresh ? undefined : gaps(ledger, config, root)[0];
    if (!fresh && !section) return {};
    leaveIdle(ledger, fresh ? `a new ROADMAP task (${fresh.id})` : `a new ROADMAP section (${section})`);
    return { changed: "left" };
  }

  const next = nextWork(ledger, config, orchidDir, root);
  if (next.action !== "wait" || next.reason !== ROADMAP_MAY_BE_DONE) return {};
  if (ledger.listStreams().some((s) => s.status === "open" || s.status === "review")) return {};
  if (ledger.listTasks().some((t) => t.status !== "done" && t.status !== "dropped")) return {};
  const signature = tasks
    .map((t) => t.id)
    .sort()
    .join(",");
  if (ledger.getSetting(FIRED_KEY) === signature) return {};

  const withIssue = tasks.filter((t) => t.issue !== null);
  let problem: string | undefined;
  if (withIssue.length && !lookup) problem = "no forge is set up for this project";
  for (const t of lookup ? withIssue : []) {
    let issue: { state: "open" | "closed" } | undefined;
    try {
      issue = await lookup!(t.issue!);
    } catch (err) {
      problem = (err as Error).message.split("\n")[0];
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
  return enterIdle(ledger, ROADMAP_DONE, now) ? { changed: "entered" } : {};
}

/** The terminal's line for the roadmap-done Idle: on entering, and at each start while it lasts. */
export function roadmapDoneLine(cmd = "orchid"): string {
  return `The roadmap is done: every ROADMAP task's issue is closed, so Orchid is idle (roadmap done). Bug and security fixes still run and open PRs still land; new features wait. A new ROADMAP task or \`${cmd} idle off\` resumes work.`;
}
