import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { bringBackStreams } from "../../src/streams/bring-back.js";
import { approveLanding, landApproved, landLocally, noteBuilt } from "../../src/streams/local-land.js";
import { SYNC_DONE_WHEN, selfCheck } from "../../src/ledger/selfcheck.js";
import { git, runPassed, tempRepo, testEnv, testLedger } from "../helpers.js";

/**
 * Merging main into a stream (#622): no worker after every merge for every other stream; a stream
 * gets main, and its checks run on the merged result, right before it lands. The merged stream's
 * place goes with no warning.
 */

async function orchid(cwd: string, argv: string[]) {
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv({}), out: () => {}, err: (t) => err.push(t) });
  expect(code, err.join("\n")).toBe(0);
}

/** A project with no remote and the named streams, each with one task (`A1` for `a`) in its own clone. */
async function project(streams: string[]) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "lib.js"), "export const f = () => 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "lib");
  for (const s of streams) {
    await orchid(repo, ["task", "add", `${s.toUpperCase()}1`, `Work ${s}`, "--status", "ready"]);
    await orchid(repo, ["stream", "open", s, "--task", `${s.toUpperCase()}1`, "--branch", `feat/${s}`, "--worktree", s]);
  }
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  const place = (s: string) => ledger.getStream(s)!.worktree!;
  const commit = (s: string, files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(path.join(place(s), f), text);
    git(place(s), "add", "-A");
    git(place(s), "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", `work on ${s}`);
    return git(place(s), "rev-parse", "HEAD");
  };
  /** `task` done on its stream's head, as `orchid task done` records it once the checks passed there (local-land.test.ts goes through the command). */
  const done = async (task: string) => {
    const s = ledger.getTask(task)!.stream_id!;
    ledger.updateTask(task, { status: "done" });
    noteBuilt(ledger, s, git(place(s), "rev-parse", "HEAD"));
    bringBackStreams(ledger, repo, "main");
  };
  for (const s of streams.slice(1)) ledger.updateTask(`${s.toUpperCase()}1`, { status: "running" });
  const syncs = () => ledger.listTasks().filter((t) => t.id.includes("-sync-")).map((t) => t.id);
  return { repo, ledger, place, commit, done, syncs, main: () => git(repo, "rev-parse", "main"), env: { ledger, root: repo, config: loadConfig(repo) } };
}

/** What a sync worker does in its clone: merge main in. */
function mergeMain(p: Awaited<ReturnType<typeof project>>, s: string) {
  git(p.place(s), "fetch", "-q", "origin", "main");
  git(p.place(s), "-c", "user.name=w", "-c", "user.email=w@x", "merge", "-q", "--no-edit", "FETCH_HEAD");
}

describe("main goes into a stream right before it lands, not after every merge (#622)", () => {
  it("a merge starts no worker for another open stream, even one that changes the same file", async () => {
    const p = await project(["a", "b"]);
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    p.commit("b", { "lib.js": "export const f = () => 2;\n" });
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    expect(p.syncs()).toEqual([]);
  });

  it("a stream that depends on the one that landed gets main at once", async () => {
    const p = await project(["a", "b"]);
    p.ledger.updateStream("b", { depends_on: ["a"] });
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    expect(p.syncs()).toEqual(["b-sync-a"]);
  });

  it("a rename on main and a call to the old name on the branch: nothing lands until main is merged in and checked, and a fix needs a new yes", async () => {
    const p = await project(["a", "b"]);
    const a = p.commit("a", { "lib.js": "export const g = () => 1;\n" });
    await p.done("A1");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    const b = p.commit("b", { "use.js": "import { f } from './lib.js';\nf();\n" });
    await p.done("B1");
    approveLanding(p.ledger, "b", b);
    const main = p.main();
    const [held] = landApproved(p.env);
    expect(held).toMatchObject({ stream: "b", landing: { merged: false, hold: { who: "orchid" } } });
    expect(held!.landing.merged || held!.landing.hold.text).toContain("Main has moved on since its checks ran");
    expect(p.main()).toBe(main);
    const sync = `b-sync-${main.slice(0, 12)}`;
    expect(p.syncs()).toEqual([sync]);
    // The worker merges main in, its checks fail, it fixes the call: changed work, so no landing on the old yes.
    mergeMain(p, "b");
    p.commit("b", { "use.js": "import { g } from './lib.js';\ng();\n" });
    await p.done(sync);
    expect(landApproved(p.env)).toEqual([]);
    expect(p.main()).toBe(main);
    expect(p.ledger.settingsWithPrefix("land.approved:")).toEqual([]);
  });

  it("a merge of main and nothing else lands on the yes already given, with main in what its checks ran on", async () => {
    const p = await project(["a", "b"]);
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    const b = p.commit("b", { "b.txt": "b\n" });
    await p.done("B1");
    approveLanding(p.ledger, "b", b);
    expect(landApproved(p.env)[0]!.landing.merged).toBe(false);
    mergeMain(p, "b");
    const synced = git(p.place("b"), "rev-parse", "HEAD");
    await p.done(`b-sync-${p.main().slice(0, 12)}`);
    expect(landApproved(p.env)).toMatchObject([{ stream: "b", landing: { merged: true } }]);
    expect(p.main()).toBe(synced);
    expect(git(p.repo, "show", "main:a.txt")).toBe("a");
    expect(git(p.repo, "show", "main:b.txt")).toBe("b");
  });
});

