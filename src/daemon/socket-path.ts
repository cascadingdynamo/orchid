import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where Orchid's daemon listens for agents, in one place (#304, #317 class 4).
 *
 * A Unix socket's path is limited by the OS: sun_path holds 104 bytes on macOS and the BSDs, 108 on
 * Linux, the closing NUL included. Windows has named pipes instead, whose names hold 256 characters.
 * The daemon used to listen at `<project>/.orchid/run/agent.sock`, so a project deeper than about 80
 * bytes had no socket on macOS. Every socket or pipe path Orchid listens on or connects to is made
 * here, by orchidSocketPath, and always fits the host's limit:
 *
 * - Unix: `<project>/.orchid/run/<file>` when it fits; else `<temp>/orchid-<uid>/<project hash>/<file>`
 *   in the daemon's temp folder; else the same under /tmp. Both are folders only the owner's user
 *   can open (0700), which Orchid makes and checks before each listen (prepareSocketFolder), never
 *   trusting one it finds: a link, another user's folder, or one open to others is refused.
 * - Windows: `\\.\pipe\orchid-agent-<project hash>[-<worker>]`.
 *
 * `<file>` is `agent.sock` for the shared socket and `w-<agent>.sock` for a worker's own, or
 * `wh-<hash>.sock` when the agent's id is not a plain name or does not fit. The project hash is of
 * its canonical path (links resolved), so one project always gets one path and two never share one.
 *
 * Agents must not reach these folders: a socket an agent could replace would let it answer as the
 * daemon to another agent. The sandbox denies writing them to every agent and reading them to every
 * session, the orchestrator's included, but its own socket: the folders it denies are socketFolders,
 * made from the same list orchidSocketPath places from (src/authority/sandbox.ts: sandboxPlan).
 *
 * The guard (test/daemon/socket-path-guard.test.ts) holds every listen and connect in src to a
 * SocketPath, a type only this module makes.
 */

/** A socket or pipe path made by orchidSocketPath: the only kind serveAgents listens on. */
export type SocketPath = string & { readonly __orchidSocketPath: unique symbol };

/** What the path depends on: the OS, the daemon's temp folder and user, and how a path resolves. */
export interface SocketHost {
  platform: NodeJS.Platform;
  tmpdir: string;
  uid: number | undefined;
  /** A path with its links resolved, or as given when it does not exist. */
  real(p: string): string;
}

