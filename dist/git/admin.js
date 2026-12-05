import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
/**
 * Git's side of the agent sandbox (src/authority/sandbox.ts).
 *
 * Claude Code keeps `<repo>/.git/worktrees` read-only inside its sandbox, apart from worktrees the
 * session itself made, so a worker could not commit in a stream worktree Orchid made: git writes
 * the worktree's index and HEAD under `.git/worktrees/<name>` (checked by a real run, Claude Code
 * 2.1.336). Orchid moves that admin folder beside the worktrees (`<project>-worktrees/.git-admin/`,
 * writable by agents) and leaves a link at the old place, so `git worktree list` and prune from
 * the main checkout still see it. Commits, refs and objects still go to the shared `.git`.
 */
export const ADMIN_DIR = ".git-admin";
/** Where stream worktrees live: `<project>-worktrees/`, beside the project. */
export function worktreesRoot(root) {
    return path.join(path.dirname(root), `${path.basename(root)}-worktrees`);
}
/**
 * The orchestrator's own place: a detached worktree of the base branch at
 * `<project>-worktrees/.orchestrator`. Its session's cwd is here, not the main checkout, because
 * Claude Code keeps a session's cwd writable inside its sandbox; with the cwd elsewhere the main
 * checkout gets no write allowance at all. It counts as the main checkout for who-is-calling.
 */
export const ORCHESTRATOR_DIR = ".orchestrator";
export function orchestratorPlace(root) {
    return path.join(worktreesRoot(root), ORCHESTRATOR_DIR);
}
function realOr(p) {
    try {
        return realpathSync(p);
    }
    catch {
        return path.resolve(p);
    }
}
/** Whether `dir` (a checkout's top level) is the main checkout or the orchestrator's place. */
export function isMainPlace(dir, root) {
    const d = realOr(dir);
    return d === realOr(root) || d === realOr(orchestratorPlace(root));
}
/** The ref the orchestrator's place follows: <remote>/<base>, else <base>, else HEAD. */
function placeRef(root, base, remote) {
    for (const ref of [`refs/remotes/${remote}/${base}`, `refs/heads/${base}`]) {
        try {
            return git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
        }
        catch {
            // Try the next.
        }
    }
    return git(root, ["rev-parse", "HEAD"]);
}
/**
 * Make the orchestrator's place, or bring it up to the base branch. Git there runs pinned to the
 * admin folder Orchid made (worktreeGitEnv). The owner's untracked Claude Code settings are linked
 * in, so the session loads the same local settings as in the main checkout.
 */
