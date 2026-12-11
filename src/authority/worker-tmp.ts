import { createHash } from "node:crypto";
import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { privateFolderProblem, socketFits, socketLimit, thisHost, type SocketHost } from "../daemon/socket-path.js";
import { sessionCacheDir } from "./sandbox.js";
import { workerTmpRootForTests } from "./worker-tmp-root.js";

/**
 * Where a worker session's temp folder (its TMPDIR) goes (#498, #317 class 4: a path Orchid chooses
 * must fit every limit what is put in it has).
 *
 * Claude Code's sandbox puts its sockets straight in the session's TMPDIR: its network bridges as
 * claude-http-<16 hex>.sock and claude-socks-<16 hex>.sock (sandbox-runtime,
 * initializeLinuxNetworkBridge), the longest, and its proxy mux and violation monitor's (guarded in
 * test/authority/worker-tmp.test.ts). A Unix socket's path holds 107 bytes on Linux and 103 on macOS
 * (socketLimit). A longer TMPDIR makes socat bind a cut-short name, the runtime never sees the socket
 * it waits for, and every sandboxed command of the session fails with "Failed to create bridge sockets
 * after 5 attempts". A worker's TMPDIR used to be `<project>-worktrees/.agent-cache/<agent>/tmp` always,
 * so a project deeper than about 40 bytes on Linux left its workers unable to run any command.
 *
 * The rule, the way the daemon's sockets already go (src/daemon/socket-path.ts, #304):
 * - `<agent cache>/tmp` when a bridge socket in it fits (and always on Windows, which has no bridges);
 * - else `<temp>/orchid-tmp-<uid>/<project hash>/<agent>` in the daemon's temp folder, else the same
 *   under /tmp, with `h-<agent hash>` for an agent whose id does not fit. The per-user folder and the
 *   project's folder in it are 0700 and checked before each use (privateFolderProblem), never trusted
 *   as found; the worker's own folder is made fresh for each session and removed when it ends.
 *
 * Isolation is the agent cache's: the sandbox hides these folders from every session (other projects'
 * too) and gives a worker back only its own (sandboxPlan), the orchestrator writes none of them, and a
 * worker never writes another's.
 */

/** The longest name Claude Code's sandbox puts in a session's TMPDIR: its SOCKS bridge socket. */
export const SANDBOX_SOCKET_NAME = "claude-socks-0123456789abcdef.sock";

/** Whether Claude Code's sandbox can make its bridge sockets in `tmp` on `platform`. */
export function tmpFits(tmp: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return true;
  return socketFits(path.posix.join(tmp, SANDBOX_SOCKET_NAME), platform);
}

