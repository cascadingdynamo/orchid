import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { isAgentEnv } from "./actor.js";
/**
 * Where an agent's command may point Orchid: the main checkout and its git worktrees. The daemon
 * carries out agents' commands with the owner's full access (src/daemon/rpc.ts), while the
 * agents' own sandbox keeps them from the owner's credentials. A file an agent names (`--file`,
 * a doc to mark, a folder to run in) is read or written by the daemon only inside these places,
 * after following links, so no command becomes a way around the sandbox.
 */
export function projectPlaces(root) {
    const places = [root];
    try {
        const out = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        for (const line of out.split("\n"))
            if (line.startsWith("worktree "))
                places.push(line.slice("worktree ".length));
    }
    catch {
        // Not a git repository: only the root.
    }
    return places;
}
const real = (p) => {
    try {
        return realpathSync(p);
    }
    catch {
        return undefined;
    }
};
/** Whether `file` (an existing file or folder, or a new one in an existing folder) lies inside one of `places`, links followed. */
/** The real path of `file`, or of its folder for a new file; undefined for a link to nowhere or a missing folder. */
function realTarget(file) {
    const r = real(file);
    if (r)
        return r;
    // A dangling link would be followed by a later write: it is not a new file.
    try {
        lstatSync(file);
        return undefined;
    }
    catch {
        // Truly missing: judge it by its folder.
    }
    const dir = real(path.dirname(file));
    return dir ? path.join(dir, path.basename(file)) : undefined;
}
export function insidePlaces(file, places) {
    const target = realTarget(file);
    if (!target)
        return false;
    return places.some((p) => {
        const r = real(p);
        return !!r && (target === r || target.startsWith(r + path.sep));
    });
}
/**
 * The path an agent's command names, resolved against its folder; refused when an agent names
 * one outside the project and its worktrees. The owner's own commands may name any path.
 */
export function agentPath(env, root, cwd, file) {
    const resolved = path.resolve(cwd, file);
    if (!isAgentEnv(env))
        return resolved;
    if (!insidePlaces(resolved, projectPlaces(root)))
        throw new Error(`${file} is outside the project and its worktrees; agents' commands only read and write files there.`);
    // The path that was checked, links already followed, so a link swapped afterwards is not.
    return realTarget(resolved);
}
