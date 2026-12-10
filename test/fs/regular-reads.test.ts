import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_FILE, ConfigError, loadConfig } from "../../src/config.js";
import { startDaemon } from "../../src/daemon.js";
import { openSections } from "../../src/direction/intent.js";
import { SetupProblem } from "../../src/setup/setup-problem.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { readText, rewriteText } from "../../src/text/lines.js";
import { tempRepo } from "../helpers.js";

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

const KINDS = [
  ["a named pipe", mkfifo],
  ["a folder", folder],
] as const;

describe.skipIf(process.platform === "win32")("reads of replaceable files take regular files only (#514)", () => {
  for (const [kind, make] of KINDS) {
    it(`readText and rewriteText refuse ${kind} at once`, async () => {
      const file = path.join(tempRepo(), "NOTES.md");
      make(file);
      const read = await timed(() => readText(file));
      expect(read.ms).toBeLessThan(QUICK_MS);
      expect(String(read.error)).toContain("not a regular file");
      const rewrite = await timed(() => rewriteText(file, (t) => t + "x"));
      expect(rewrite.ms).toBeLessThan(QUICK_MS);
      expect(rewrite.error).toBeDefined();
    });

    it(`loadConfig names ${kind} at ${CONFIG_FILE} as a config problem`, async () => {
      const root = tempRepo();
      make(path.join(root, CONFIG_FILE));
      const r = await timed(() => loadConfig(root));
      expect(r.ms).toBeLessThan(QUICK_MS);
      expect(r.error).toBeInstanceOf(ConfigError);
      expect(String((r.error as Error).message)).toContain(`${CONFIG_FILE} is ${kind}`);
    });

    it(`start reports ${kind} at ROADMAP.md as a setup problem within seconds`, async () => {
      const root = tempRepo();
      make(path.join(root, "ROADMAP.md"));
      const r = await timed(() => startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} }));
      if (r.value) await r.value.stop();
      expect(r.ms).toBeLessThan(QUICK_MS);
      expect(r.error).toBeInstanceOf(SetupProblem);
      expect((r.error as Error).message).toContain(`ROADMAP.md is ${kind}`);
    });

    it(`start reports ${kind} at ${CONFIG_FILE} as a setup problem within seconds`, async () => {
      const root = tempRepo();
      make(path.join(root, CONFIG_FILE));
      const r = await timed(() => startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} }));
      if (r.value) await r.value.stop();
      expect(r.ms).toBeLessThan(QUICK_MS);
      expect(r.error).toBeInstanceOf(ConfigError);
      expect((r.error as Error).message).toContain(`${CONFIG_FILE} is ${kind}`);
    });

    it(`openSections skips ${kind} at the roadmap instead of failing the orchestrator's prompt`, async () => {
      const root = tempRepo();
      make(path.join(root, "ROADMAP.md"));
      writeFileSync(path.join(root, "TODO.md"), "# Todo\n\n## Open thing\n");
      const r = await timed(() => openSections(root));
      expect(r.ms).toBeLessThan(QUICK_MS);
      expect(r.error).toBeUndefined();
      expect(r.value).toEqual([{ file: "TODO.md", heading: "Open thing" }]);
    });
  }

  it("the daemon's per-minute pass with a named pipe at the config does not hang, and says so once", async () => {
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
      expect(r.ms).toBeLessThan(QUICK_MS);
      expect(r.error).toBeUndefined();
      const told = lines.filter((l) => l.includes(`${CONFIG_FILE} is a named pipe`));
      expect(told).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });
});