/** The longest TMPDIR, in bytes, that leaves room for the sandbox's bridge sockets on `platform`. */
export function tmpLimit(platform: NodeJS.Platform = process.platform): number {
  return socketLimit(platform) - SANDBOX_SOCKET_NAME.length - 1;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** An agent id that can be a folder name as it is. */
const PLAIN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The per-user folders workers' temp folders go in when the agent cache's is too long (Unix):
 * `orchid-tmp-<uid>` in the daemon's temp folder and in /tmp, both real paths. None on Windows.
 * Without `host` (this machine) a test run's own root stands in for them.
 */
export function workerTmpRoots(host?: SocketHost): string[] {
  const h = host ?? thisHost();
  if (h.platform === "win32") return [];
  const forTests = host ? undefined : workerTmpRootForTests();
  if (forTests) return [forTests];
  const user = `orchid-tmp-${h.uid ?? "user"}`;
  return [...new Set([path.posix.join(h.real(h.tmpdir), user), path.posix.join(h.real("/tmp"), user)])];
}

/**
 * A worker's own temp folder, its TMPDIR: always one Claude Code's sandbox can make its bridge sockets
 * in, the same for the same project and agent, and different for different ones.
 */
export function workerTmpDir(root: string, agent: string, host?: SocketHost): string {
  const h = host ?? thisHost();
  const inCache = path.join(sessionCacheDir(root, agent), "tmp");
  if (tmpFits(inCache, h.platform)) return inCache;
  const candidates = tmpCandidates(h.real(root), agent, host);
  const fit = candidates.find((c) => tmpFits(c, h.platform));
  // Unreachable while /tmp is short: its candidate is under 70 bytes.
  if (!fit) throw new Error(`No temp folder for ${agent} leaves room for the sandbox's sockets within this system's limit of ${socketLimit(h.platform)} bytes (tried ${[inCache, ...candidates].join(", ")}).`);
  return fit;
}

/** The folders in the per-user roots workerTmpDir may choose for `agent` of the project whose real path is `real`. */
function tmpCandidates(real: string, agent: string, host?: SocketHost): string[] {
  const names = [...(PLAIN.test(agent) && agent !== "." && agent !== ".." ? [agent] : []), `h-${hash(agent)}`];
  return workerTmpRoots(host).flatMap((r) => names.map((n) => path.posix.join(r, hash(real), n)));
}

/**
 * Whether `dir` is a temp folder workerTmpDir may give `agent` of the project at `root` (#617). A
 * hook reads the worker's TMPDIR from its environment; this holds it to that agent's own folder.
 */
export function isWorkerTmpOf(root: string, agent: string, dir: string, host?: SocketHost): boolean {
  const h = host ?? thisHost();
  return dir === path.join(sessionCacheDir(root, agent), "tmp") || tmpCandidates(h.real(root), agent, host).includes(dir);
}

/**
 * Make the per-user roots before any session's sandbox is planned, so every plan can hide them (a
 * missing one is not hidden, and a deny of a missing path leaves a placeholder there, #392). One that
 * fails its check is left to the worker start that needs it, which says what is wrong.
 */
export function prepareWorkerTmpRoots(host?: SocketHost): void {
  for (const r of workerTmpRoots(host)) {
    try {
      privateFolderProblem(r, host ?? thisHost());
    } catch {
      // Checked again, and told, when a worker's temp folder needs it.
    }
  }
}

/** The per-user root `tmp` is in, or undefined for one in the agent cache. */
function rootOf(tmp: string, host: SocketHost | undefined): string | undefined {
  return workerTmpRoots(host).find((r) => path.posix.dirname(path.posix.dirname(tmp)) === r);
}

/**
 * Make a worker's temp folder ready for a new session. In a per-user root it is made fresh, empty and
 * 0700, after the root and the project's folder are checked: a link, another user's folder or one open
 * to others is refused with what to do. In the agent cache the plan's mkdirs make it, as before.
 */
export function prepareWorkerTmp(tmp: string, host?: SocketHost): void {
  const h = host ?? thisHost();
  const root = rootOf(tmp, host);
  if (!root) return;
  // Another project's last worker may remove the project's folder between the check and the make
  // (removeWorkerTmp): then the folders are checked and made again.
  for (let attempt = 0; ; attempt++) {
    for (const d of [root, path.posix.dirname(tmp)]) {
      const why = privateFolderProblem(d, h);
      if (why) throw new Error(`Orchid's folder for workers' temp files ${d} ${why}, so no worker starts with it. Remove ${d} and start the worker again.`);
    }
    // What a session before this one left: a temp folder starts empty, and a link put in its place is removed, never followed.
    rmSync(tmp, { recursive: true, force: true });
    let why: string | undefined;
    try {
      why = privateFolderProblem(tmp, h);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && attempt < 3) continue;
      throw err;
    }
    if (why) throw new Error(`Orchid's temp folder for this worker ${tmp} ${why}, so it does not start. Remove ${tmp} and start the worker again.`);
    return;
  }
}

/**
 * Remove a worker's temp folder in a per-user root when its session has ended, and its project's folder
 * once that is empty. Never one in the agent cache.
 */
export function removeWorkerTmp(tmp: string, host?: SocketHost): void {
  if (!rootOf(tmp, host)) return;
  try {
    rmSync(tmp, { recursive: true, force: true });
    // Fails while another worker of the project has its folder there, or is making one: that is fine.
    rmdirSync(path.posix.dirname(tmp));
  } catch {
    // A file a process of the session still holds: the next session of this worker empties it.
  }
}

/**
 * Every other worker's temp folder in the per-user roots, for a session whose own is `own`: the folders
 * of other projects whole, and this project's other workers' folders. A session that may write the
 * roots (an extraWrite of /tmp) still writes none of them.
 */
export function otherWorkerTmps(own: string, host?: SocketHost): string[] {
  const out: string[] = [];
  const dirs = (d: string) => {
    try {
      return readdirSync(d)
        .map((n) => path.posix.join(d, n))
        .filter((p) => lstatSync(p).isDirectory());
    } catch {
      return [];
    }
  };
  for (const root of workerTmpRoots(host)) {
    for (const project of dirs(root)) {
      if (project !== path.posix.dirname(own)) out.push(project);
      else out.push(...dirs(project).filter((p) => p !== own));
    }
  }
  return out;
}
