import { commitAt, currentBranch, treeClean } from "./gate-read.js";
/**
 * Branch, head commit and cleanliness of the tree at `cwd`. Fields are missing outside a repository
 * or where git can't read HEAD; `clean` is missing, with `problem` saying why, when git found the
 * commit but couldn't tell whether the tree has changes (a damaged index, a timeout): never "clean"
 * (#322 review). Read through gate-read.
 */
export function gitState(cwd) {
    const head = commitAt(cwd, "HEAD");
    if (!head.ok || !head.out)
        return {};
    const commit = head.out;
    const on = currentBranch(cwd);
    const branch = on.ok && on.out ? on.out.replace(/^refs\/heads\//, "") : undefined;
    // Orchid's own folder never makes a tree dirty, even where it is not gitignored.
    const status = treeClean(cwd);
    return status.ok ? { commit, branch, clean: status.out } : { commit, branch, problem: status.why };
}
