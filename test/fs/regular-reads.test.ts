import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_FILE, ConfigError, loadConfig, projectBase } from "../../src/config.js";
import { BASE_PIN, readKept } from "../../src/git/base-kept.js";
import { startDaemon } from "../../src/daemon.js";
import { openSections } from "../../src/direction/intent.js";
import { SetupProblem } from "../../src/setup/setup-problem.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { readText, rewriteText } from "../../src/text/lines.js";
import { realShell, writeUpdateState } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * #514 (#317): a file an agent or the owner can replace (the roadmap, orchid.config.json, plans,
 * NOTES.md) is read only as a regular file. A named pipe there must never block Orchid's process,
 * and a folder must give a clear problem: a SetupProblem at start, one notice while running.
 *
 * A reader that still opens the pipe blocking would hang this worker for good, so each FIFO gets a
 * writer that, from RELEASE_MS on, ends every such wait (it opens and closes the pipe again and
 * again): a regression then fails on the time it took rather than hanging the suite.
 */
const RELEASE_MS = 8_000;
/** Far below RELEASE_MS: a read that waited for the writer took at least that long. */
const QUICK_MS = 4_000;

const writers: ChildProcess[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.kill("SIGKILL");
});

function mkfifo(file: string): void {
  rmSync(file, { recursive: true, force: true });
  const r = spawnSync("mkfifo", [file], { stdio: "pipe" });
  if (r.status !== 0) throw new Error(`mkfifo failed: ${String(r.stderr)}`);
  writers.push(spawn("sh", ["-c", `sleep ${RELEASE_MS / 1000}; while [ -p "$1" ]; do : > "$1"; done`, "sh", file], { stdio: "ignore" }));
}

function folder(file: string): void {
  rmSync(file, { recursive: true, force: true });
  mkdirSync(file);
}

async function timed<T>(f: () => T | Promise<T>): Promise<{ ms: number; value?: T; error?: unknown }> {
  const start = Date.now();
  try {
    const value = await f();
    return { ms: Date.now() - start, value };
  } catch (error) {
    return { ms: Date.now() - start, error };
  }
}

/**
 * Windows has no named pipes in the file system: only the folder cases run there.
 * `canBlock`: only a named pipe can make a read wait, so only it gets the time check. A folder
 * fails at once by nature, and a wall-clock limit on it would measure the machine, not Orchid
 * (a busy Windows runner took 4.5 s to start three projects).
 */
const KINDS = [
  ...(process.platform === "win32" ? [] : ([["a named pipe", mkfifo, true]] as const)),
  ["a folder", folder, false],
] as const;

/** For a kind that can block: the read did not wait for the pipe's writer. */
function noWait(ms: number, canBlock: boolean): void {
  if (canBlock) expect(ms).toBeLessThan(QUICK_MS);
}

const fifoOnly = it.skipIf(process.platform === "win32");

