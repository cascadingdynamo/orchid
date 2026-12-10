import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runningUserDirRecord } from "../../src/setup/user-paths.js";
import { tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * A daemon whose projects are all watch-only ran no supervisor, session or bot, so nothing held
 * its event loop: it printed "watching" and exited 13, Node's "unsettled top-level await" (#515).
 * The built CLI, as the owner starts it (with its keeper): still up after 3 s, and SIGTERM stops
 * it with 0 and takes its running record away.
 */
const MAIN = path.resolve("dist/cli/main.js");

// Windows has no SIGTERM to send a process; test/daemon/keep-alive.test.ts covers the hold there.
describe.skipIf(process.platform === "win32")("orchid supervise with only watch-only projects", () => {
  it("stays up until stopped, then stops cleanly on SIGTERM", async () => {
    const repo = tempRepo();
    const home = tempDir();
    const state = tempDir();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: path.join(home, ".config"), ORCHID_ACCOUNT_DB: path.join(state, "account.db") };
    await new Promise((resolve) => spawn(process.execPath, [MAIN, "init"], { cwd: repo, env, stdio: "ignore" }).on("close", resolve));
    const projects = path.join(tempDir(), "projects.json");
    writeFileSync(projects, JSON.stringify([{ name: "watched", root: repo, supervise: false }]));

    const child = spawn(process.execPath, [MAIN, "supervise", "--no-discord", "--projects", projects], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [child.stdout, child.stderr]) {
      s.setEncoding("utf8");
      s.on("data", (d: string) => (out += d));
    }
    let exit: number | null | undefined;
    const closed = new Promise<void>((resolve) => child.on("close", (code) => ((exit = code), resolve())));
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && exit === undefined && !out.includes("[watched] watching")) await new Promise((r) => setTimeout(r, 100));
    expect(out).toContain("[watched] watching");
    const record = runningUserDirRecord(home);
    expect(existsSync(record), out).toBe(true);

    await new Promise((r) => setTimeout(r, 3_000));
    expect(exit, out).toBeUndefined();

    child.kill("SIGTERM");
    await closed;
    expect(exit, out).toBe(0);
    expect(out).not.toContain("unsettled top-level await");
    // The clean stop took its running record away.
    expect(existsSync(record), out).toBe(false);
  }, budget(40_000, "starts the built orchid init and supervise as child processes and runs the daemon 3 s"));
});
