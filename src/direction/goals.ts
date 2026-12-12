import type { Ledger } from "../ledger/ledger.js";
import { getPurpose, shortPurpose } from "./purpose.js";
import { sentence } from "../text/sentence.js";

/**
 * Release goals (#85; owner, 2026-12-05: Orchid "worked on the wrong things"). A goal is a
 * milestone the owner has said the work is for: the roadmap phase or release a task names with
 * --milestone. Only the owner sets or drops one. An agent's attempt becomes an owner-action
 * question whose button sets it, so the recommended answer is one tap and the agent never writes
 * the goal itself. Each goal keeps who set it and when, and every change is an event with its actor.
 *
 * Goals live in the kv table (`goal:<key>`), like a task's kind, so this needs no migration.
 */

/** Where work goes that serves no goal yet, and supervisor-generated work: parked until the owner promotes it. */
export const NEXT_RELEASE = "Next release";

export interface Goal {
  name: string;
  text: string | null;
  /** How it serves the project's purpose, in a line. */
  serves_purpose?: string | null;
  set_by: string;
  set_at: string;
}

const PREFIX = "goal:";

/** Goals compare without case, spacing or a trailing done mark, as roadmap headings do. */
export const goalKey = (name: string) =>
  name
    .replace(/\s*✅\s*$/u, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

export function listGoals(ledger: Ledger): Goal[] {
  const rows = ledger.settingsWithPrefix(PREFIX);
  return rows.map((r) => JSON.parse(r.value) as Goal);
}

/** The ledger setting a goal is kept under: `goal:<goalKey>`. */
export const goalSetting = (name: string) => PREFIX + goalKey(name);

export function getGoal(ledger: Ledger, name: string): Goal | undefined {
  const raw = ledger.getSetting(goalSetting(name));
  return raw ? (JSON.parse(raw) as Goal) : undefined;
}

export interface Who {
  owner: boolean;
  actor: string;
}

export type GoalOutcome = { set: true; goal: Goal; message: string } | { set: false; question: number; message: string };

export interface GoalInput {
  text?: string;
  /** How the goal serves the purpose. Required once a purpose is set. */
  servesPurpose?: string;
}

/** The owner action an agent's proposal runs when the owner presses its button. */
export function goalCommand(name: string, input: GoalInput = {}): string {
  const clean = (s: string) => s.replace(/["`$\\;&|<>]/g, "'");
  return `goal set "${clean(name)}"${input.text ? ` --text "${clean(input.text)}"` : ""}${input.servesPurpose ? ` --serves-purpose "${clean(input.servesPurpose)}"` : ""}`;
}

/**
 * Set (or change) a goal. The owner's applies at once; an agent's becomes a question with the
 * recommended answer as its button, which is also how Orchid proposes the next release goal.
 * Once a purpose is set, a goal says how it serves it.
 */
export function setGoal(ledger: Ledger, name: string, input: GoalInput, who: Who): GoalOutcome {
  const text = input.text;
  const key = goalKey(name);
  if (!key) throw new Error("A goal needs a name: the milestone or release the work is for.");
  if (key === goalKey(NEXT_RELEASE)) throw new Error(`"${NEXT_RELEASE}" is where unpromoted work waits; it cannot be a goal.`);
  const purpose = getPurpose(ledger);
  if (purpose && !input.servesPurpose?.trim()) throw new Error(`Say how ${name.trim()} serves the purpose ("${shortPurpose(purpose)}"): --serves-purpose "<one line>".`);
  if (!who.owner) {
    const before = getGoal(ledger, name);
    const q = ledger.askQuestion({
      agent_id: who.actor,
      kind: "action",
      run: goalCommand(name, input),
      subject: `goal:${key}`,
      text: `${sentence(`${before ? `Change the release goal "${before.name}"` : `Make "${name.trim()}" a release goal`}${text ? `: ${text}` : ""}`, "?")}${input.servesPurpose ? ` It serves the purpose by: ${sentence(input.servesPurpose)}` : ""} Work that serves it can then start; until then it waits in ${NEXT_RELEASE}.`,
      unblocks: `work for ${name.trim()}`,
      recommend: "run",
      why: "An agent proposed it as the goal its work serves; you can change or drop it later.",
    });
    ledger.logEvent("goal.proposed", { name: name.trim(), text: text ?? null, serves_purpose: input.servesPurpose ?? null, question: q.id }, who.actor);
    return { set: false, question: q.id, message: `Only the owner sets release goals. Asked them (question #${q.id}); work for it waits in ${NEXT_RELEASE} until then.` };
  }
  const goal: Goal = { name: name.trim().replace(/\s*✅\s*$/u, ""), text: text?.trim() || null, serves_purpose: input.servesPurpose?.trim() || null, set_by: who.actor, set_at: new Date().toISOString() };
  const before = getGoal(ledger, name);
  ledger.setSetting(PREFIX + key, JSON.stringify(goal));
  ledger.logEvent("goal.set", { name: goal.name, text: goal.text, serves_purpose: goal.serves_purpose, before: before ?? null }, who.actor);
  return { set: true, goal, message: `${before ? "Changed" : "Set"} release goal ${goal.name}.` };
}

/** Drop a goal: owner only. Tasks that served it keep their record; new work for it waits in Next release. */
export function dropGoal(ledger: Ledger, name: string, who: Who): string {
  if (!who.owner) throw new Error("Only the owner drops release goals.");
  const goal = getGoal(ledger, name);
  if (!goal) throw new Error(`No release goal ${name}. Goals: ${listGoals(ledger).map((g) => g.name).join(", ") || "none yet"}.`);
  ledger.setSetting(PREFIX + goalKey(name), undefined);
  ledger.logEvent("goal.dropped", { name: goal.name }, who.actor);
  return `Dropped release goal ${goal.name}.`;
}