function canonical(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** This machine, as the daemon sees it. */
export function thisHost(): SocketHost {
  return { platform: process.platform, tmpdir: os.tmpdir(), uid: process.getuid?.(), real: canonical };
}

/** Windows: a pipe's whole name, `\\.\pipe\` included, holds 256 characters. */
export const PIPE_NAME_MAX = 256;

/**
 * The longest socket path `platform` takes, in bytes (characters for a Windows pipe): sun_path less
 * its closing NUL. 107 on Linux, 103 on macOS and the BSDs (and any other Unix, to be safe).
 */
export function socketLimit(platform: NodeJS.Platform = process.platform): number {
  if (platform === "win32") return PIPE_NAME_MAX;
  return (platform === "linux" || platform === "android" ? 108 : 104) - 1;
}

/** Whether `p` fits `platform`'s limit. */
export function socketFits(p: string, platform: NodeJS.Platform = process.platform): boolean {
  return (platform === "win32" ? p.length : Buffer.byteLength(p)) <= socketLimit(platform);
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** An agent id that can be a file name as it is. */
const PLAIN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The per-user folders a socket goes in when the project's own is too long (Unix): `orchid-<uid>`
 * in the daemon's temp folder and in /tmp, both real paths. None on Windows.
 */
export function socketRoots(host: SocketHost = thisHost()): string[] {
  if (host.platform === "win32") return [];
  const user = `orchid-${host.uid ?? "user"}`;
  return [...new Set([path.posix.join(host.real(host.tmpdir), user), path.posix.join(host.real("/tmp"), user)])];
}

/**
 * Where `root`'s Unix sockets may go, in the order orchidSocketPath tries them: each `dir` a socket
 * goes in, and the `folder` a sandbox hides for it (the per-user folder whole, so other projects'
 * sockets stay hidden too). orchidSocketPath places sockets only from this list and socketFolders
 * denies only from it, so the two can't drift apart (#393).
 */
function socketPlaces(root: string, host: SocketHost): { dir: string; folder: string }[] {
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
export function socketFolders(root: string, host: SocketHost = thisHost()): string[] {
  return [...new Set(socketPlaces(root, host).map((p) => p.folder))];
}

/**
 * Where the daemon listens for `root`'s agents: the shared socket, or with `worker` that worker's
 * own (#106). Always within the host's limit, the same for the same project and worker, and
 * different for different ones.
 */
export function orchidSocketPath(root: string, worker?: string, host: SocketHost = thisHost()): SocketPath {
  const project = hash(host.real(root));
  const plain = worker !== undefined && PLAIN.test(worker) && worker !== "." && worker !== "..";
  let candidates: string[];
  if (host.platform === "win32") {
    const base = `\\\\.\\pipe\\orchid-agent-${project}`;
    // `+` is never in a plain name, so a hashed name never equals a plain one.
    candidates = worker === undefined ? [base] : [...(plain ? [`${base}-${worker}`] : []), `${base}+${hash(worker)}`];
  } else {
    const files = worker === undefined ? ["agent.sock"] : [...(plain ? [`w-${worker}.sock`] : []), `wh-${hash(worker)}.sock`];
    candidates = socketPlaces(root, host).flatMap((p) => files.map((f) => path.posix.join(p.dir, f)));
  }
  const fit = candidates.find((c) => socketFits(c, host.platform));
  // Unreachable while /tmp is short: its candidate is under 70 bytes.
  if (!fit) throw new Error(`No socket path for ${root} fits this system's limit of ${socketLimit(host.platform)} bytes (tried ${candidates.join(", ")}).`);
  return fit as SocketPath;
}

/**
 * The socket an agent's `orchid` command connects to: the path the daemon put in the session's
 * environment (ORCHID_DAEMON_SOCKET), which it made with orchidSocketPath. The agent's process has
 * no other way to learn it, and an agent that changes it reaches only what it could reach anyway.
 */
export function givenSocket(value: string): SocketPath {
  return value as SocketPath;
}

/** Where the daemon listens for a project's agents (the shared socket, bound to the orchestrator session). */
export function agentSocketPath(root: string, host?: SocketHost): SocketPath {
  return orchidSocketPath(root, undefined, host);
}

/**
 * Where the daemon listens for one worker session (#106), bound to that worker, and the only socket
 * its sandbox shows. On Windows a named pipe per worker, which is not a boundary: any process of the
 * owner's user can open any pipe (docs/guide/sandbox.md).
 */
export function workerSocketPath(root: string, agent: string, host?: SocketHost): SocketPath {
  return orchidSocketPath(root, agent, host);
}

/**
 * Make the folder `socketPath` goes in, private to the owner, before the daemon listens there
 * (Unix; nothing on Windows). In a per-user socket folder (socketRoots), each level is made 0700 if
 * missing and then checked whatever made it: a real folder, not a link, the owner's own, open to no
 * one else. A folder that fails is refused, never repaired: in a shared temp folder another user may
 * have made it first. Elsewhere (the project's `.orchid/run`) the folder is made and set to 0700.
 */
export function prepareSocketFolder(socketPath: SocketPath, host: SocketHost = thisHost()): void {
  if (host.platform === "win32") return;
  const dir = path.dirname(socketPath);
  const root = socketRoots(host).find((r) => path.dirname(dir) === r);
  if (!root) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return;
  }
  for (const d of [root, dir]) {
    const why = privateFolderProblem(d, host);
    if (why) throw new Error(`Orchid's socket folder ${d} ${why}, so the daemon will not listen there. Remove ${d} and start Orchid again.`);
  }
}

/**
 * Make `dir` 0700 if it is missing (its parent must exist), then check it whatever made it: what is
 * wrong with it, or undefined when it is a real folder, not a link, the owner's own and open to no
 * one else. Never repaired: in a shared temp folder another user may have made it first. Shared by
 * the per-user socket folders (above) and workers' temp folders (src/authority/worker-tmp.ts).
 */
export function privateFolderProblem(dir: string, host: SocketHost = thisHost()): string | undefined {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const st = lstatSync(dir);
  return st.isSymbolicLink() ? "is a link" : !st.isDirectory() ? "is not a folder" : host.uid !== undefined && st.uid !== host.uid ? "belongs to another user" : (st.mode & 0o077) !== 0 ? "is open to other users" : undefined;
}
