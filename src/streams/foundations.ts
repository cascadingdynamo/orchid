import type { OrchidConfig } from "../config.js";
import { cleanArea, mappedAreas, overlaps, touchedAreas } from "../docs/hits.js";
import { commitAt } from "../git/gate-read.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { taskKind } from "../ledger/spec.js";
import { noteStream } from "./heal.js";
import { planFiles } from "./next.js";
import { changedAgainstBase, unknownChanges } from "./pre-merge.js";

/**
 * Foundations first (#339 P7). A shared foundation is a doc-map area with `"foundation": true`;
 * its `hits` say what a change to it reaches. When a foundation task goes ready, or a task whose
 * plan Files fall in a shared-foundation area, each open stream whose plan Files or changed files
 * reach the area gets one note naming the change, so concurrent work hears of it at planning
 * rather than at merge. Sequencing beyond the note is `depends_on` and #319's `blockedBy`.
 * Returns the streams noted.
 */
export function noteFoundationChange(o: { ledger: Ledger; root: string; config: OrchidConfig; orchidDir: string }, task: Task, now = new Date().toISOString()): string[] {
  const files = planFiles(task);
  const areas = mappedAreas(o.root, o.config.docs).flatMap((m) => cleanArea(m.area) ?? []);
  const touched = touchedAreas(files, areas);
  // A foundation task announces itself in whatever areas it touches; other work only in a foundation area.
  const changes = taskKind(o.ledger, task.id) === "foundation" ? touched : touched.filter((a) => a.foundation === true);
  if (!changes.length) return [];
  const byName = new Map(areas.map((a) => [a.name, a]));
  const reach = changes.flatMap((a) => [...a.code, ...(a.hits ?? []).flatMap((h) => (h.path !== undefined ? [h.path] : (byName.get(h.area!)?.code ?? [])))]);
  const inArea = files.filter((f) => changes.some((a) => a.code.some((g) => overlaps(g, f))));
  const line = `Foundation change: ${task.id} (${task.title}) is ready and changes the shared foundation ${changes.map((a) => `"${a.name}"`).join(", ")} (${inArea.join(", ")}), which reaches files this stream works in. Merge main in once it lands and build on its new shape.`;
  const noted: string[] = [];
  for (const s of o.ledger.listStreams()) {
    if (s.id === task.stream_id || (s.status !== "open" && s.status !== "review")) continue;
    const mine = [...o.ledger.streamTasks(s.id).filter((t) => t.status !== "dropped").flatMap(planFiles), ...branchChanges(o, s.branch)];
    if (!mine.some((f) => reach.some((g) => overlaps(g, f)))) continue;
    noteStream(o.orchidDir, s.id, line, now);
    noted.push(s.id);
  }
  if (noted.length) o.ledger.logEvent("foundation.noted", { task: task.id, areas: changes.map((a) => a.name), streams: noted });
  return noted;
}

/** The files a stream's branch changes against the base (changedAgainstBase), or none when git can't tell. */
function branchChanges(o: { root: string; config: OrchidConfig }, branch: string | null): string[] {
  if (!branch) return [];
  const head = commitAt(o.root, `refs/heads/${branch}`);
  if (!head.ok || !head.out) return [];
  const c = changedAgainstBase(o.root, o.config, head.out);
  return unknownChanges(o.config, head.out, c) ? [] : c.names;
}
