/**
 * Full ref names for the base branch. A short name (`main`, `origin/main`) resolves through
 * refs/<name>, refs/tags/<name> and refs/heads/<name> before refs/remotes/<name>, so a ref an agent
 * made in its clone (a tag `main`, a branch `origin/main`) could stand in for the base. Orchid
 * names the base in full everywhere: the remote's copy first, then the local branch.
 */
export function baseRefs(base, remote = "origin") {
    // The base is the resolved one (baseOf, src/git/base-branch.ts): never a guessed main or master (#497).
    return [base].flatMap((n) => {
        if (n.startsWith("refs/"))
            return [n];
        // "origin/main": a remote-tracking ref.
        if (n.includes("/"))
            return [`refs/remotes/${n}`];
        return [`refs/remotes/${remote}/${n}`, `refs/heads/${n}`];
    });
}
