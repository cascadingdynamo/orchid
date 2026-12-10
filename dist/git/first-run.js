import { branchWithCommits, canCommit, commitAt, currentBranch } from "./gate-read.js";
import { FIRST_COMMIT, IDENTITY_FIX, noIdentityText, repoName, unbornText } from "./unborn.js";
/** Whether git has a name and email to commit with in `root` (gate-read's canCommit); a read that fails otherwise is said where it matters, not here. */
export function hasIdentity(root) {
    const r = canCommit(root);
    return !r.ok || r.out;
}
/** The repository at `root` as a first run sees it. A HEAD git can't read at all is left to the code that reads it. */
export function firstRun(root) {
    const head = commitAt(root, "HEAD");
    const unborn = head.ok && head.out === undefined;
    const noIdentity = !hasIdentity(root);
    if (!unborn)
        return { unborn, noIdentity };
    const on = currentBranch(root);
    const other = branchWithCommits(root);
    return { unborn, noIdentity, ...(on.ok && on.out ? { branch: on.out } : {}), ...(other.ok && other.out ? { existing: other.out } : {}) };
}
/**
 * The one message for what stops a first run in `root`, or undefined when nothing does: the unborn
 * HEAD's sentence, with the identity to set first when git has none and a first commit is the fix.
 */
export function firstRunProblem(root, state = firstRun(root)) {
    if (state.unborn && state.existing)
        return unbornText(root, state.branch, state.existing) + (state.noIdentity ? ` git also has no name and email to commit with. ${IDENTITY_FIX}` : "");
    if (state.unborn && state.noIdentity)
        return `${repoName(root)} has no commits yet, and Orchid needs one to start. git also has no name and email to commit with, so set them first. ${IDENTITY_FIX} Then run: ${FIRST_COMMIT}`;
    if (state.unborn)
        return unbornText(root);
    if (state.noIdentity)
        return `${noIdentityText(root)} Orchid's agents commit their work, so Orchid needs them to start.`;
    return undefined;
}
