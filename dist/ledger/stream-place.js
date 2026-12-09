import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { placeTaken, streamPlaceName } from "../git/admin.js";
import { currentBranch } from "../git/gate-read.js";
import { inWriteTransaction } from "./open.js";
/**
 * Read the place `dir` for the rule: whether it is there and, if so, the branch checked out in it,
 * through gate-read (a timeout, a kill and a failed read each come back as a failure). Asking git
 * is refused inside a ledger write transaction (a registry guard: the ledger's transactions are
 * counted in src/db/sqlite.ts), so git never runs under the write lock; a place not there needs no git.
 */
export function readPlace(dir) {
    if (!existsSync(dir))
        return { dir, there: false };
    if (inWriteTransaction())
        throw new Error(`Orchid read the place ${dir} inside a ledger write transaction; place reads run before it (src/ledger/stream-place.ts).`);
    const r = currentBranch(dir);
    if (!r.ok)
        return { dir, there: true, failed: `${r.why}. ${r.fix}` };
    return { dir, there: true, branch: r.out?.replace(/^refs\/heads\//, "") };
}
/**
 * A branch name as the one-branch-per-stream rule compares it (#317): without `refs/heads/`, `./`,
 * repeated or outer slashes, in Unicode NFC, and case-folded as filesystems that fold ref names do
 * (upper then lower case, so `ſ` reads as `s` and `ı` as `i`). Spellings git would refuse or read
 * as the same branch all compare equal: it may refuse more than git, never less.
 */
export function branchKey(branch) {
    const plain = branch
        .normalize("NFC")
        .trim()
        .replace(/\/{2,}/g, "/")
        .replace(/^(?:\.\/|\/)+/, "")
        .replace(/^refs\/heads\//i, "")
        .replace(/\/+$/, "");
    return plain.toUpperCase().toLowerCase().normalize("NFC");
}
/** The branch as git names it in a place: without `refs/heads/`. */
const gitName = (branch) => branch.replace(/^refs\/heads\//, "");
function realOr(p) {
    try {
        return realpathSync.native(p);
    }
    catch {
        return path.resolve(p);
    }
}
/** Whether `dir` is, or lies inside, `place` (links followed). */
export function samePlaceOrInside(dir, place) {
    const d = realOr(dir);
    const r = realOr(place);
    return d === r || d.startsWith(r + path.sep);
}
/**
 * Why `claim` may not stand, or undefined when it may:
 * - its branch is another holder's (as branchKey compares them);
 * - its place is, or lies inside, the main checkout, the orchestrator's place or another holder's
 *   place, or (when Orchid is to make it) is not `<project>-worktrees/<name>`;
 * - its place is already there with another branch checked out, or none, or git could not say
 *   (context.place, read before the transaction): a stream that records one branch while its place
 *   holds another works on the wrong one. A place not there yet holds no branch, so there is
 *   nothing to disagree with.
 */
export function placeClaimProblem(claim, holders, context = {}) {
    const others = holders.filter((h) => h.id !== claim.id);
    if (claim.branch) {
        const key = branchKey(claim.branch);
        const h = others.find((o) => o.branch && branchKey(o.branch) === key);
        if (h) {
            return h.making
                ? `Branch ${claim.branch} is being opened for stream ${h.id}; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`
                : `Branch ${claim.branch} is stream ${h.id}'s; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`;
        }
    }
    const wt = claim.worktree;
    if (!wt)
        return undefined;
    const places = others.map((o) => ({ id: o.id, worktree: o.worktree }));
    if (context.root) {
        const judged = context.make ? streamPlaceName(context.root, wt, places) : placeTaken(context.root, wt, places);
        const problem = typeof judged === "string" ? judged : judged && "problem" in judged ? judged.problem : undefined;
        if (problem)
            return problem;
    }
    else {
        const owner = places.find((o) => o.worktree && samePlaceOrInside(wt, o.worktree));
        if (owner)
            return `${wt} is in stream ${owner.id}'s place`;
    }
    if (context.make || !claim.branch)
        return undefined;
    const at = context.place;
    if (!at || path.resolve(at.dir) !== path.resolve(wt))
        return `Orchid did not read ${wt} before judging it; try again`;
    if (!at.there)
        return undefined;
    if ("failed" in at)
        return `Orchid could not tell which branch ${wt} has checked out: ${at.failed}`;
    if (at.branch === gitName(claim.branch))
        return undefined;
    return `${wt} already exists with ${at.branch ? `branch ${at.branch}` : "no branch"} checked out, not ${claim.branch}. A stream records the branch its place has: use another place, or ${at.branch ? `branch ${at.branch}` : "check the branch out there first"}`;
}
