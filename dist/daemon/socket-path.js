import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
function canonical(p) {
    try {
        return realpathSync.native(p);
    }
    catch {
        return path.resolve(p);
    }
}
/** This machine, as the daemon sees it. */
export function thisHost() {
    return { platform: process.platform, tmpdir: os.tmpdir(), uid: process.getuid?.(), real: canonical };
}
/** Windows: a pipe's whole name, `\\.\pipe\` included, holds 256 characters. */
export const PIPE_NAME_MAX = 256;
/**
 * The longest socket path `platform` takes, in bytes (characters for a Windows pipe): sun_path less
 * its closing NUL. 107 on Linux, 103 on macOS and the BSDs (and any other Unix, to be safe).
 */
export function socketLimit(platform = process.platform) {
    if (platform === "win32")
        return PIPE_NAME_MAX;
    return (platform === "linux" || platform === "android" ? 108 : 104) - 1;
}
/** Whether `p` fits `platform`'s limit. */
export function socketFits(p, platform = process.platform) {
    return (platform === "win32" ? p.length : Buffer.byteLength(p)) <= socketLimit(platform);
}
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** An agent id that can be a file name as it is. */
const PLAIN = /^[A-Za-z0-9_.-]{1,64}$/;
/**
 * The per-user folders a socket goes in when the project's own is too long (Unix): `orchid-<uid>`
 * in the daemon's temp folder and in /tmp, both real paths. None on Windows.
 */
export function socketRoots(host = thisHost()) {
    if (host.platform === "win32")
        return [];
    const user = `orchid-${host.uid ?? "user"}`;
    return [...new Set([path.posix.join(host.real(host.tmpdir), user), path.posix.join(host.real("/tmp"), user)])];
}
/**
 * Where `root`'s Unix sockets may go, in the order orchidSocketPath tries them: each `dir` a socket
 * goes in, and the `folder` a sandbox hides for it (the per-user folder whole, so other projects'
 * sockets stay hidden too). orchidSocketPath places sockets only from this list and socketFolders
 * denies only from it, so the two can't drift apart (#393).
 */
function socketPlaces(root, host) {
    // In the host's own path form: a Windows root joined the posix way (C:\...\proj/.orchid/run) is a
    // path the sandbox's other rules never match. On Windows it holds no socket but is still hidden.
    const run = (host.platform === "win32" ? path.win32 : path.posix).join(root, ".orchid", "run");
    const project = hash(host.real(root));
    return [{ dir: run, folder: run }, ...socketRoots(host).map((r) => ({ dir: path.posix.join(r, project), folder: r }))];
}
/**
 * Every folder that may hold one of `root`'s sockets (Unix; on Windows `.orchid/run` alone, which
 * holds none, the pipes being elsewhere): the project's `.orchid/run` and the per-user folders. Every
 * session's sandbox denies reading them all and gives back only its own socket (sandboxPlan), the
 * orchestrator's included, so no session reaches another's socket wherever orchidSocketPath put it.
 */
export function socketFolders(root, host = thisHost()) {
    return [...new Set(socketPlaces(root, host).map((p) => p.folder))];
}
/**
 * Where the daemon listens for `root`'s agents: the shared socket, or with `worker` that worker's
 * own (#106). Always within the host's limit, the same for the same project and worker, and
 * different for different ones.
 */
export function orchidSocketPath(root, worker, host = thisHost()) {
    const project = hash(host.real(root));
    const plain = worker !== undefined && PLAIN.test(worker) && worker !== "." && worker !== "..";
    let candidates;
    if (host.platform === "win32") {
        const base = `\\\\.\\pipe\\orchid-agent-${project}`;
        // `+` is never in a plain name, so a hashed name never equals a plain one.
        candidates = worker === undefined ? [base] : [...(plain ? [`${base}-${worker}`] : []), `${base}+${hash(worker)}`];
    }
    else {
        const files = worker === undefined ? ["agent.sock"] : [...(plain ? [`w-${worker}.sock`] : []), `wh-${hash(worker)}.sock`];
        candidates = socketPlaces(root, host).flatMap((p) => files.map((f) => path.posix.join(p.dir, f)));
    }
    const fit = candidates.find((c) => socketFits(c, host.platform));
    // Unreachable while /tmp is short: its candidate is under 70 bytes.
    if (!fit)
        throw new Error(`No socket path for ${root} fits this system's limit of ${socketLimit(host.platform)} bytes (tried ${candidates.join(", ")}).`);
    return fit;
}
/**
 * The socket an agent's `orchid` command connects to: the path the daemon put in the session's
 * environment (ORCHID_DAEMON_SOCKET), which it made with orchidSocketPath. The agent's process has
 * no other way to learn it, and an agent that changes it reaches only what it could reach anyway.
 */
export function givenSocket(value) {
    return value;
}
/** Where the daemon listens for a project's agents (the shared socket, bound to the orchestrator session). */
export function agentSocketPath(root, host) {
    return orchidSocketPath(root, undefined, host);
}
/**
 * Where the daemon listens for one worker session (#106), bound to that worker, and the only socket
 * its sandbox shows. On Windows a named pipe per worker, which is not a boundary: any process of the
 * owner's user can open any pipe (docs/guide/sandbox.md).
 */
export function workerSocketPath(root, agent, host) {
    return orchidSocketPath(root, agent, host);
}
/**
 * Make the folder `socketPath` goes in, private to the owner, before the daemon listens there
 * (Unix; nothing on Windows). In a per-user socket folder (socketRoots), each level is made 0700 if
 * missing and then checked whatever made it: a real folder, not a link, the owner's own, open to no
 * one else. A folder that fails is refused, never repaired: in a shared temp folder another user may
 * have made it first. Elsewhere (the project's `.orchid/run`) the folder is made and set to 0700.
 */
export function prepareSocketFolder(socketPath, host = thisHost()) {
    if (host.platform === "win32")
        return;
    const dir = path.dirname(socketPath);
    const root = socketRoots(host).find((r) => path.dirname(dir) === r);
    if (!root) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        return;
    }
    for (const d of [root, dir]) {
        const why = privateFolderProblem(d, host);
        if (why)
            throw new Error(`Orchid's socket folder ${d} ${why}, so the daemon will not listen there. Remove ${d} and start Orchid again.`);
    }
}
/**
 * Make `dir` 0700 if it is missing (its parent must exist), then check it whatever made it: what is
 * wrong with it, or undefined when it is a real folder, not a link, the owner's own and open to no
 * one else. Never repaired: in a shared temp folder another user may have made it first. Shared by
 * the per-user socket folders (above) and workers' temp folders (src/authority/worker-tmp.ts).
 */
export function privateFolderProblem(dir, host = thisHost()) {
    try {
        mkdirSync(dir, { mode: 0o700 });
    }
    catch (err) {
        if (err.code !== "EEXIST")
            throw err;
    }
    const st = lstatSync(dir);
    return st.isSymbolicLink() ? "is a link" : !st.isDirectory() ? "is not a folder" : host.uid !== undefined && st.uid !== host.uid ? "belongs to another user" : (st.mode & 0o077) !== 0 ? "is open to other users" : undefined;
}
