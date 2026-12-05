import type { Ledger, Task } from "../ledger/ledger.js";
import { goalKey, listGoals, NEXT_RELEASE } from "./goals.js";
import { getPurpose } from "./purpose.js";
import { precision, precisionBadge } from "./record.js";

/**
 * `orchid roadmap`: the direction in one text view. The purpose, each release goal with how it
 * serves the purpose and its progress, then what waits in Next release for the owner.
 *
 * Progress counts a goal's tasks: built (done, its stream not merged yet), landed (done and on
 * main: its stream merged, or it had none) and left (everything not done or dropped).
 */

export interface GoalProgress {
  built: number;
  landed: number;
  left: number;
}

export function goalProgress(ledger: Ledger, tasks: Task[]): GoalProgress {
  const p: GoalProgress = { built: 0, landed: 0, left: 0 };
  for (const t of tasks) {
    if (t.status === "dropped") continue;
    if (t.status !== "done") p.left++;
    else if (!t.stream_id || ledger.getStream(t.stream_id)?.status === "merged") p.landed++;
    else p.built++;
  }
  return p;
}

const WAITING_SHOWN = 10;

export function roadmapView(ledger: Ledger): string {
  const tasks = ledger.listTasks();
  const purpose = getPurpose(ledger);
  const out: string[] = [];
  if (purpose) {
    out.push(`Purpose: ${purpose.sentence} (set by ${purpose.set_by}, ${purpose.set_at.slice(0, 10)})`);
    if (purpose.test) out.push(`  Test: ${purpose.test}`);
  } else out.push("Purpose: not set. The owner sets it with orchid purpose set \"<one sentence>\".");
  out.push("", "Release goals:");
  const goals = listGoals(ledger);
  if (!goals.length) out.push("- None yet. Agent work waits in Next release until the owner sets one.");
  for (const g of goals) {
    const p = goalProgress(ledger, tasks.filter((t) => t.milestone && goalKey(t.milestone) === goalKey(g.name)));
    out.push(`- ${g.name}${g.text ? `: ${g.text}` : ""} · ${p.built} built · ${p.landed} landed · ${p.left} left`);
    if (g.serves_purpose) out.push(`  Serves the purpose: ${g.serves_purpose}`);
  }
  const waiting = tasks.filter((t) => t.status === "inbox" && t.milestone === NEXT_RELEASE);
  out.push("", `${NEXT_RELEASE}, waiting for you to promote: ${waiting.length}`);
  for (const t of waiting.slice(0, WAITING_SHOWN)) out.push(`- ${t.id}: ${t.title}`);
  if (waiting.length > WAITING_SHOWN) out.push(`- and ${waiting.length - WAITING_SHOWN} more`);
  const badge = precisionBadge(precision(ledger));
  if (badge) out.push("", `Precision of Orchid-found work: ${badge}`);
  return out.join("\n");
}
