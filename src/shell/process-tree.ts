import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { LINE_BREAK } from "../text/lines.js";
import { windowsProgram } from "./system-program.js";

/**
 * Stopping what a killed process leaves behind (#382 review, Windows CI). node's timeout kills only
 * the process it started. git starts its own children (a shell for an alias, a hook or a filter, a
 * remote helper, ssh, Git for Windows' launcher starting the real git), and those outlive the kill:
 * an orphan keeps the repository as its cwd, so Windows refuses to remove the folder, and on every
 * platform it keeps working on a repository Orchid has given up on.
 *
 * - POSIX, with no controlling terminal (the daemon, CI, a piped run): the process was started in
 *   its own process group (`detached`), so the whole group is sent SIGKILL, and the caller waits
 *   until no member is left.
 * - POSIX in a terminal: the process stays in Orchid's own group and session (ownGroup), so Ctrl-C
 *   and a closed terminal reach it and ssh can still ask for a passphrase or a host key. node's
 *   `detached` would setsid() it away from the terminal. What it started is not stopped then, and the failure says so: the
 *   owner is there to see it.
 * - Windows: there are no process groups, and a dead parent's children aren't reparented, so its
 *   descendants are found by parent process id (started after it, and before it died, so a reused
 *   id never matches), stopped with `taskkill /F` by its absolute path, and the list read again for
 *   any child started between the list and the kill.
 *
 * The wait is bounded (LEFTOVER_WAIT_MS): a member that never goes (a zombie no one reaps) costs that
 * long, never forever. What could not be stopped, or listed, is said (Leftovers), never passed over.
 */

/** How long to wait for what was stopped to be gone. */
export const LEFTOVER_WAIT_MS = 5000;

/** Whether a terminal can be opened: `/dev/tty` opens only for a process with a controlling terminal (the test ssh makes). */
export function controllingTerminal(tryOpen: (file: string) => void = (f) => closeSync(openSync(f, "r"))): boolean {
  try {
    tryOpen("/dev/tty");
    return true;
  } catch {
    return false;
  }
}

/** For tests: the terminal answer to use instead of the real one. */
let terminalForTests: boolean | undefined;

/**
 * Whether a git started now gets its own process group, so what it starts can be stopped with it:
 * POSIX only (Windows has none to give), and only with no controlling terminal. In a terminal git
 * stays in Orchid's group (Ctrl-C, a closed terminal and ssh's prompts reach it), at the cost that
 * a git stopped at its budget there may leave what it started running.
 *
 * Asked again at every git start (one open and close of /dev/tty), never remembered: a process
 * loses its controlling terminal when that terminal closes (`orchid daemon & disown`, `nohup`), and
 * a remembered "in a terminal" would leave every git's children unstopped for the daemon's life.
 * `terminalNow` is the check itself, for tests.
 */
export function ownGroup(platform: NodeJS.Platform = process.platform, terminalNow: () => boolean = controllingTerminal): boolean {
  if (platform === "win32") return false;
  return !(terminalForTests ?? terminalNow());
}

/** For tests: answer as if this process had a controlling terminal (`true`) or none (`false`), until the returned function puts it back. */
export function setTerminalForTests(next: boolean): () => void {
  const was = terminalForTests;
  terminalForTests = next;
  return () => {
    terminalForTests = was;
  };
}

/** What a stop left: nothing, or a plain note of what may still be running. */
export type Leftovers = { gone: true } | { gone: false; note: string };

const GONE: Leftovers = { gone: true };
/** A POSIX process in Orchid's own group (a terminal): only it was stopped, so what it started is unknown. */
const SHARED_GROUP: Leftovers = { gone: false, note: "what it started may still be running (Orchid runs in a terminal, so it stops only the program itself)" };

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

/** Every process now, from the system's own list (CIM, through Windows PowerShell by its absolute path); null when it can't be read. */
function windowsProcesses(): WinProcess[] | null {
  const r = spawnSync(
    windowsProgram("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    // Encoded (UTF-16LE, base64), so no quote in the script depends on how the command line is split.
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(LIST_SCRIPT, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  if (r.error || r.status !== 0) return null;
  const list = String(r.stdout ?? "")
    .split(LINE_BREAK)
    .map((l) => /^(\d+) (\d+) (\d+)$/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), started: fromFileTime(m[3]!) }));
  // Every system has processes: an empty list is a list that failed.
  return list.length ? list : null;
}

