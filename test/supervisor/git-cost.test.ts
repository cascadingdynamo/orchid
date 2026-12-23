import { readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { addStreamWorktree } from "../../src/git/admin.js";
import { forceJail } from "../../src/authority/place-jail.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { addWorktree, git, onCleanup, rootLedger, tempDir, tempRepo, testProject } from "../helpers.js";
import { backupDir, snapshotWorktree } from "../../src/backup/index.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * How many git processes a session launch and a judged command start (#284, #193). Every git
 * Orchid runs is a synchronous spawn that blocks the daemon's event loop, and on Windows each one
 * is slow to start: these upper bounds keep the counts from creeping back up.
 *
 * Counted by git's own trace (trace2), set in a global config of the test's own, which logs every
 * git that starts with its argv. Orchid's git reads the global config like any other, whatever
 * GIT_* variables it drops, so nothing is missed, on any OS. A process git starts for itself (the
 * upload-pack of a local fetch) has a session id with a "/" and is not counted: only the spawns
 * Orchid waits on are.
 */
let traceFile = "";

function useTrace(config = ""): void {
  const home = tempDir("orchid-gitcost-home-");
  traceFile = path.join(home, "trace.json");
  writeFileSync(path.join(home, ".gitconfig"), `[trace2]\n\teventTarget = ${traceFile.replace(/\\/g, "/")}\n${config}`);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  if (process.platform === "win32") process.env.USERPROFILE = home;
  onCleanup(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function started(): string[][] {
  let text = "";
  try {
    text = readFileSync(traceFile, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { event: string; sid: string; argv?: string[] })
    .filter((e) => e.event === "start" && !e.sid.includes("/"))
    .map((e) => e.argv ?? []);
}

/** The git processes `fn` starts, with what each was asked (shown when a bound fails). */
async function gitsOf(fn: () => unknown): Promise<string[]> {
  rmSync(traceFile, { force: true });
  await fn();
  return started().map((argv) => argv.filter((a, i) => a !== "-c" && argv[i - 1] !== "-c").join(" "));
}

/**
 * The caches trust no stamp whose newest mtime is within two seconds of now (coarse-timestamp
 * filesystems, src/fs/stamp-cache.ts), and a test writes everything within that. The clock is
 * moved a minute ahead (Date only; it keeps running), so what a bound counts does not depend on how
 * fast the host runs: the files the test wrote are then old enough to trust.
 */
function clockAhead(): void {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now() + 60_000);
}

afterEach(() => {
  forceJail(undefined);
  vi.useRealTimers();
});

function setup(config: Partial<OrchidConfig> = {}, supported = true) {
  const repo = tempRepo();
  const project = testProject(repo);
  const runner = new FakeSessionRunner();
  runner.support = supported ? { supported: true, missing: [] } : { supported: false, missing: ["bwrap"], reason: "the sandbox needs bwrap, which is not installed" };
  const supervisor = testSupervisor({ project, config: { ...DEFAULT_CONFIG, ...config }, runner, restartDelayMs: 5, idleCheckMs: 50, approvalWaitMs: 300, approvalPollMs: 10 });
  return { repo, runner, supervisor, ledger: project.ledger };
}

describe("git processes per session launch and per judged command (#284, #193)", () => {
  it("a judged command snapshots every place with two git each, and the commit check reads fresh", async () => {
    useTrace();
    clockAhead();
    // Counted outside the place jail (#537): a jailed git can't write the trace file, and the jail changes no count.
    forceJail(null);
    const t = setup();
    await t.supervisor.start();
    const places = ["s1", "s2"].map((n) => addStreamWorktree(t.repo, n, `feat/${n}`, "refs/heads/main"));
    places.forEach((p, i) => t.ledger.registerAgent({ id: `w${i}`, role: "worker", session_id: `sub-${i}`, worktree_path: p }));
    const ask = t.runner.current!.options.canUseTool!;
    await ask("Bash", { command: "ls" }, { agentId: "sub-0" });
    // Three places (two streams and the orchestrator's), none changed: was 28 git. Until an index
    // settles (the last write-tree rewrote it), each place also reads it once for gitlinks
    // (dropGitlinks, PR #283): three git each.
    const worker = await gitsOf(() => ask("Bash", { command: "ls" }, { agentId: "sub-0" }));
    expect(worker.length, worker.join("\n")).toBeLessThanOrEqual(3 * 3 + 3);
    // The head the destructive-command checks judge against is asked of git every time, never cached.
    expect(worker.filter((c) => c.endsWith("rev-parse --verify -q HEAD^{commit}"))).toHaveLength(1);
    const orchestrator = await gitsOf(() => ask("Bash", { command: "ls" }, {}));
    expect(orchestrator.length, orchestrator.join("\n")).toBeLessThanOrEqual(3 * 3 + 3);
    // Once the indexes have settled, an unchanged place is one git (ls-files): no add, no write-tree,
    // on every git version (racily clean entries made git 2.56 rewrite the index on each add).
    const steady = await gitsOf(() => ask("Bash", { command: "ls" }, { agentId: "sub-0" }));
    expect(steady.length, steady.join("\n")).toBeLessThanOrEqual(3 + 3);
    expect(steady.filter((c) => / add -A | write-tree\b/.test(c))).toEqual([]);
    // A change is seen through every cache: a new file in one place is stored, a commit's tip saved.
    writeFileSync(path.join(places[1]!, "new.md"), "x\n");
    git(places[0]!, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "moved");
    const changed = await gitsOf(() => ask("Bash", { command: "ls" }, { agentId: "sub-0" }));
    // The commit's place too: what is uncommitted there is read against the snapshot's parent.
    expect(changed.filter((c) => c.includes("commit-tree"))).toHaveLength(2);
    expect(changed.some((c) => c.includes("refs/tips/") && c.includes("/places/s1/heads/feat/s1"))).toBe(true);
    await t.supervisor.stop();
  });

  it("files too large for a snapshot cost one git together, however many are committed there (#707)", async () => {
    useTrace();
    clockAhead();
    forceJail(null);
    const t = setup({ backups: { ...DEFAULT_CONFIG.backups, maxFileMb: 0.001 } });
    for (let i = 0; i < 20; i++) writeFileSync(path.join(t.repo, `large${i}.bin`), Buffer.alloc(2000, i));
    git(t.repo, "add", "-A");
    git(t.repo, "commit", "-qm", "large");
    await t.supervisor.start();
    const place = addStreamWorktree(t.repo, "s1", "feat/s1", "refs/heads/main");
    t.ledger.registerAgent({ id: "w0", role: "worker", session_id: "sub-0", worktree_path: place });
    const ask = t.runner.current!.options.canUseTool!;
    for (let i = 0; i < 3; i++) await ask("Bash", { command: "ls" }, { agentId: "sub-0" });
    const steady = await gitsOf(() => ask("Bash", { command: "ls" }, { agentId: "sub-0" }));
    expect(steady.filter((c) => c.includes("cat-file --batch-check"))).toHaveLength(1);
    const each = steady.filter((c) => /large\d+\.bin/.test(c) && !c.includes(" add -A "));
    expect(each, each.join("\n")).toEqual([]);
    // Two places, each with its listing (and an add that leaves the large files out), and what every command reads.
    expect(steady.length, steady.join("\n")).toBeLessThanOrEqual(2 * 5 + 3 + 1);
    await t.supervisor.stop();
  });

  it("a relaunch remakes the orchestrator's place with no git for unchanged tips", async () => {
    useTrace();
    clockAhead();
    const t = setup();
    await t.supervisor.start();
    ["s1", "s2"].forEach((n) => addStreamWorktree(t.repo, n, `feat/${n}`, "refs/heads/main"));
    let ask = t.runner.current!.options.canUseTool!;
    await ask("Bash", { command: "ls" }, {});
    await t.supervisor.stop();
    // Was 20 git; 14 with the one read of the owner's git name and email the new place is given (#489).
    const relaunch = await gitsOf(() => t.supervisor.start());
    expect(relaunch.length, relaunch.join("\n")).toBeLessThanOrEqual(14);
    // The new place's mirror is made at its first command (was 38 git with the snapshots).
    ask = t.runner.current!.options.canUseTool!;
    const first = await gitsOf(() => ask("Bash", { command: "ls" }, {}));
    expect(first.length, first.join("\n")).toBeLessThanOrEqual(22);
    await t.supervisor.stop();
  });

  it("restricted mode: a command in the main checkout (#193)", async () => {
    useTrace();
    clockAhead();
    const t = setup({ agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: ["npm test"] } } }, false);
    await t.supervisor.start();
    const ask = t.runner.current!.options.canUseTool!;
    await ask("Bash", { command: "git status" }, {});
    // Was 11 git; one more (the gitlink read) until the index settles, and none of the snapshot's once it has.
    const again = await gitsOf(() => ask("Bash", { command: "git status" }, {}));
    expect(again.length, again.join("\n")).toBeLessThanOrEqual(6);
    const steady = await gitsOf(() => ask("Bash", { command: "git status" }, {}));
    expect(steady.filter((c) => /ls-files -z --stage|write-tree/.test(c)), steady.join("\n")).toEqual([]);
    await t.supervisor.stop();
  });

  // Guard for the class "a snapshot index that never settles while nothing changed" (#667). Apple
  // Git 2.54's write-tree renames a byte-identical copy over the index on every run (new inode, new
  // mtime): a cache keyed on the index's stat data then missed every time, and every command ran
  // ls-files --stage and write-tree again for every place. Emulated here by rewriting the index the
  // same way between snapshots, so the guard fails on any OS and any git.
  it("a snapshot index rewritten with the same bytes still counts as settled: no ls-files --stage or write-tree while nothing changed (#667)", async () => {
    useTrace();
    forceJail(null);
    const repo = tempRepo();
    const wt = addWorktree(repo, "w667");
    const index = path.join(backupDir(repo), "orchid-index", "w667");
    const rewrite = () => {
      const copy = `${index}.copy`;
      writeFileSync(copy, readFileSync(index));
      const later = new Date(Date.now() + 5_000);
      utimesSync(copy, later, later);
      renameSync(copy, index);
    };
    // The first snapshot makes the index; the second reads it once for gitlinks: settled from then on.
    snapshotWorktree(rootLedger(repo), repo, wt);
    snapshotWorktree(rootLedger(repo), repo, wt);
    for (let i = 0; i < 3; i++) {
      rewrite();
      const run = await gitsOf(() => snapshotWorktree(rootLedger(repo), repo, wt));
      expect(run.filter((c) => /ls-files -z --stage| write-tree\b/.test(c)), run.join("\n")).toEqual([]);
    }
    // A real change to the place still reaches the index and a new snapshot.
    writeFileSync(path.join(wt, "new.md"), "x\n");
    rewrite();
    const changed = await gitsOf(() => expect(snapshotWorktree(rootLedger(repo), repo, wt)!.stored).toBe(true));
    expect(changed.filter((c) => / write-tree\b/.test(c))).toHaveLength(1);
  });

  // The same class through the owner's global config: feature.manyFiles turns on index.skipHash, which
  // leaves git's checksum at the index's end all zeros, and an index with no checksum is never cached.
  it("a snapshot index settles when the owner's global git config sets feature.manyFiles (index.skipHash) (#667)", async () => {
    forceJail(null);
    const repo = tempRepo();
    const wt = addWorktree(repo, "w668");
    useTrace("[feature]\n\tmanyFiles = true\n[core]\n\tsplitIndex = true\n");
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    snapshotWorktree(rootLedger(repo), repo, wt);
    snapshotWorktree(rootLedger(repo), repo, wt);
    const index = readFileSync(path.join(backupDir(repo), "orchid-index", "w668"));
    expect(index.subarray(-20).some((b) => b !== 0)).toBe(true);
    const run = await gitsOf(() => snapshotWorktree(rootLedger(repo), repo, wt));
    expect(run.filter((c) => /ls-files -z --stage| write-tree\b/.test(c)), run.join("\n")).toEqual([]);
    // A change is still stored.
    writeFileSync(path.join(wt, "a.txt"), "b\n");
    expect(snapshotWorktree(rootLedger(repo), repo, wt)!.stored).toBe(true);
  });
});
