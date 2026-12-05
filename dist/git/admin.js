import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { makePlace } from "./daemon-git.js";
/**
 * Agents' places under the sandbox (src/authority/sandbox.ts). Agents never write the main
 * repository: each stream, check and the orchestrator works in its own clone, which Orchid makes
 * (src/git/daemon-git.ts makePlace) beside the project. Work comes back only by the daemon
 * fetching from a daemon-owned mirror of the clone (bringBack).
 */
/** Where stream clones live: `<project>-worktrees/`, beside the project. */
export function worktreesRoot(root) {
    return path.join(path.dirname(root), `${path.basename(root)}-worktrees`);
}
/**
 * The orchestrator's own place: a clone of the base branch at `<project>-worktrees/.orchestrator`.
 * Its session's cwd is here, not the main checkout, because Claude Code keeps a session's cwd
 * writable inside its sandbox. It counts as the main checkout for who-is-calling.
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
/** The full ref a new place starts from: <remote>/<base> when the main repository has it, else <base>. */
export function baseStart(root, base, remote) {
    return existsSync(path.join(root, ".git", "refs", "remotes", remote, base)) ? `refs/remotes/${remote}/${base}` : `refs/heads/${base}`;
}
/** Claude Code's files the session reads from its cwd: agents may not change them there. */
export const SESSION_FILES = [".claude", ".mcp.json", "CLAUDE.md", "CLAUDE.local.md"];
/**
 * Make the orchestrator's place afresh, before its session starts (never while one runs: it is the
 * session's cwd). The owner's untracked Claude Code settings are copied in; the sandbox keeps the
 * place's Claude Code files read-only.
 */
export function ensureOrchestratorPlace(root, base, remote) {
    const dir = orchestratorPlace(root);
    try {
        makePlace(root, dir, { from: baseStart(root, base, remote) });
    }
    catch {
        makePlace(root, dir, { from: "HEAD" });
    }
    mkdirSync(path.join(dir, ".claude"), { recursive: true });
    for (const f of [path.join(".claude", "settings.local.json"), "CLAUDE.local.md"])
        if (existsSync(path.join(root, f)))
            copyFileSync(path.join(root, f), path.join(dir, f));
    return dir;
}
/** Make a stream's clone on `branch` (new, from `from`) at `dir`. */
export function addStreamWorktree(root, dir, branch, from) {
    makePlace(root, dir, { branch, from });
}
