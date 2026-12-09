import { spawnSync } from "node:child_process";
import { LINE_BREAK } from "../text/lines.js";
import { windowsProgram } from "./system-program.js";

/**
 * Stopping what a killed process leaves behind (#382 review, Windows CI). node's timeout kills only
 * the process it started. git starts its own children (a shell for an alias, a hook or a filter, a
 * remote helper, ssh, Git for Windows' launcher starting the real git), and those outlive the kill:
 * an orphan keeps the repository as its cwd, so Windows refuses to remove the folder, and on every
 * platform it keeps working on a repository Orchid has given up on.
 *
 * - POSIX: the process was started in its own process group (`detached`), so the whole group is
 *   sent SIGKILL, and the caller waits until no member is left.
 * - Windows: there are no process groups, and a dead parent's children aren't reparented, so its
 *   descendants are found by parent process id (started after it, and before it died, so a reused
 *   id never matches), then stopped with `taskkill /T /F` by its absolute path, and waited for.
 *
 * The wait is bounded (LEFTOVER_WAIT_MS): a member that never goes (a zombie no one reaps) costs that
 * long, never forever.
 */

/** How long to wait for what was stopped to be gone. */
export const LEFTOVER_WAIT_MS = 5000;

/** Whether a process started this way gets its own process group: POSIX only (Windows has none to give). */
export const OWN_GROUP = process.platform !== "win32";

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Whether `pid` (a negative one: a process group) still has a live process. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, under another user.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Wait until none of `pids` is alive, or `ms` has passed. Whether all of them went. */
function waitGone(pids: number[], ms: number): boolean {
  const until = Date.now() + ms;
  for (;;) {
    if (!pids.some(alive)) return true;
    if (Date.now() >= until) return false;
    pause(20);
  }
}

/** One Windows process: its id, its parent's, and when it started (ms since the epoch). */
export interface WinProcess {
  pid: number;
  parent: number;
  started: number;
}

/** Windows FILETIME (100 ns since 1601) to ms since the epoch. */
const fromFileTime = (ft: string): number => Number(BigInt(ft) / 10_000n) - 11_644_473_600_000;

/** One line per process: its id, its parent's, and its start as a FILETIME. */
const LIST_SCRIPT = 'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" } }';

/** Every process now, from the system's own list (CIM, through Windows PowerShell by its absolute path). */
function windowsProcesses(): WinProcess[] {
  const r = spawnSync(
    windowsProgram("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    // Encoded (UTF-16LE, base64), so no quote in the script depends on how the command line is split.
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(LIST_SCRIPT, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  return String(r.stdout ?? "")
    .split(LINE_BREAK)
    .map((l) => /^(\d+) (\d+) (\d+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), started: fromFileTime(m[3]!) }));
}

/** Slack on the clocks compared: the start time Orchid measured and the one Windows recorded. */
const CLOCK_SLACK_MS = 1000;

/**
 * The descendants of `root`, a process that ran from `startedAt` to `endedAt`: its children started
 * in that window (an id reused after it died has none), and theirs started after them.
 */
export function descendantsOf(all: WinProcess[], root: number, startedAt: number, endedAt: number): number[] {
  const found: WinProcess[] = all.filter((p) => p.parent === root && p.pid !== root && p.started >= startedAt - CLOCK_SLACK_MS && p.started <= endedAt + CLOCK_SLACK_MS);
  for (let i = 0; i < found.length; i++) {
    const parent = found[i]!;
    for (const p of all) if (p.parent === parent.pid && p.started >= parent.started - CLOCK_SLACK_MS && !found.some((f) => f.pid === p.pid)) found.push(p);
  }
  return found.map((p) => p.pid);
}

/**
 * Stop everything a process Orchid killed left running, and wait (bounded) until it is gone.
 * `pid` is the killed process, started at `startedAt` (Date.now()) in its own group on POSIX.
 * Whether nothing was left once it returns.
 */
export function stopLeftovers(pid: number | undefined, startedAt: number, wait: number = LEFTOVER_WAIT_MS): boolean {
  if (!pid || pid <= 0) return true;
  const endedAt = Date.now();
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // No member left.
      return true;
    }
    return waitGone([-pid], wait);
  }
  const left = descendantsOf(windowsProcesses(), pid, startedAt, endedAt);
  if (!left.length) return true;
  // /T takes each one's own children too, started since the list was read.
  spawnSync(windowsProgram("System32\\taskkill.exe"), ["/F", "/T", ...left.flatMap((p) => ["/PID", String(p)])], { stdio: "ignore", timeout: 30_000, windowsHide: true });
  return waitGone(left, wait);
}
