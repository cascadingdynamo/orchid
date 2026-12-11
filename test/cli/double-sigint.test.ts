import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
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
async function pausedProject(extraBin: Record<string, string> = {}, o: { paused?: boolean } = {}) {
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
  if (o.paused !== false) expect(await run(repo, env, "pause")).toBe(0);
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
      expect(existsSync(runningUserDirRecord(p.env, process.platform, p.home)), s.out.text).toBe(true);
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
      expect(existsSync(runningUserDirRecord(p.env, process.platform, p.home)), s.out.text).toBe(false);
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

/** The orchestrator sessions in a project's ledger, and how each ended (null: still open). */
function sessions(repo: string): { id: string; end_reason: string | null }[] {
  const db = new DatabaseSync(path.join(repo, ".orchid", "orchid.db"), { readOnly: true });
  try {
    return db.prepare("SELECT id, end_reason FROM sessions WHERE role IS NULL OR role = 'orchestrator' ORDER BY started_at").all() as { id: string; end_reason: string | null }[];
  } finally {
    db.close();
  }
}

/**
 * A stand-in `claude` an orchestrator session can start on: it answers `auth status`, and for a
 * session it stays up, reading its input and answering nothing, until it is closed.
 */
const sessionClaude = `#!/bin/sh\ncase "$1" in auth) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'; exit 0;; esac\nexec '${process.execPath}' -e 'process.stdin.resume()'\n`;

describe.skipIf(process.platform === "win32")("one Ctrl+C reaching supervise twice, in a whole lifecycle (#517 after #499)", () => {
  it("the terminal's copy and the keeper's forward landing in the stop: the session ends as a stop, the record goes, the next start finds no crash", async () => {
    const p = await pausedProject({ claude: sessionClaude }, { paused: false });
    const record = runningUserDirRecord(p.env, process.platform, p.home);
    // The keeper's forwarded copy of the press lands as the child's stop begins, every time: a
    // preload in the child sends it the moment the child says "Stopping..." (on a real terminal
    // it lands anywhere in the stop, as the race allows; 3 runs in 4 on main before this fix).
    const preload = path.join(p.dir, "late-copy.mjs");
    writeFileSync(
      preload,
      `if (process.argv.includes("--child")) {
  const write = process.stdout.write.bind(process.stdout);
  let sent = false;
  process.stdout.write = (chunk, ...rest) => {
    const done = write(chunk, ...rest);
    if (!sent && String(chunk).startsWith("Stopping...")) {
      sent = true;
      process.kill(process.pid, "SIGINT");
    }
    return done;
  };
}
`,
    );
    const s = supervise(p.repo, { ...p.env, NODE_OPTIONS: `${p.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(preload).href}`.trim() });
    try {
      await s.until(() => existsSync(p.lock) && existsSync(path.join(p.repo, ".orchid", "orchid.db")) && sessions(p.repo).some((r) => r.end_reason === null), 40_000);
      expect(sessions(p.repo).filter((r) => r.end_reason === null), s.out.text).toHaveLength(1);
      expect(existsSync(record), s.out.text).toBe(true);
      // One Ctrl+C: the terminal's SIGINT to the group (keeper and child); the keeper sends it on.
      s.ctrlC();
      const { code, signal } = await s.exit;
      expect({ code, signal }, s.out.text).toEqual({ code: 0, signal: null });
      // The whole stop ran: the session recorded as stopped, the lock and the record gone.
      expect(sessions(p.repo).map((r) => r.end_reason), s.out.text).toEqual(["stop"]);
      expect(existsSync(p.lock), s.out.text).toBe(false);
      expect(existsSync(record), s.out.text).toBe(false);
      expect(s.out.text.split("Stopping...").length - 1, s.out.text).toBe(1);
    } finally {
      if (!s.exited()) s.killGroup();
    }
    // The next start finds nothing to mark crashed.
    const next = supervise(p.repo, p.env, "--no-keeper");
    try {
      await next.until(() => existsSync(p.lock) && sessions(p.repo).some((r) => r.end_reason === null), 40_000);
      expect(next.out.text).not.toContain("marked them crashed");
      expect(sessions(p.repo).map((r) => r.end_reason), next.out.text).toEqual(["stop", null]);
      next.ctrlC();
      expect((await next.exit).code, next.out.text).toBe(0);
    } finally {
      if (!next.exited()) next.killGroup();
    }
  }, budget(90_000, "starts the built orchid init and supervise twice, each with an orchestrator session"));

  it.each([
    ["a clean stop", false],
    ["a start that fails after the daemon is up (its dashboard port taken)", true],
  ])("a signal the moment the stop handlers go leaves nothing behind: %s (#580)", async (_, portTaken) => {
    const p = await pausedProject();
    // The worst place for a late copy of Ctrl+C: a preload sends it as the SIGINT handler comes off,
    // when Node's default ends the process there and then. Nothing may be left to do by that point.
    const preload = path.join(p.dir, "late-signal.mjs");
    const sent = path.join(p.dir, "sent");
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";
const off = process.off.bind(process);
process.off = (event, handler) => {
  const r = off(event, handler);
  if (event === "SIGINT" && process.listenerCount("SIGINT") === 0) {
    writeFileSync(${JSON.stringify(sent)}, "");
    process.kill(process.pid, "SIGINT");
  }
  return r;
};
`,
    );
    const env = { ...p.env, NODE_OPTIONS: `${p.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(preload).href}`.trim() };
    const taken = createServer();
    await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
    const { port } = taken.address() as AddressInfo;
    const s = supervise(p.repo, env, "--no-keeper", ...(portTaken ? ["--dashboard", String(port)] : []));
    try {
      if (!portTaken) {
        await s.until(() => existsSync(p.lock) && /paused: nothing runs/.test(s.out.text), 40_000);
        s.ctrlC();
      }
      await s.exit;
      expect(existsSync(sent), s.out.text).toBe(true);
      if (portTaken) expect(s.out.text).toContain("EADDRINUSE");
      expect(existsSync(p.lock), s.out.text).toBe(false);
      expect(existsSync(runningUserDirRecord(p.env, process.platform, p.home)), s.out.text).toBe(false);
    } finally {
      taken.close();
      if (!s.exited()) s.killGroup();
    }
  }, budget(60_000, "starts the built orchid init, pause and supervise"));

  it("a stop while the dashboard starts (the daemon already up) waits for the start, then stops cleanly", async () => {
    const p = await pausedProject();
    const record = runningUserDirRecord(p.env, process.platform, p.home);
    // The daemon is up and the page is on its way: a preload holds the page's listen on its port
    // until the test lets it go (the event loop runs meanwhile), so the signal lands in that window.
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const hold = path.join(p.dir, "hold");
    const preload = path.join(p.dir, "hold-listen.mjs");
    writeFileSync(
      preload,
      `import net from "node:net";
import { existsSync, writeFileSync } from "node:fs";
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (args[0] !== ${port}) return listen.apply(this, args);
  writeFileSync(${JSON.stringify(hold + ".reached")}, "");
  const go = () => (existsSync(${JSON.stringify(hold + ".go")}) ? listen.apply(this, args) : setTimeout(go, 10));
  go();
  return this;
};
`,
    );
    const env = { ...p.env, NODE_OPTIONS: `${p.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(preload).href}`.trim() };
    const s = supervise(p.repo, env, "--no-keeper", "--dashboard", String(port));
    try {
      await s.until(() => existsSync(hold + ".reached"), 40_000);
      expect(existsSync(hold + ".reached"), s.out.text).toBe(true);
      // The daemon is up and holds its lock; the page is not served yet.
      expect(existsSync(p.lock), s.out.text).toBe(true);
      s.ctrlC();
      await s.until(() => s.out.text.includes("Stopping once the start finishes..."), 5_000);
      expect(s.out.text, `exited: ${s.exited()}`).toContain("Stopping once the start finishes...");
      expect(s.exited(), s.out.text).toBe(false);
      writeFileSync(hold + ".go", "");
      const { code, signal } = await s.exit;
      expect({ code, signal }, s.out.text).toEqual({ code: 0, signal: null });
      expect(s.out.text.split("Stopping...").length - 1, s.out.text).toBe(1);
      expect(existsSync(p.lock), s.out.text).toBe(false);
      expect(existsSync(record), s.out.text).toBe(false);
    } finally {
      writeFileSync(hold + ".go", "");
      if (!s.exited()) s.killGroup();
    }
  }, budget(60_000, "starts the built orchid init, pause and supervise with a dashboard held mid-start"));
});