export function ensureOrchestratorPlace(root, base, remote) {
    const dir = orchestratorPlace(root);
    const into = path.join(worktreesRoot(root), ADMIN_DIR);
    const sha = placeRef(root, base, remote);
    if (!existsSync(path.join(dir, ".git"))) {
        mkdirSync(worktreesRoot(root), { recursive: true });
        git(root, ["worktree", "add", "-q", "--detach", dir, sha]);
        relocateAdmin(root, dir, into);
    }
    else {
        execFileSync("git", ["checkout", "-q", "--detach", sha], { cwd: dir, env: { ...process.env, ...worktreeGitEnv(root, dir, into) }, stdio: ["ignore", "pipe", "pipe"] });
    }
    for (const f of [path.join(".claude", "settings.local.json"), "CLAUDE.local.md"]) {
        const from = path.join(root, f);
        const to = path.join(dir, f);
        if (!existsSync(from) || existsSync(to))
            continue;
        mkdirSync(path.dirname(to), { recursive: true });
        symlinkSync(from, to);
    }
    return dir;
}
const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** The admin folder a linked worktree's `.git` file points at, or undefined for a main checkout. */
export function adminOf(worktree) {
    const file = path.join(worktree, ".git");
    try {
        if (!lstatSync(file).isFile())
            return undefined;
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(file, "utf8"));
        return m ? path.resolve(worktree, m[1].trim()) : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Move a linked worktree's admin folder out of `.git/worktrees` into `<into>/<name>`. Does nothing
 * when it is already outside. Returns where it is now.
 */
export function relocateAdmin(root, worktree, into) {
    const admin = adminOf(worktree);
    if (!admin)
        return undefined;
    const common = path.join(root, ".git", "worktrees");
    if (path.dirname(admin) !== common || lstatSync(admin).isSymbolicLink())
        return admin;
    const name = path.basename(admin);
    const target = path.join(into, name);
    if (existsSync(target))
        throw new Error(`${target} already exists; cannot move the admin folder of ${worktree} there.`);
    mkdirSync(into, { recursive: true });
    renameSync(admin, target);
    symlinkSync(target, admin);
    // commondir is relative ("../..") to the old place: make it absolute so git still finds the repository.
    writeFileSync(path.join(target, "commondir"), `${path.join(root, ".git")}\n`);
    writeFileSync(path.join(worktree, ".git"), `gitdir: ${target}\n`);
    return target;
}
/** Make a stream worktree on `branch` (new, from `from`) at `dir`, with its admin folder where agents can write. */
export function addStreamWorktree(root, dir, branch, from, adminInto) {
    mkdirSync(path.dirname(dir), { recursive: true });
    const exists = (() => {
        try {
            git(root, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
            return true;
        }
        catch {
            return false;
        }
    })();
    git(root, exists ? ["worktree", "add", "-q", dir, branch] : ["worktree", "add", "-q", "-b", branch, dir, from]);
    relocateAdmin(root, dir, adminInto);
}
/**
 * Before a sandboxed session starts. A deny on a path that does not exist yet keeps a placeholder
 * there that git cannot read ("couldn't read .git/packed-refs: Permission denied"), so the files
 * the sandbox denies are made real first: an empty packed-refs, and the base branch and its
 * remote-tracking ref as loose refs (a packed-only ref could be shadowed by a new loose one).
 */
export function prepareRepoForSandbox(root, base, remote) {
    const dotgit = path.join(root, ".git");
    if (!existsSync(dotgit) || !lstatSync(dotgit).isDirectory())
        return;
    const packed = path.join(dotgit, "packed-refs");
    if (!existsSync(packed))
        writeFileSync(packed, "");
    for (const ref of [`refs/heads/${base}`, `refs/remotes/${remote}/${base}`]) {
        if (existsSync(path.join(dotgit, ref)))
            continue;
        try {
            const sha = git(root, ["rev-parse", "--verify", "-q", ref]);
            git(root, ["update-ref", ref, sha]);
        }
        catch {
            // No such ref (no remote yet): nothing to protect.
        }
    }
    mkdirSync(path.join(dotgit, "refs", "orchid"), { recursive: true });
}
/** Linked worktrees whose admin folder is still under `.git/worktrees`. */
export function unrelocated(root) {
    const common = path.join(root, ".git", "worktrees");
    let names = [];
    try {
        names = readdirSync(common);
    }
    catch {
        return [];
    }
    return names.filter((n) => !lstatSync(path.join(common, n)).isSymbolicLink());
}
/**
 * The environment for git that Orchid runs outside the sandbox in an agent's worktree. The
 * worktree's `.git` file and its admin folder's `commondir` are agents' to write: one pointing at
 * a folder the agent made, with a config of its own (a filter driver, a pager), would run that
 * program with the owner's logins. GIT_DIR and GIT_COMMON_DIR pinned to the folders Orchid made
 * mean git reads neither pointer.
 */
export function worktreeGitEnv(root, worktree, adminInto) {
    const admin = adminOf(worktree);
    const allowed = [path.join(root, ".git", "worktrees"), adminInto];
    if (!admin || !allowed.includes(path.dirname(admin)))
        throw new Error(`${worktree} does not point at an admin folder Orchid made; refusing to run git there.`);
    return { GIT_DIR: admin, GIT_COMMON_DIR: path.join(root, ".git"), GIT_WORK_TREE: worktree };
}
/** The pointer files of each linked worktree under `dir`: its `.git` file and its admin folder's commondir and gitdir. */
export function worktreePointers(dir) {
    let names = [];
    try {
        names = readdirSync(dir).filter((n) => !n.startsWith(".") || n === ORCHESTRATOR_DIR);
    }
    catch {
        return [];
    }
    const out = [];
    for (const n of names) {
        const wt = path.join(dir, n);
        const admin = adminOf(wt);
        if (!admin)
            continue;
        out.push(path.join(wt, ".git"));
        for (const f of ["commondir", "gitdir", "config.worktree"])
            if (existsSync(path.join(admin, f)))
                out.push(path.join(admin, f));
    }
    return out;
}
