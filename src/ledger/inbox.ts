import type { Ledger, Task, TaskRow } from "./ledger.js";
import { taskFromRow } from "./ledger.js";
import { TASK_STATUSES } from "./schema.js";

const STOP = new Set(["the", "a", "an", "to", "of", "and", "for", "in", "on", "with", "is", "it", "fix", "add"]);

function words(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );
}

/**
 * The best likely duplicate of `title` among tasks in `statuses`: most of the words of the shorter
 * title appear in the other (Jaccard over 0.6, or the shorter one fully contained). SQL keeps only
 * titles holding one of the words (a superset of any match), so a check never loads every task
 * ever (#247).
 */
function bestMatch(ledger: Ledger, title: string, statuses: readonly string[]): Task | undefined {
  const mine = words(title);
  if (!mine.size) return undefined;
  const list = [...mine];
  // Words are [a-z0-9] only, so they hold no LIKE wildcards; LIKE ignores ASCII case, as words() does.
  const rows = ledger.db
    .prepare(`SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(", ")}) AND (${list.map(() => "title LIKE ?").join(" OR ")}) ORDER BY created_at, id`)
    .all(...statuses, ...list.map((w) => `%${w}%`)) as TaskRow[];
  let best: { task: Task; score: number } | undefined;
  for (const t of rows.map(taskFromRow)) {
    const theirs = words(t.title);
    if (!theirs.size) continue;
    const common = list.filter((w) => theirs.has(w)).length;
    const jaccard = common / (mine.size + theirs.size - common);
    const contained = common === Math.min(mine.size, theirs.size) && common >= 2;
    const score = contained ? Math.max(jaccard, 0.8) : jaccard;
    if (score > 0.6 && (!best || score > best.score)) best = { task: t, score };
  }
  return best?.task;
}

const OPEN = TASK_STATUSES.filter((s) => s !== "done" && s !== "dropped");

/** A likely duplicate among the open tasks. */
export function findDuplicate(ledger: Ledger, title: string): Task | undefined {
  return bestMatch(ledger, title, OPEN);
}

/**
 * A likely duplicate among finished work (done: built, landed or verified), for a note, not a
 * refusal. The full task table in the prompt used to be the only catch for this, and the prompt
 * now lists only recent finished work (#247).
 */
export function findFinishedDuplicate(ledger: Ledger, title: string): Task | undefined {
  return bestMatch(ledger, title, ["done"]);
}
