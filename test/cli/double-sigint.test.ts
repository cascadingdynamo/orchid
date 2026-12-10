import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runningUserDirRecord } from "../../src/setup/user-paths.js";
import { tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * Ctrl-C twice, or once with a keeper (#517). In a terminal, Ctrl-C sends SIGINT to the whole
 * foreground process group: the keeper and its supervise child both get it, and the keeper sends
 * it on to the child as well. The child's handler was `process.once`, so the second SIGINT fell to
 * Node's default and killed it before its stop had cleared the lock.
 *
 * Guard: the built keeper and child, in a process group of their own with machine state in temp
 * folders, get two SIGINTs at the whole group 50 ms apart (the terminal's delivery, twice) and
 * still stop cleanly: the lock and the running record cleared, "Stopping..." said once, exit 0. The project is paused, so
 * no Claude session starts; a stand-in `claude` answers only `auth status`.
 */
/** The built CLI: a keeper started from source would start its child without tsx. */
const built = (...argv: string[]): [string, string[]] => [process.execPath, [path.resolve("dist/cli/main.js"), ...argv]];

const run = (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) =>
  new Promise<number | null>((resolve) => {
    const [node, args] = built(...argv);
    spawn(node, args, { cwd, env, stdio: "ignore" }).on("close", resolve);
  });

describe.skipIf(process.platform === "win32")("orchid supervise under two SIGINTs (#517)", () => {
  it("stops once and cleanly: exit 0, lock cleared, one stop", async () => {
    const repo = tempRepo();
    const dir = tempDir();
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    // A stand-in agent CLI: logged in, and nothing else (the paused project starts no session).
    const claude = path.join(bin, "claude");
    writeFileSync(claude, `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'\n`);
    chmodSync(claude, 0o755);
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
    for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ORCHID_ROOT", "ORCHID_DIR"]) delete env[k];
    expect(await run(repo, env, "init")).toBe(0);
    expect(await run(repo, env, "pause")).toBe(0);

    const [node, args] = built("supervise", "--no-discord");
    // detached: a process group of its own, as a terminal gives a foreground job.
    const keeper = spawn(node, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let said = "";
    keeper.stdout.on("data", (d) => (said += String(d)));
    keeper.stderr.on("data", (d) => (said += String(d)));
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => keeper.on("close", (code, signal) => resolve({ code, signal })));
    let exited = false;
    void closed.then(() => (exited = true));
    try {
      const lock = path.join(repo, ".orchid", "supervisor.json");
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline && !exited && !(existsSync(lock) && /paused: nothing runs/.test(said))) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(lock), said).toBe(true);
      expect(existsSync(runningUserDirRecord(home)), said).toBe(true);
      // Ctrl-C at the terminal, twice: SIGINT to every process in the group, at most 50 ms apart.
      // The second goes as soon as the child says it is stopping, so it lands inside the stop
      // (the terminal's and the keeper's copies of the first can merge into one signal).
      process.kill(-keeper.pid!, "SIGINT");
      const second = Date.now() + 50;
      while (Date.now() < second && !said.includes("Stopping...")) await new Promise((r) => setTimeout(r, 2));
      try {
        process.kill(-keeper.pid!, "SIGINT");
      } catch {
        // The whole group already gone: the checks below say how it ended.
      }
      const { code, signal } = await closed;
      // The whole stop ran, once: the lock cleared, and the record of the running user folder (the
      // stop's last step, removed only by the process that wrote it) gone.
      expect(existsSync(lock), said).toBe(false);
      expect(existsSync(runningUserDirRecord(home)), said).toBe(false);
      expect(said.split("Stopping...").length - 1, said).toBe(1);
      // The keeper ends with 0. A SIGINT that lands while a Node process is already exiting (its
      // signal handlers torn down) ends it with that signal instead, after everything above is done:
      // only the keeper can be there when the child's stop is quicker than the 50 ms gap.
      expect(code === 0 || (code === null && signal === "SIGINT"), `${said}\nkeeper: ${code} ${signal}`).toBe(true);
    } finally {
      if (!exited) {
        try {
          process.kill(-keeper.pid!, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }, budget(60_000, "starts the built orchid init, pause and a keeper with its supervise child"));
});