/**
 * Slack on the clocks compared, before a start: the start time Orchid measured and the one Windows
 * recorded. Only before: a child started after its parent died is a reused id's, never its own.
 */
const CLOCK_SLACK_MS = 100;

/** A process whose children are looked for: its id, and when it started and ended (or was killed). */
export interface Root {
  pid: number;
  startedAt: number;
  endedAt: number;
}

/**
 * The descendants of `roots`, each a process that ran from `startedAt` to `endedAt`: its children
 * started in that window (an id reused after it died has none), and theirs started after them.
 */
export function descendantsOfAll(all: WinProcess[], roots: Root[]): WinProcess[] {
  const rootIds = new Set(roots.map((r) => r.pid));
  const found: WinProcess[] = all.filter((p) => !rootIds.has(p.pid) && roots.some((r) => p.parent === r.pid && p.started >= r.startedAt - CLOCK_SLACK_MS && p.started <= r.endedAt));
  for (let i = 0; i < found.length; i++) {
    const parent = found[i]!;
    for (const p of all) if (p.parent === parent.pid && p.started >= parent.started - CLOCK_SLACK_MS && !rootIds.has(p.pid) && !found.some((f) => f.pid === p.pid)) found.push(p);
  }
  return found;
}

/** The descendants of `root`, a process that ran from `startedAt` to `endedAt`: their ids. */
export function descendantsOf(all: WinProcess[], root: number, startedAt: number, endedAt: number): number[] {
  return descendantsOfAll(all, [{ pid: root, startedAt, endedAt }]).map((p) => p.pid);
}

/** The note for what a stop left running. */
const stillRunning = (n: number | undefined): Leftovers => ({ gone: false, note: `${n === undefined ? "some processes" : n === 1 ? "1 process" : `${n} processes`} it started may still be running` });
/** The note for a list that could not be read. */
const UNLISTED: Leftovers = { gone: false, note: "Orchid could not list what it started, which may still be running" };

/** Stop these Windows processes by id (taskkill /F, its own children not walked: their ids are unchecked). */
function taskkill(pids: number[]): void {
  spawnSync(windowsProgram("System32\\taskkill.exe"), ["/F", ...pids.flatMap((p) => ["/PID", String(p)])], { stdio: "ignore", timeout: 30_000, windowsHide: true });
}

/**
 * Stop everything a process Orchid killed left running, and wait (bounded) until it is gone.
 * `pid` is the killed process, started at `startedAt` (Date.now()); `group` whether it was started
 * in its own process group (POSIX, ownGroup). A POSIX process in Orchid's own group is left as it
 * is: there is no group of its own to stop, and `-pid` could name another's.
 */
export function stopLeftovers(pid: number | undefined, startedAt: number, group: boolean, wait: number = LEFTOVER_WAIT_MS): Leftovers {
  if (!pid || pid <= 0) return GONE;
  const endedAt = Date.now();
  if (process.platform !== "win32") {
    if (!group) return SHARED_GROUP;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // No member left.
      return GONE;
    }
    return waitGone([-pid], wait) ? GONE : stillRunning(undefined);
  }
  const all = windowsProcesses();
  if (!all) return UNLISTED;
  const first = descendantsOfAll(all, [{ pid, startedAt, endedAt }]);
  if (!first.length) return GONE;
  taskkill(first.map((p) => p.pid));
  // A child one of them started between the list and the kill: read the list again, once.
  const killedAt = Date.now();
  const again = windowsProcesses();
  const late = again ? descendantsOfAll(again, first.map((p) => ({ pid: p.pid, startedAt: p.started, endedAt: killedAt }))) : [];
  if (late.length) taskkill(late.map((p) => p.pid));
  const stopped = [...first, ...late].map((p) => p.pid);
  if (!waitGone(stopped, wait)) return stillRunning(stopped.filter(alive).length);
  return again ? GONE : UNLISTED;
}
