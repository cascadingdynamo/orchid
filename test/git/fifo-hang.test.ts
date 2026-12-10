import { spawnSync } from "node:child_process";
import { closeSync, constants, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir, tempRepo } from "../helpers.js";
import { budget, nominalBudget } from "../time-budget.js";

/**
 * The FIFO probe (#375; #317 class 5): a named pipe where git expects a file makes git block in
 * `open()` forever. An agent can make one in its own place. Every Orchid entry point that touches
 * git must come back with a failure within its budget instead of hanging, for `.git/HEAD` and, on
 * its own, for a file the global config includes.
 *
 * The entries run in a child process (test/git/fifo-probe.ts) with short budgets, under `timeout`
 * where the system has it and spawnSync's own kill besides, so a regression fails here rather than
 * hanging the suite. Each FIFO is opened for writing afterwards, which ends any git still waiting
 * on it: no probe process is left behind.
 */
const ROOT = path.resolve(__dirname, "../..");
/** How long one entry may take: a handful of short budgets (src/git/process.ts setGitBudgets, in the probe), well under the child's own limit. */
const ENTRY_MS = 15_000;
/** The child's limit, after which `timeout` kills it. */
const CHILD_S = 150;
/** spawnSync's own kill, for a system without `timeout`: CHILD_S plus this. */
const SPAWN_GRACE_S = 10;
/**
 * The budget of a full probe run. It takes about 17 s; a hang is caught by the child's kill at
 * CHILD_S, or spawnSync's at CHILD_S + SPAWN_GRACE_S, which reports what the probe printed before it
 * hung. The test's own timeout must come after both, or vitest would stop the test first and that
 * report would never be seen. Not counted against the Windows CI job: the suite below is skipped
 * there (no FIFOs).
 */
const PROBE_BUDGET = budget(180_000, "runs about 17 Orchid entry points in a child that is killed at CHILD_S 150 s (spawnSync at 160 s); this leaves 20 s after that kill for the test to report which entry hung");

const fifos: string[] = [];

/** Open each FIFO for writing without waiting, and close it: a git blocked reading it gets end-of-file and exits. */
function release(): void {
  for (const f of fifos.splice(0)) {
    for (let i = 0; i < 20; i++) {
      try {
        closeSync(openSync(f, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // ENXIO: no reader is waiting on it.
        break;
      }
    }
    rmSync(f, { force: true });
  }
}
afterEach(release);

function mkfifo(file: string): void {
  const r = spawnSync("mkfifo", [file], { stdio: "pipe" });
  if (r.status !== 0) throw new Error(`mkfifo failed: ${String(r.stderr)}`);
  fifos.push(file);
}

/** `timeout`, when the system has it (GNU coreutils; not every macOS). */
const hasTimeout = spawnSync("timeout", ["1", "true"], { stdio: "ignore" }).status === 0;

interface Line {
  name: string;
  outcome: "fail" | "unknown" | "ok";
  kind?: string;
  ms: number;
}

function probe(repo: string, fifo: string, env: NodeJS.ProcessEnv, place?: string): Line[] {
  const node = [process.execPath, path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), path.join(ROOT, "test/git/fifo-probe.ts"), repo, fifo, ...(place ? [place] : [])];
  const [cmd, ...args] = hasTimeout ? ["timeout", "-s", "KILL", String(CHILD_S), ...node] : node;
  const r = spawnSync(cmd!, args, { cwd: ROOT, env, encoding: "utf8", timeout: (CHILD_S + SPAWN_GRACE_S) * 1000, killSignal: "SIGKILL" });
  expect(r.status, `the probe hung or crashed (${r.signal ?? r.status}) after:\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line);
}

/** Entries whose only right answer here is a failure: they have no "can't tell" to give. */
const MUST_FAIL = ["execGit", "spawnGit", "runGit", "gate-read currentBranch", "gate-read topLevel", "gate-read commitAt", "gate-read trackedFiles", "Shell shellGit", "release checkVersioning", "update planUpdate", "mainRepoRoot", "worktree list"];

describe.skipIf(process.platform === "win32")("a FIFO where git expects a file fails within its budget, never hangs (#375)", () => {
  it("gives a full probe run a budget past both kills of the child, so a hang is reported by the probe, not by vitest", () => {
    expect(nominalBudget(PROBE_BUDGET)).toBeGreaterThanOrEqual((CHILD_S + SPAWN_GRACE_S + 10) * 1000);
  });

  it(
    "with .git/HEAD a FIFO, every entry point fails or says it can't tell, each within its budget",
    () => {
      const repo = tempRepo();
      const head = path.join(repo, ".git", "HEAD");
      rmSync(head);
      mkfifo(head);
      const lines = probe(repo, head, process.env);
      expect(lines.map((l) => l.name)).toContain("worktree list");
      expect(lines.length).toBeGreaterThanOrEqual(16);
      for (const l of lines) expect(l.ms, `${l.name} took ${l.ms} ms`).toBeLessThan(ENTRY_MS);
      for (const name of MUST_FAIL) expect(lines.find((l) => l.name === name)?.outcome, name).toBe("fail");
      // The ones that give a kind say it timed out: never "nothing there".
      for (const l of lines.filter((x) => MUST_FAIL.includes(x.name) && x.kind)) expect(l.kind, l.name).toBe("timeout");
      expect(lines.find((l) => l.name === "configFileKeys of a FIFO")?.outcome).toBe("unknown");
    },
    PROBE_BUDGET,
  );

  it(
    "with a FIFO included by the global config, every entry point fails or says it can't tell, each within its budget",
    () => {
      const repo = tempRepo();
      const home = tempDir();
      const included = path.join(home, "included.gitconfig");
      mkfifo(included);
      writeFileSync(path.join(home, ".gitconfig"), `[include]\n\tpath = ${included}\n`);
      mkdirSync(path.join(home, "xdg"));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg") };
      delete env.GIT_CONFIG_GLOBAL;
      const lines = probe(repo, included, env);
      expect(lines.length).toBeGreaterThanOrEqual(16);
      for (const l of lines) expect(l.ms, `${l.name} took ${l.ms} ms`).toBeLessThan(ENTRY_MS);
      for (const name of [...MUST_FAIL, "ownerGlobalConfig"]) expect(lines.find((l) => l.name === name)?.outcome, name).toBe("fail");
      for (const l of lines.filter((x) => [...MUST_FAIL, "ownerGlobalConfig"].includes(x.name) && x.kind)) expect(l.kind, l.name).toBe("timeout");
      expect(lines.find((l) => l.name === "globalConfigValues")?.outcome).toBe("unknown");
    },
    PROBE_BUDGET,
  );

  it(
    "reads an agent's place whose HEAD is a FIFO as files without waiting on it",
    () => {
      const repo = tempRepo();
      const place = path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`, "s1");
      mkdirSync(path.join(place, ".git"), { recursive: true });
      mkfifo(path.join(place, ".git", "HEAD"));
      const lines = probe(repo, path.join(place, ".git", "HEAD"), process.env, place);
      expect(lines.map((l) => l.name)).toEqual(["agent clones", "place head", "place branch"]);
      for (const l of lines) expect(l, l.name).toMatchObject({ outcome: "unknown" });
      for (const l of lines) expect(l.ms, `${l.name} took ${l.ms} ms`).toBeLessThan(ENTRY_MS);
    },
    budget(30_000, "starts a child node process that reads a place whose HEAD is a FIFO"),
  );
});