describe("cleanup after a local merge (#622)", () => {
  it("removes the merged stream's place, with no warning", async () => {
    const p = await project(["a"]);
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    const place = p.place("a");
    const r = landLocally(p.env, "a", a);
    expect(r).toMatchObject({ merged: true });
    expect(existsSync(place)).toBe(false);
    expect(r.merged && r.lines.join("\n")).not.toMatch(/could not|kept/);
    expect(git(p.repo, "branch", "--list", "feat/a")).toBe("");
  });

  it("keeps a place a session still works in", async () => {
    const p = await project(["a"]);
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    p.ledger.registerAgent({ role: "worker", id: "rev-1", task_id: "A1", status: "running", worktree_path: p.place("a") });
    const r = landLocally(p.env, "a", a);
    expect(r.merged && r.lines.join("\n")).toContain("a session may still work there");
    expect(existsSync(path.join(p.place("a"), "a.txt"))).toBe(true);
  });
});

describe("Orchid's own merge-main task records its own self-check (#638)", () => {
  /** b is held for main; its sync task is ready for a worker. */
  async function held() {
    const p = await project(["a", "b"]);
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    const b = p.commit("b", { "b.txt": "b\n" });
    await p.done("B1");
    approveLanding(p.ledger, "b", b);
    landApproved(p.env);
    const sync = `b-sync-${p.main().slice(0, 12)}`;
    expect(p.syncs()).toEqual([sync]);
    p.ledger.updateTask(sync, { status: "verifying" });
    const cli = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, { cwd: p.place("b"), env: testEnv({ ORCHID_ROLE: "worker", ORCHID_TASK_ID: sync }), out: (t) => out.push(t), err: (t) => err.push(t), echoRuns: false });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    return { ...p, sync, cli };
  }

  it("a sync task that merges main cleanly and passes its checks reaches done with no agent-written self-check", async () => {
    const p = await held();
    mergeMain(p, "b");
    await runPassed(p.cli(["run", "test", "--task", p.sync, "--", "true"]));
    const r = await p.cli(["task", "done", p.sync]);
    expect(r.code, r.err).toBe(0);
    expect(p.ledger.getTask(p.sync)!.status).toBe("done");
    expect(selfCheck(p.ledger, p.sync)?.doneWhen).toEqual([{ text: SYNC_DONE_WHEN, proof: expect.stringMatching(/is in [0-9a-f]{10}, and run #\d+ \(true\) passed on it/) }]);
    expect(p.ledger.eventsSince(0, "task.selfcheck").at(-1)).toMatchObject({ actor: "supervisor", payload: { task: p.sync } });
  });

  it("one whose checks fail, or that did not merge main in, stays held", async () => {
    const p = await held();
    // Main not merged in, checks pass on the old head: held, saying what is missing.
    await runPassed(p.cli(["run", "test", "--task", p.sync, "--", "true"]));
    const unmerged = await p.cli(["task", "done", p.sync]);
    expect(unmerged.code).toBe(1);
    expect(unmerged.err).toMatch(/main \([0-9a-f]{12}\) is not merged into [0-9a-f]{10} yet: merge it in and run the checks again/);
    // Merged, but its checks fail on the merged commit: held by the evidence gate.
    mergeMain(p, "b");
    await p.cli(["run", "test", "--task", p.sync, "--", "false"]);
    const failing = await p.cli(["task", "done", p.sync]);
    expect(failing.code).toBe(1);
    expect(failing.err).toMatch(/has no passing run on [0-9a-f]{10}/);
    expect(p.ledger.getTask(p.sync)!.status).not.toBe("done");
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
  });
});
