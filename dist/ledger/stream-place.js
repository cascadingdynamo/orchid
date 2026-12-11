import { existsSync } from "node:fs";
import path from "node:path";
import { placeOverlap } from "../authority/real-path.js";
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
/**
 * The holder half of the rule: the other holder (live stream, or open being made) that has
 * `claim`'s branch (as branchKey compares them), or whose place `claim`'s place is, lies inside or
 * holds (placeOverlap, both directions: #410), if any. It reads no place and runs no process.
 * placeClaimProblem asks it first; the owner watch's put-back of a merged or dropped stream asks only
 * it (#374), since a stream's own place holding another branch, none, or one git cannot read for a
 * moment takes nothing from another stream. Ledger.placeHolder asks it too.
 */
export function holderConflict(claim, holders) {
    const others = holders.filter((h) => h.id !== claim.id);
    if (claim.branch) {
        const key = branchKey(claim.branch);
        const h = others.find((o) => o.branch && branchKey(o.branch) === key);
        if (h) {
            const problem = h.making
                ? `Branch ${claim.branch} is being opened for stream ${h.id}; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`
                : `Branch ${claim.branch} is stream ${h.id}'s; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`;
            return { holder: h, branch: claim.branch, problem };
        }
    }
    const wt = claim.worktree;
    if (!wt)
        return undefined;
    for (const h of others) {
        const overlap = h.worktree ? placeOverlap(wt, h.worktree) : undefined;
        if (!overlap || !h.worktree)
            continue;
        return { holder: h, place: h.worktree, overlap, problem: placeProblem(wt, h, h.worktree, overlap) };
    }
    return undefined;
}
/** Why `wt` may not be a stream's place while `h` holds `place`: plain cause and effect, naming both, and what to do. */
function placeProblem(wt, h, place, overlap) {
    const whose = `stream ${h.id}'s place`;
    const how = overlap === "contains" ? `${wt} holds ${whose} ${place}` : overlap === "inside" ? `${wt} is in ${whose} ${place}` : `${wt} is ${whose}`;
    const fix = h.making ? `Stream ${h.id} is being opened there now: wait for it, or give this stream another place.` : `Finish or drop stream ${h.id} first, or give this stream another place.`;
    return `${how}; one place belongs to one stream. ${fix}`;
}
/**
 * Why `claim` may not stand, or undefined when it may:
 * - another holder has its branch or place (holderConflict);
 * - its place is, lies inside, or holds the main checkout or the orchestrator's place, or (when Orchid
 *   is to make it) is not `<project>-worktrees/<name>`;
 * - its place is already there with another branch checked out, or none, or git could not say
 *   (context.place, read before the transaction): a stream that records one branch while its place
 *   holds another works on the wrong one. A place not there yet holds no branch, so there is
 *   nothing to disagree with.
 */
export function placeClaimProblem(claim, holders, context = {}) {
    const held = holderConflict(claim, holders);
    if (held)
        return held.problem;
    const wt = claim.worktree;
    if (!wt)
        return undefined;
    if (context.root) {
        const judged = context.make ? streamPlaceName(context.root, wt) : placeTaken(context.root, wt);
        const problem = typeof judged === "string" ? judged : judged && "problem" in judged ? judged.problem : undefined;
        if (problem)
            return problem;
    }
    return checkoutProblem(claim, context);
}
/** The checkout half of the rule: why the branch `claim`'s place has checked out does not match it, or undefined. */
function checkoutProblem(claim, context) {
    const wt = claim.worktree;
    if (!wt || context.make || !claim.branch)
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
