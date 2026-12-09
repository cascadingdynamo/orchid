import { spawn } from "node:child_process";
import { budget } from "../time-budget.js";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { orchidHome } from "../../src/update/update.js";
import { orchidSourceArgs, tempDir, tempRepo } from "../helpers.js";

/**
 * `orchid docs check | head -1` used to die with an unhandled EPIPE stack trace once `head` closed
 * the pipe (#271). The reader here closes its end before orchid writes anything, so every write
 * hits a closed pipe, the same as a reader that has already gone away.
 */
function runWithClosedPipe(which: "stdout" | "stderr", ...argv: string[]): Promise<{ code: number | null; other: string }> {
  const [node, args] = orchidSourceArgs(...argv);
  const child = spawn(node, args, { stdio: ["ignore", "pipe", "pipe"], cwd: tempRepo() });
  const closed = which === "stdout" ? child.stdout : child.stderr;
  const kept = which === "stdout" ? child.stderr : child.stdout;
  closed.destroy();
  let other = "";
  kept.setEncoding("utf8");
  kept.on("data", (d: string) => (other += d));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, other })));
}

describe("orchid with an output pipe that closes early", () => {
  it("ends with 141, as SIGPIPE would, and without a stack trace when stdout closes", async () => {
    const r = await runWithClosedPipe("stdout", "docs", "find", "line endings");
    expect(r.other).not.toContain("EPIPE");
    expect(r.other).toBe("");
    expect(r.code).toBe(141);
  }, budget(30_000, "starts the orchid CLI as a child process through tsx"));

  it("exits quietly when stderr closes", async () => {
    const r = await runWithClosedPipe("stderr", "no-such-command");
    expect(r.other).not.toContain("EPIPE");
    expect(r.code).not.toBeNull();
  }, budget(30_000, "starts the orchid CLI as a child process through tsx"));
});

/**
 * The daemon must outlive its terminal: a closed pipe on `orchid supervise`'s stdout neither stops
 * it nor ends it with 0 (which the keeper reads as a clean stop). Its output goes to a log file.
 */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

describe("orchid supervise with a closed stdout", () => {
  it("keeps running and writes its output to supervise.log", async () => {
    const repo = tempRepo();
    const state = tempDir();
    // LOCALAPPDATA too: on Windows Orchid's machine state lives there, not under XDG_STATE_HOME.
    const env = { ...process.env, XDG_STATE_HOME: state, LOCALAPPDATA: state, XDG_CONFIG_HOME: tempDir(), ORCHID_ACCOUNT_DB: path.join(state, "account.db") };
    const [node, initArgs] = orchidSourceArgs("init");
    await new Promise((resolve) => spawn(node, initArgs, { cwd: repo, env, stdio: "ignore" }).on("close", resolve));
    // The status page keeps a watch-only daemon running (nothing else holds it without Discord).
    const [, args] = orchidSourceArgs("supervise", "--no-discord", "--watch-only", "--no-keeper", "--dashboard", String(await freePort()));
    const child = spawn(node, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.destroy();
    let err = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => (err += d));
    let exit: number | null | undefined;
    child.on("exit", (code) => (exit = code));
    // Where the daemon keeps its log: the machine-state folder (orchidHome), on every platform.
    const log = path.join(orchidHome(env), "supervise.log");
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && exit === undefined && !existsSync(log)) await new Promise((r) => setTimeout(r, 200));
    // Still running a while after the pipe closed.
    await new Promise((r) => setTimeout(r, 1500));
    expect(exit, err).toBeUndefined();
    expect(readFileSync(log, "utf8")).toMatch(/output pipe closed .*keeps running/);
    child.kill("SIGTERM");
    await new Promise((r) => child.on("close", r));
    expect(err).not.toContain("EPIPE");
  }, budget(40_000, "starts orchid supervise as a child process and waits for its log"));
});
