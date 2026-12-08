import type { OrchidConfig } from "../config.js";
import { mappedAreas } from "../docs/hits.js";
import type { Stream, Task } from "../ledger/ledger.js";
import { taskFiles } from "../ledger/plans.js";
import { ownsPath } from "../streams/next.js";
import { changedAgainstBase } from "../streams/pre-merge.js";
import type { ModelRole } from "./config.js";

/**
 * Whether a session's work is critical, so its model is never below the floor (#256), and why in a
 * few words. Critical: a blind review; a high-risk or critical-severity task; or work in a critical
 * area, the doc map's before-merge areas (#110) and those `models.criticalAreas` names, by the
 * files the task's plan names or its stream's branch changes.
 */

export interface CriticalInput {
  root: string;
  /** The project's .orchid folder, where plans live. */
  orchidDir: string;
  config: OrchidConfig;
  role: ModelRole;
  task?: Task;
  stream?: Stream;
}

export function criticalWork(w: CriticalInput): string | undefined {
  if (w.role === "blind-reviewer") return "a blind review";
  if (w.task?.risk === "high") return "high-risk work";
  if (w.task?.severity === "critical") return "critical-severity work";
  const areas = criticalAreas(w);
  return areas.length ? `${areas.join(", ")} work` : undefined;
}

function criticalAreas(w: CriticalInput): string[] {
  const named = w.config.models?.criticalAreas ?? [];
  const areas = mappedAreas(w.root, w.config.docs)
    .map((m) => m.area)
    .filter((a) => a.review === "before-merge" || named.includes(a.name));
  if (!areas.length) return [];
  const files = [
    ...(w.task ? taskFiles(w.orchidDir, w.root, w.task) : []),
    ...(w.stream?.branch ? changedAgainstBase(w.root, w.config, `refs/heads/${w.stream.branch}`).names : []),
  ];
  return [...new Set(areas.filter((a) => files.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name))];
}
