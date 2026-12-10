import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FORCED_EXIT, PRESS_GAP_MS, STILL_STOPPING } from "../../src/process/stop-signals.js";
import { runningUserDirRecord } from "../../src/setup/user-paths.js";
import { tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * Ctrl+C twice, or once with a keeper (#517). In a terminal, Ctrl+C sends SIGINT to the whole
 * foreground process group: the keeper and its supervise child both get it, and the keeper sends
 * it on to the child as well. The child's handler was `process.once`, so the second SIGINT fell to
 * Node's default and killed it before its stop had cleared the lock.
 *
 * Guards, each with the built keeper and child in a process group of their own (as a terminal
 * gives a foreground job), machine state in temp folders, and a paused project (no Claude session
 * starts; a stand-in `claude` answers only `auth status`):
 * - two SIGINTs at the group at most 50 ms apart still stop cleanly: the lock and the running
 *   record cleared, "Stopping..." said once, exit 0;
 * - a start that hangs (a `gh` that never answers and ignores signals) is still stoppable from the
 *   keyboard: the first press waits for the start, the second says it is still stopping, the third
 *   forces the exit, with no SIGKILL.
 */
/** The built CLI: a keeper started from source would start its child without tsx. */
const built = (...argv: string[]): [string, string[]] => [process.execPath, [path.resolve("dist/cli/main.js"), ...argv]];

const run = (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) =>
  new Promise<number | null>((resolve) => {
    const [node, args] = built(...argv);
    spawn(node, args, { cwd, env, stdio: "ignore" }).on("close", resolve);
  });

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A temp repo, inited and paused, with its own HOME and machine state, and a stand-in `claude`. */
async function pausedProject(extraBin: Record<string, string> = {}) {
  const repo = tempRepo();
  const dir = tempDir();
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const scripts = { claude: `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'\n`, ...extraBin };
  for (const [name, text] of Object.entries(scripts)) {
    writeFileSync(path.join(bin, name), text);
    chmodSync(path.join(bin, name), 0o755);
  }
  const home = path.join(dir, "home");
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_DATA_HOME: path.join(dir, "data"),
    ORCHID_ACCOUNT_DB: path.join(dir, "state", "account.db"),
    ORCHID_ENV_FILE: path.join(dir, ".env"),
  };
  for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ORCHID_ROOT", "ORCHID_DIR", "GH_TOKEN", "GITHUB_TOKEN"]) delete env[k];
  expect(await run(repo, env, "init")).toBe(0);
  expect(await run(repo, env, "pause")).toBe(0);
  return { repo, dir, home, env, lock: path.join(repo, ".orchid", "supervisor.json") };
}

/** `orchid supervise --no-discord` (with or without its keeper) in a process group of its own. */
function supervise(repo: string, env: NodeJS.ProcessEnv, ...extra: string[]) {
  const [node, args] = built("supervise", "--no-discord", ...extra);
  const proc: ChildProcess = spawn(node, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const out = { text: "" };
  proc.stdout!.on("data", (d) => (out.text += String(d)));
  proc.stderr!.on("data", (d) => (out.text += String(d)));
  let exited = false;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.on("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    }),
  );
  /** SIGINT to every process in the group: Ctrl+C at the terminal. */
  const ctrlC = () => {
    try {
      process.kill(-proc.pid!, "SIGINT");
    } catch {
      // The whole group already gone: the checks say how it ended.
    }
  };
  const until = async (ok: () => boolean, ms: number) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !exited && !ok()) await pause(5);
  };
  const killGroup = () => {
    try {
      process.kill(-proc.pid!, "SIGKILL");
    } catch {
      // Already gone.
    }
  };
  return { proc, out, exit, ctrlC, until, killGroup, exited: () => exited };
}

