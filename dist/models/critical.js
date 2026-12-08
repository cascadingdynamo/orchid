import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { MAP_FILE, mappedAreas } from "../docs/hits.js";
import { taskFiles } from "../ledger/plans.js";
import { ownsPath } from "../streams/next.js";
import { spawnGit } from "../git/daemon-git.js";
import { changedAgainstBase } from "../streams/pre-merge.js";
/** What counts as critical when Orchid can't tell which areas the work touches: it fails closed. */
export const AREAS_UNKNOWN = "critical areas unknown";
export function criticalWork(w) {
    if (w.role === "blind-reviewer")
        return "a blind review";
    // Its subagents (blind reviewers among them, plugin/agents) inherit its model, and merges are its work.
    if (w.role === "orchestrator")
        return "orchestration (it hosts reviews and merges)";
    if (w.task?.risk === "high")
        return "high-risk work";
    if (w.task?.severity === "critical")
        return "critical-severity work";
    // A bad plan, map or ref must not stop a session from starting: it starts at the floor instead.
    try {
        const areas = criticalAreas(w);
        if (areas === undefined)
            return AREAS_UNKNOWN;
        return areas.length ? `${areas.join(", ")} work` : undefined;
    }
    catch {
        return AREAS_UNKNOWN;
    }
}
/** The doc map's problem, when it exists and can't be used; mappedAreas() passes over one quietly. */
function mapProblem(root) {
    const file = path.join(root, MAP_FILE);
    if (!existsSync(file))
        return false;
    try {
        return !Array.isArray(JSON.parse(readFileSync(file, "utf8")).areas);
    }
    catch {
        return true;
    }
}
/** The critical areas the work touches; undefined when they can't be known. */
function criticalAreas(w) {
    if (mapProblem(w.root))
        return undefined;
    const named = w.config.models?.criticalAreas ?? [];
    const areas = mappedAreas(w.root, w.config.docs)
        .map((m) => m.area)
        .filter((a) => a.review === "before-merge" || named.includes(a.name));
    if (!areas.length)
        return [];
    const branch = w.stream?.branch ? branchFiles(w.root, w.config, w.stream.branch) : [];
    if (branch === undefined)
        return undefined;
    const files = [...(w.task ? taskFiles(w.orchidDir, w.root, w.task) : []), ...branch];
    return [...new Set(areas.filter((a) => files.some((f) => ownsPath(a.code ?? [], f))).map((a) => a.name))];
}
/**
 * The files the stream's branch changed: none while the branch doesn't exist yet, undefined when
 * that can't be told (the root isn't a repository git can read) or when git can't read its base,
 * where it left the base, or the diff.
 */
function branchFiles(root, config, branch) {
    const ref = `refs/heads/${branch}`;
    // Exit 1 is git's "no such ref"; anything else (not a repository, git missing) is unknown.
    const status = spawnGit(["-C", root, "show-ref", "--verify", "--quiet", ref], { stdio: "ignore" }).status;
    if (status === 1)
        return [];
    if (status !== 0)
        return undefined;
    const { from, names, diffFailed } = changedAgainstBase(root, config, ref);
    return !from || diffFailed ? undefined : names;
}
