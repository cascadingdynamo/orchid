import { mappedAreas } from "../docs/hits.js";
import { taskFiles } from "../ledger/plans.js";
import { ownsPath } from "../streams/next.js";
import { changedAgainstBase } from "../streams/pre-merge.js";
export function criticalWork(w) {
    if (w.role === "blind-reviewer")
        return "a blind review";
    if (w.task?.risk === "high")
        return "high-risk work";
    if (w.task?.severity === "critical")
        return "critical-severity work";
    const areas = criticalAreas(w);
    return areas.length ? `${areas.join(", ")} work` : undefined;
}
function criticalAreas(w) {
    const named = w.config.models?.criticalAreas ?? [];
    const areas = mappedAreas(w.root, w.config.docs)
        .map((m) => m.area)
        .filter((a) => a.review === "before-merge" || named.includes(a.name));
    if (!areas.length)
        return [];
    const files = [
        ...(w.task ? taskFiles(w.orchidDir, w.root, w.task) : []),
        ...(w.stream?.branch ? changedAgainstBase(w.root, w.config, `refs/heads/${w.stream.branch}`).names : []),
    ];
    return [...new Set(areas.filter((a) => files.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name))];
}
