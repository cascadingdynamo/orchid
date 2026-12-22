import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { userDirCheck } from "../../src/setup/doctor.js";
import { runningUserDirRecord } from "../../src/setup/user-paths.js";
import { tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * A daemon whose projects are all watch-only ran no supervisor, session or bot, so nothing held
 * its event loop: it printed "watching" and exited 13, Node's "unsettled top-level await" (#515).
 * The daemon now holds itself open until stopped; these run the built CLI as the owner does.
 */
const MAIN = path.resolve("dist/cli/main.js");

/** A temp home and an initialised repo with one watch-only project, and a way to start the built CLI there. */
async function watchOnlySetup() {
  const repo = tempRepo();
  const home = tempDir();
  const state = tempDir();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: path.join(home, ".config"), ORCHID_ACCOUNT_DB: path.join(state, "account.db") };
  await new Promise((resolve) => spawn(process.execPath, [MAIN, "init"], { cwd: repo, env, stdio: "ignore" }).on("close", resolve));
  const projects = path.join(tempDir(), "projects.json");
  writeFileSync(projects, JSON.stringify([{ name: "watched", root: repo, supervise: false }]));
  const start = (...extra: string[]) => {
    const child = spawn(process.execPath, [MAIN, "supervise", "--no-discord", "--projects", projects, ...extra], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    const run = { child, out: "", exit: undefined as number | null | undefined, closed: undefined as unknown as Promise<void> };
    for (const s of [child.stdout, child.stderr]) {
      s.setEncoding("utf8");
      s.on("data", (d: string) => (run.out += d));
    }
    run.closed = new Promise<void>((resolve) => child.on("close", (code) => ((run.exit = code), resolve())));
    return run;
  };
  return { home, env, start };
}

// Windows has no SIGTERM to send a process; test/daemon/keep-alive.test.ts covers the hold there.
describe.skipIf(process.platform === "win32")("orchid supervise with only watch-only projects", () => {
  it("stays up until stopped, then stops cleanly on SIGTERM", async () => {
    const { home, env, start } = await watchOnlySetup();
    const run = start();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && run.exit === undefined && !run.out.includes("[watched] watching")) await new Promise((r) => setTimeout(r, 100));
    expect(run.out).toContain("[watched] watching");
    const record = runningUserDirRecord(env, process.platform, home);
    expect(existsSync(record), run.out).toBe(true);

    await new Promise((r) => setTimeout(r, 3_000));
    expect(run.exit, run.out).toBeUndefined();
    // The same daemon all along: the keeper never had to restart one that exited.
    expect(run.out).not.toMatch(/restarting/);

    run.child.kill("SIGTERM");
    await run.closed;
    expect(run.exit, run.out).toBe(0);
    expect(run.out).not.toContain("unsettled top-level await");
    expect(run.out).not.toMatch(/restarting/);
    // The clean stop took its running record away, so the doctor has no stale record to warn about.
    expect(existsSync(record), run.out).toBe(false);
    expect(userDirCheck(env, process.platform, home)).toBeUndefined();
  }, budget(40_000, "starts the built orchid init and supervise as child processes and runs the daemon 3 s"));

  it("stops cleanly on SIGINT (Ctrl+C) and leaves no running record for the doctor to warn about (#495)", async () => {
    const { home, env, start } = await watchOnlySetup();
    const run = start();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && run.exit === undefined && !run.out.includes("[watched] watching")) await new Promise((r) => setTimeout(r, 100));
    expect(run.out).toContain("[watched] watching");
    const record = runningUserDirRecord(env, process.platform, home);
    expect(existsSync(record), run.out).toBe(true);

    run.child.kill("SIGINT");
    await run.closed;
    expect(run.exit, run.out).toBe(0);
    expect(existsSync(record), run.out).toBe(false);
    expect(userDirCheck(env, process.platform, home)).toBeUndefined();
  }, budget(40_000, "starts the built orchid init and supervise as child processes and stops the daemon with SIGINT"));

  it("a failure after the daemon started stops it and exits 1, never held open (#515 review)", async () => {
    const { start } = await watchOnlySetup();
    // The dashboard's port is taken: its start fails after startDaemon returned.
    const taken: Server = await new Promise((resolve) => {
      const s = createServer().listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const { port } = taken.address() as { port: number };
      const run = start("--child", "--dashboard", String(port));
      const timedOut = await Promise.race([run.closed.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 15_000))]);
      if (timedOut) run.child.kill("SIGKILL");
      expect(timedOut, run.out).toBe(false);
      expect(run.out).toContain("[watched] watching");
      expect(run.out).toContain("EADDRINUSE");
      expect(run.out).not.toMatch(/Dashboard on http|Dashboard link ready/);
      expect(run.exit, run.out).toBe(1);
    } finally {
      await new Promise((r) => taken.close(r));
    }
  }, budget(40_000, "starts the built orchid init and supervise as child processes"));
});
