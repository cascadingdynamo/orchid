import type { Ledger, Task } from "./ledger.js";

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
 * A likely duplicate among the open tasks: most of the words of the shorter title
 * appear in the other (Jaccard over 0.6, or the shorter one fully contained).
 */
export function findDuplicate(ledger: Ledger, title: string): Task | undefined {
  const mine = words(title);
  if (!mine.size) return undefined;
  let best: { task: Task; score: number } | undefined;
  for (const t of ledger.listTasks()) {
    if (t.status === "done" || t.status === "dropped") continue;
    const theirs = words(t.title);
    if (!theirs.size) continue;
    const common = [...mine].filter((w) => theirs.has(w)).length;
    const jaccard = common / (mine.size + theirs.size - common);
    const contained = common === Math.min(mine.size, theirs.size) && common >= 2;
    const score = contained ? Math.max(jaccard, 0.8) : jaccard;
    if (score > 0.6 && (!best || score > best.score)) best = { task: t, score };
  }
  return best?.task;
}

/** An open question from the same asker that says much the same thing (round 3: #3 repeated #2). */
export function findOpenQuestion(ledger: Ledger, text: string, agentId?: string | null) {
  const mine = words(text);
  if (!mine.size) return undefined;
  return ledger
    .listQuestions("open")
    .filter((q) => (q.agent_id ?? null) === (agentId ?? null))
    .find((q) => {
      const theirs = words(q.text);
      const common = [...mine].filter((w) => theirs.has(w)).length;
      return theirs.size > 0 && common / (mine.size + theirs.size - common) >= 0.6;
    });
}
