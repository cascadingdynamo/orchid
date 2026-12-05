import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
/** Resolve symlinks when the path exists, so /var and /private/var compare equal. */
export function normalizePath(p, base = process.cwd()) {
    const abs = path.resolve(base, p);
    try {
        return realpathSync(abs);
    }
    catch {
        return abs;
    }
}
/** Parse `git worktree list --porcelain` output. */
export function parseWorktreePorcelain(output) {
    const result = [];
    const blocks = output.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    blocks.forEach((block, index) => {
        const wt = { path: "", bare: false, detached: false, main: index === 0, prunable: false };
        for (const line of block.split("\n")) {
            const space = line.indexOf(" ");
            const key = space === -1 ? line : line.slice(0, space);
            const value = space === -1 ? "" : line.slice(space + 1);
            switch (key) {
                case "worktree":
                    wt.path = value;
                    break;
                case "HEAD":
                    wt.head = value;
                    break;
                case "branch":
                    wt.branch = value.replace(/^refs\/heads\//, "");
                    break;
                case "bare":
                    wt.bare = true;
                    break;
                case "detached":
                    wt.detached = true;
                    break;
                case "prunable":
                    wt.prunable = true;
                    break;
            }
        }
        if (wt.path)
            result.push(wt);
    });
    return result;
}
/** Lists worktrees by running git in the given repository. */
export class GitWorktreeSource {
    repoDir;
    constructor(repoDir) {
        this.repoDir = repoDir;
    }
    list() {
        const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
            cwd: this.repoDir,
            encoding: "utf8",
        });
        return parseWorktreePorcelain(out).map((wt) => ({ ...wt, path: normalizePath(wt.path) }));
    }
}
/**
 * The main worktree's root, even when called from inside a linked worktree.
 * Every worktree of a repository shares one ledger, kept under this root.
 */
export function mainRepoRoot(cwd) {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd,
        encoding: "utf8",
    }).trim();
    return normalizePath(path.dirname(commonDir));
}
/** Branch, head commit and cleanliness of the tree at `cwd`. Fields are missing outside a repository. */
export function gitState(cwd) {
    const git = (args) => {
        try {
            return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        }
        catch {
            return undefined;
        }
    };
    const commit = git(["rev-parse", "HEAD"]);
    if (commit === undefined)
        return {};
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    // Orchid's own folder never makes a tree dirty, even where it is not gitignored.
    const status = git(["status", "--porcelain", "--", ":(top)", ":(top,exclude).orchid"]);
    return { commit, branch: branch === "HEAD" ? undefined : branch, clean: status === undefined ? undefined : status === "" };
}