describe("reads of replaceable files take regular files only (#514)", () => {
  for (const [kind, make, canBlock] of KINDS) {
    it(`readText and rewriteText refuse ${kind} at once`, async () => {
      const file = path.join(tempRepo(), "NOTES.md");
      make(file);
      const read = await timed(() => readText(file));
      noWait(read.ms, canBlock);
      expect(read.error).toBeDefined();
      if (process.platform !== "win32") expect(String(read.error)).toContain("not a regular file");
      const rewrite = await timed(() => rewriteText(file, (t) => t + "x"));
      noWait(rewrite.ms, canBlock);
      expect(rewrite.error).toBeDefined();
    });

    it(`the base branch reads skip ${kind} at ${CONFIG_FILE} or the kept answer at once`, async () => {
      const root = tempRepo();
      mkdirSync(path.join(root, ".orchid"), { recursive: true });
      make(path.join(root, CONFIG_FILE));
      make(path.join(root, BASE_PIN));
      const kept = await timed(() => readKept(root));
      noWait(kept.ms, canBlock);
      expect(kept.value).toBeUndefined();
      const base = await timed(() => projectBase(root));
      noWait(base.ms, canBlock);
      expect(base.error).toBeUndefined();
    });

    it(`loadConfig names ${kind} at ${CONFIG_FILE} as a config problem`, async () => {
      const root = tempRepo();
      make(path.join(root, CONFIG_FILE));
      const r = await timed(() => loadConfig(root));
      noWait(r.ms, canBlock);
      expect(r.error).toBeInstanceOf(ConfigError);
      expect(String((r.error as Error).message)).toContain(`${CONFIG_FILE} is ${kind}`);
    });

    it(`start reports ${kind} at ROADMAP.md as a setup problem within seconds`, async () => {
      const root = tempRepo();
      make(path.join(root, "ROADMAP.md"));
      const r = await timed(() => startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} }));
      if (r.value) await r.value.stop();
      noWait(r.ms, canBlock);
      expect(r.error).toBeInstanceOf(SetupProblem);
      expect((r.error as Error).message).toContain(`ROADMAP.md is ${kind}`);
    });

    it(`start reports ${kind} at ${CONFIG_FILE} as a setup problem within seconds`, async () => {
      const root = tempRepo();
      make(path.join(root, CONFIG_FILE));
      const r = await timed(() => startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} }));
      if (r.value) await r.value.stop();
      noWait(r.ms, canBlock);
      expect(r.error).toBeInstanceOf(ConfigError);
      expect((r.error as Error).message).toContain(`${CONFIG_FILE} is ${kind}`);
    });

    it(`openSections skips ${kind} at the roadmap instead of failing the orchestrator's prompt`, async () => {
      const root = tempRepo();
      make(path.join(root, "ROADMAP.md"));
      writeFileSync(path.join(root, "TODO.md"), "# Todo\n\n## Open thing\n");
      const r = await timed(() => openSections(root));
      noWait(r.ms, canBlock);
      expect(r.error).toBeUndefined();
      expect(r.value).toEqual([{ file: "TODO.md", heading: "Open thing" }]);
    });

    it(`a multi-project daemon leaves out a project with ${kind} at its roadmap or config, and starts the others`, async () => {
      const bad = tempRepo();
      const worse = tempRepo();
      const good = tempRepo();
      make(path.join(bad, "ROADMAP.md"));
      make(path.join(worse, CONFIG_FILE));
      const lines: string[] = [];
      const r = await timed(() =>
        startDaemon({
          projects: [
            { name: "bad", root: bad },
            { name: "worse", root: worse },
            { name: "good", root: good },
          ],
          runner: new FakeSessionRunner(),
          pollMs: 0,
          watchMs: 0,
          log: (l) => lines.push(l),
        }),
      );
      try {
        noWait(r.ms, canBlock);
        expect(r.error).toBeUndefined();
        expect(r.value!.projects.map((p) => p.entry.name)).toEqual(["good"]);
        expect(lines.filter((l) => l.startsWith("[bad] Not started:") && l.includes(`ROADMAP.md is ${kind}`))).toHaveLength(1);
        expect(lines.filter((l) => l.startsWith("[worse] Not started:") && l.includes(`${CONFIG_FILE} is ${kind}`))).toHaveLength(1);
      } finally {
        await r.value?.stop();
      }
    });
  }

  fifoOnly("the daemon's per-minute pass with a named pipe at the config does not hang, and says so once", async () => {
    const root = tempRepo();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root, supervise: false }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
    try {
      mkfifo(path.join(root, CONFIG_FILE));
      const r = await timed(() => {
        daemon.workingHours();
        daemon.schedules();
        daemon.approvals();
        daemon.approvals();
      });
      noWait(r.ms, true);
      expect(r.error).toBeUndefined();
      const told = lines.filter((l) => l.includes(`${CONFIG_FILE} is a named pipe`));
      expect(told).toHaveLength(1);
      // Put back as a file: said once that it loads again, and the passes use it.
      rmSync(path.join(root, CONFIG_FILE));
      writeFileSync(path.join(root, CONFIG_FILE), "{}\n");
      daemon.approvals();
      daemon.approvals();
      expect(lines.filter((l) => l.includes(`${CONFIG_FILE} loads again`))).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  it("a requested update waits while a project's config can't be read, and says so once", async () => {
    const root = tempRepo();
    const env = { ORCHID_JOBS_DB: path.join(tempDir(), "jobs.db") };
    const lines: string[] = [];
    let restarted = 0;
    // An install checkout at the record's `from`, so the record is current (#488) and only the config holds it.
    const orchid = tempRepo();
    const from = git(orchid, "rev-parse", "HEAD");
    const daemon = await startDaemon({ projects: [{ name: "app", root, supervise: false }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, env, onRestart: () => restarted++, log: (l) => lines.push(l), shell: realShell, orchidRoot: orchid });
    try {
      writeUpdateState({ status: "requested", from, to: "b".repeat(40), allowMigration: false, pluginOnly: false, requestedAt: "" }, env);
      folder(path.join(root, CONFIG_FILE));
      daemon.approvals();
      await daemon.checkUpdate();
      await daemon.checkUpdate();
      daemon.approvals();
      expect(restarted).toBe(0);
      expect(lines.filter((l) => l.includes(`The Orchid update waits until ${CONFIG_FILE} loads again.`))).toHaveLength(1);
      expect(lines.filter((l) => l.includes(`${CONFIG_FILE} is a folder`))).toHaveLength(1);
      rmSync(path.join(root, CONFIG_FILE), { recursive: true });
      writeFileSync(path.join(root, CONFIG_FILE), "{}\n");
      await daemon.checkUpdate();
      expect(restarted).toBe(1);
    } finally {
      await daemon.stop();
    }
  });
});