describe.skipIf(process.platform === "win32")("orchid supervise under repeated SIGINTs (#517)", () => {
  it("two SIGINTs 50 ms apart stop once and cleanly: exit 0, lock cleared, one stop", async () => {
    const p = await pausedProject();
    const s = supervise(p.repo, p.env);
    try {
      await s.until(() => existsSync(p.lock) && /paused: nothing runs/.test(s.out.text), 40_000);
      expect(existsSync(p.lock), s.out.text).toBe(true);
      expect(existsSync(runningUserDirRecord(p.home)), s.out.text).toBe(true);
      // Ctrl+C at the terminal, twice, at most 50 ms apart. The second goes as soon as the child
      // says it is stopping, so it lands inside the stop (the terminal's and the keeper's copies of
      // the first can merge into one signal).
      s.ctrlC();
      await s.until(() => s.out.text.includes("Stopping..."), 50);
      const lockAtSecond = existsSync(p.lock);
      s.ctrlC();
      const { code, signal } = await s.exit;
      await pause(100);
      // The whole stop ran, once: the lock cleared, and the record of the running user folder (the
      // stop's last step, removed only by the process that wrote it) gone.
      expect(existsSync(p.lock), s.out.text).toBe(false);
      expect(existsSync(runningUserDirRecord(p.home)), s.out.text).toBe(false);
      expect(s.out.text.split("Stopping...").length - 1, s.out.text).toBe(1);
      expect(s.out.text).not.toContain(STILL_STOPPING);
      // The keeper ends with 0. A SIGINT that lands while a Node process is already exiting (its
      // signal handlers torn down) ends it with that signal instead: allowed only when the stop had
      // already finished (the lock gone) when the second signal was sent.
      const ok = code === 0 || (!lockAtSecond && code === null && signal === "SIGINT");
      expect(ok, `${s.out.text}\nkeeper: ${code} ${signal}, lock at the second signal: ${lockAtSecond}`).toBe(true);
    } finally {
      if (!s.exited()) s.killGroup();
    }
  }, budget(60_000, "starts the built orchid init, pause and a keeper with its supervise child"));

  it.each([
    ["with its keeper", []],
    ["without a keeper", ["--no-keeper"]],
  ])("a start that hangs stops on the third deliberate Ctrl+C, %s, with no SIGKILL", async (_, extra) => {
    // A GitHub project, and a `gh` that never answers and ignores signals: the start waits on it.
    const p = await pausedProject();
    const ghCalled = path.join(p.dir, "gh-called");
    // The trap comes first: a SIGINT between the marker and the trap would end gh, and the start with it.
    writeFileSync(path.join(p.dir, "bin", "gh"), `#!/bin/sh\ntrap "" INT TERM\necho "$@" >> '${ghCalled}'\nsleep 120\n`);
    chmodSync(path.join(p.dir, "bin", "gh"), 0o755);
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/demo.git"], { cwd: p.repo });
    const config = path.join(p.repo, "orchid.config.json");
    const c = JSON.parse(readFileSync(config, "utf8")) as { github?: object };
    writeFileSync(config, JSON.stringify({ ...c, github: { ...c.github, repo: "example/demo" } }, null, 2));
    const s = supervise(p.repo, p.env, ...extra);
    try {
      await s.until(() => existsSync(ghCalled), 40_000);
      expect(existsSync(ghCalled), s.out.text).toBe(true);
      s.ctrlC();
      await s.until(() => s.out.text.includes("Stopping once the start finishes..."), 5_000);
      expect(s.out.text).toContain("Stopping once the start finishes...");
      await pause(PRESS_GAP_MS + 200);
      // Still waiting on the start: an exit here means the start ended some other way (said below).
      expect(s.exited(), `exited after one press: ${await Promise.race([s.exit.then((e) => JSON.stringify(e)), pause(0).then(() => "")])}\n${s.out.text}`).toBe(false);
      s.ctrlC();
      await s.until(() => s.out.text.includes(STILL_STOPPING), 5_000);
      expect(s.out.text, `exited: ${s.exited()}`).toContain(STILL_STOPPING);
      expect(s.exited(), s.out.text).toBe(false);
      await pause(PRESS_GAP_MS + 200);
      s.ctrlC();
      const ended = await Promise.race([s.exit, pause(10_000).then(() => undefined)]);
      expect(ended, s.out.text).toBeDefined();
      // Without a keeper the forced exit is the process's own; a keeper asked to stop ends with 0.
      expect(ended!.code, s.out.text).toBe(extra.length ? FORCED_EXIT : 0);
      expect(s.out.text.split(STILL_STOPPING).length - 1, s.out.text).toBe(1);
    } finally {
      // The stand-in `gh` ignores signals and outlives the forced exit: cleared here.
      s.killGroup();
    }
  }, budget(70_000, "starts the built orchid init, pause and supervise, then waits out two gaps between presses"));
});
