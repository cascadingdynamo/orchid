import { canCommit, commitAt } from "./gate-read.js";
import { FIRST_COMMIT, IDENTITY_FIX, noIdentityText, repoName, unbornText } from "./unborn.js";
/** Whether git has a name and email to commit with in `root` (gate-read's canCommit); a read that fails otherwise is said where it matters, not here. */
export function hasIdentity(root) {
    const r = canCommit(root);
    return !r.ok || r.out;
}
/** The repository at `root` as a first run sees it. A HEAD git can't read at all is left to the code that reads it. */
export function firstRun(root) {
    const head = commitAt(root, "HEAD");
    return { unborn: head.ok && head.out === undefined, noIdentity: !hasIdentity(root) };
}
/**
 * The one message for what stops a first run in `root`, or undefined when nothing does: the unborn
 * HEAD's sentence, with the identity to set first when git has none.
 */
export function firstRunProblem(root, state = firstRun(root)) {
    if (state.unborn && state.noIdentity)
        return `${repoName(root)} has no commits yet, and Orchid needs one to start. git also has no name and email to commit with, so set them first. ${IDENTITY_FIX} Then run: ${FIRST_COMMIT}`;
    if (state.unborn)
        return unbornText(root);
    if (state.noIdentity)
        return `${noIdentityText(root)} Orchid's agents commit their work, so Orchid needs them to start.`;
    return undefined;
}
