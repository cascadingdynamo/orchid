import type { OrchidConfig } from "../config.js";
import type { Stream, Task } from "../ledger/ledger.js";
import { taskFiles } from "../ledger/plans.js";
import { ownsPath } from "../streams/next.js";
import { commitAt } from "../git/gate-read.js";
import { changedAgainstBase, mapAt, unknownChanges } from "../streams/pre-merge.js";
import type { ModelRole } from "./config.js";

/**
 * Whether a session's work is critical, so its model is never below the floor (#256), and why in a
 * few words. Critical: a blind review; the orchestrator; a high-risk or critical-severity task; work
 * whose critical areas can't be read (it fails closed); or work in a critical
 * area, the doc map's before-merge areas (#110) and those `models.criticalAreas` names, by the
 * files the task's plan names or its stream's branch changes.
 *
 * The doc map is read at the base Orchid last verified with the forge (`base`, lastVerified in
 * src/authority/real-base.ts), as the pre-merge hold reads it (mapAt in src/streams/pre-merge.ts),
 * never from the main checkout's working tree: the orchestrator can edit that, and could drop an
 * area's `"review": "before-merge"` before a worker's session starts (#294). Git is read only
 * through src/git/gate-read.ts, so a failed read is "unknown", never "no changes".
 */

export interface CriticalInput {
  root: string;
  /** The project's .orchid folder, where plans live. */
  orchidDir: string;
  config: OrchidConfig;
  role: ModelRole;
  /** The base head Orchid last verified with the forge (lastVerified): the doc map and the branch's changes are read against it. */
  base?: string;
  task?: Task;
  stream?: Stream;
}

/** What counts as critical when Orchid can't tell which areas the work touches: it fails closed. */
export const AREAS_UNKNOWN = "critical areas unknown";

export function criticalWork(w: CriticalInput): string | undefined {
  if (w.role === "blind-reviewer") return "a blind review";
  // Its subagents (blind reviewers among them, plugin/agents) inherit its model, and merges are its work.
  if (w.role === "orchestrator") return "orchestration (it hosts reviews and merges)";
  if (w.task?.risk === "high") return "high-risk work";
  if (w.task?.severity === "critical") return "critical-severity work";
  // A bad plan, map or ref must not stop a session from starting: it starts at the floor instead.
  try {
    const areas = criticalAreas(w);
    if (areas === undefined) return AREAS_UNKNOWN;
    return areas.length ? `${areas.join(", ")} work` : undefined;
  } catch {
    return AREAS_UNKNOWN;
  }
}

/** The critical areas the work touches; undefined when they can't be known. */
function criticalAreas(w: CriticalInput): string[] | undefined {
  const branch = w.stream?.branch ? branchFiles(w.root, w.config, w.stream.branch, w.base) : [];
  if (branch === undefined) return undefined;
  const files = [...(w.task ? taskFiles(w.orchidDir, w.root, w.task) : []), ...branch];
  // Work that names no file touches no area, whatever the map says.
  if (!files.length) return [];
  if (!w.base) return undefined;
  const map = mapAt(w.root, w.base);
  if (map.problem) return undefined;
  const named = w.config.models?.criticalAreas ?? [];
  const areas = [...map.areas, ...w.config.docs.map].filter((a) => a.review === "before-merge" || named.includes(a.name));
  return [...new Set(areas.filter((a) => files.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name))];
}

/**
 * The files the stream's branch changed since the verified base: none while the branch doesn't
 * exist yet (git proves it absent), undefined when that can't be told (the root isn't a repository
 * git can read), when there is no verified base, or when git can't read where the branch left the
 * base or the diff.
 */
function branchFiles(root: string, config: OrchidConfig, branch: string, base: string | undefined): string[] | undefined {
  const at = commitAt(root, `refs/heads/${branch}`);
  if (!at.ok) return undefined;
  if (at.out === undefined) return [];
  if (!base) return undefined;
  const changed = changedAgainstBase(root, config, at.out, base);
  return unknownChanges(config, at.out, changed) ? undefined : changed.names;
}
