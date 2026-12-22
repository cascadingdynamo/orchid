import { cpSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { bringBackStreams } from "../../src/streams/bring-back.js";
import { approveLanding, landApproved, landLocally, noteBuilt } from "../../src/streams/local-land.js";
import { SYNC_DONE_WHEN, recordSelfCheck, selfCheck, syncBrief } from "../../src/ledger/selfcheck.js";
import { taskChecklist } from "../../src/streams/verify.js";
import { git, onCleanup, removeDir, runFailed, runPassed, tempRepo, testEnv, testLedger } from "../helpers.js";
import { budget } from "../time-budget.js";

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
async function project(streams: string[], config?: object) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "lib.js"), "export const f = () => 1;\n");
  if (config) {
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e 0" } }));
  }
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
    noteBuilt(ledger, s, git(place(s), "rev-parse", "HEAD"), task);
    bringBackStreams(ledger, repo, "main");
  };
  for (const s of streams.slice(1)) ledger.updateTask(`${s.toUpperCase()}1`, { status: "running" });
  const syncs = () => ledger.listTasks().filter((t) => t.id.includes("-sync-")).map((t) => t.id);
  return { repo, ledger, place, commit, done, syncs, main: () => git(repo, "rev-parse", "main"), env: { ledger, root: repo, config: loadConfig(repo) } };
}

/** What a sync worker does in its clone: merge main in. */
function mergeMain(p: { place: (s: string) => string }, s: string) {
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

// Each goes through the real `orchid run` and `orchid task done` in a stream clone; the conflict test also lands one stream locally.
const SYNC_BUDGET = budget(30_000, "two stream clones, a local landing, and real orchid run and task done calls in a clone");
// The held tests share one fixture (beforeAll); the two that make four orchid calls (two of them `task done`, about 70 git each since #662, 105 before) need more than the default.
const CALLS_BUDGET = budget(20_000, "four real orchid run and task done calls in a stream clone, two of them task done");
const SYNC_CONFIG = { release: { enabled: false, checks: ["npm test"] }, attribution: { claude: false } };

/** The sync task's worker, in b's clone: real `orchid` calls as a worker on `task`. */
function workerCli(place: string, task: string) {
  return async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd: place, env: testEnv({ ORCHID_ROLE: "worker", ORCHID_TASK_ID: task }), out: (t) => out.push(t), err: (t) => err.push(t), echoRuns: false });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
}

describe("Orchid's own merge-main task records its own self-check (#638)", () => {
  // b held for main, with its sync task ready for a worker, is built once (two clones and a local
  // landing take seconds) and copied back to the same paths for each test, so every absolute path
  // the ledger and the clones hold stays right. The project's test command is `npm test` (node -e 0).
  let base: { dir: string; snap: string; repo: string; b: string; sync: string };
  beforeAll(async () => {
    const p = await project(["a", "b"], SYNC_CONFIG);
    const a = p.commit("a", { "a.txt": "a\n" });
    await p.done("A1");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    const head = p.commit("b", { "b.txt": "b\n" });
    await p.done("B1");
    approveLanding(p.ledger, "b", head);
    landApproved(p.env);
    const sync = `b-sync-${p.main().slice(0, 12)}`;
    expect(p.syncs()).toEqual([sync]);
    p.ledger.updateTask(sync, { status: "verifying" });
    const b = p.place("b");
    // Everything in the database file itself, so the copy needs no write-ahead log.
    p.ledger.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    p.ledger.close();
    const dir = path.dirname(p.repo);
    const snap = mkdtempSync(path.join(os.tmpdir(), "orchid-sync-snap-"));
    cpSync(dir, snap, { recursive: true, filter: (f) => !f.endsWith("-shm") && !f.endsWith("-wal") });
    base = { dir, snap, repo: p.repo, b, sync };
  }, SYNC_BUDGET);
  afterAll(() => removeDir(base.snap));

  /** A fresh copy of b held for main, at the same paths. */
  function held() {
    removeDir(base.dir);
    cpSync(base.snap, base.dir, { recursive: true });
    onCleanup(() => removeDir(base.dir));
    const ledger = testLedger(path.join(base.repo, ".orchid", "orchid.db"));
    const { b, sync } = base;
    const place = (_s?: string) => b;
    const commit = (_s: string, files: Record<string, string>) => {
      for (const [f, text] of Object.entries(files)) writeFileSync(path.join(b, f), text);
      git(b, "add", "-A");
      git(b, "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", "work on b");
      return git(b, "rev-parse", "HEAD");
    };
    const cli = workerCli(b, sync);
    const test = () => runPassed(cli(["run", "test", "--task", sync, "--", "node -e 0"]));
    const finish = () => cli(["task", "done", sync]);
    return { ledger, place, commit, sync, cli, test, finish };
  }

  it("a sync task that merges main cleanly and passes its checks reaches done with no agent-written self-check", async () => {
    const p = held();
    mergeMain(p, "b");
    await p.test();
    const r = await p.finish();
    expect(r.code, r.err).toBe(0);
    expect(p.ledger.getTask(p.sync)!.status).toBe("done");
    expect(selfCheck(p.ledger, p.sync)).toMatchObject({ byOrchid: true, doneWhen: [{ text: SYNC_DONE_WHEN, proof: expect.stringMatching(/is git's own clean merge of main \([0-9a-f]{10}\) into [0-9a-f]{10}, and run #\d+ \(node -e 0\) passed on it/) }] });
    expect(p.ledger.eventsSince(0, "task.selfcheck").at(-1)).toMatchObject({ actor: "supervisor", payload: { task: p.sync } });
  });

  it("a done sync task keeps its built-in Done when line: its verify checklist and a reopened worker's brief still show it", async () => {
    const p = held();
    mergeMain(p, "b");
    await p.test();
    expect((await p.finish()).code).toBe(0);
    expect(taskChecklist(p.ledger, p.ledger.getTask(p.sync)!)).toContain(SYNC_DONE_WHEN);
    p.ledger.updateTask(p.sync, { status: "verifying" });
    expect(syncBrief(p.ledger, p.sync, loadConfig(base.repo)).join("\n")).toContain(SYNC_DONE_WHEN);
  });

  it("Orchid's record made for a refused move never vouches for a later commit, beside the clean sync it records once the move happens", async () => {
    const p = held();
    // A clean merge whose message carries a trailer the project does not allow: the done move is refused on that warning.
    git(p.place(), "fetch", "-q", "origin", "main");
    git(p.place(), "-c", "user.name=w", "-c", "user.email=w@x", "merge", "-q", "--no-edit", "-m", "Merge main\n\nCo-Authored-By: Claude <noreply@anthropic.com>", "FETCH_HEAD");
    await p.test();
    const refused = await p.finish();
    expect(refused.code).toBe(1);
    expect(p.ledger.getTask(p.sync)!.status).toBe("verifying");
    // Nothing recorded: the move did not happen.
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
    // The worker adds an edit nobody reviewed, and goes past the warning with a reason.
    p.commit("b", { "b.txt": "b, and an edit nobody reviewed\n" });
    await p.test();
    const r = await p.cli(["task", "done", p.sync, "--reason", "The trailer came from the merge commit template"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/is not git's own merge of main \([0-9a-f]{10}\) into [0-9a-f]{10}: it changes more than that merge does/);
    expect(p.ledger.getTask(p.sync)!.status).toBe("verifying");
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
  }, CALLS_BUDGET);

  it("a record Orchid made for one commit stands for that commit only", async () => {
    const p = held();
    mergeMain(p, "b");
    const merged = git(p.place(), "rev-parse", "HEAD");
    await p.test();
    expect((await p.finish()).code).toBe(0);
    expect(selfCheck(p.ledger, p.sync)).toMatchObject({ byOrchid: true, commit: merged });
    // Reopened, with an edit on top: Orchid's note is still there, but the old record is not this commit's, and Orchid won't vouch for the edit.
    p.ledger.updateTask(p.sync, { status: "verifying" });
    expect(p.ledger.getSetting(`sync.made:${p.sync}`)).toBeDefined();
    p.commit("b", { "b.txt": "b, and an edit nobody reviewed\n" });
    await p.test();
    const r = await p.finish();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/is not git's own merge of main \([0-9a-f]{10}\) into [0-9a-f]{10}: it changes more than that merge does/);
    expect(selfCheck(p.ledger, p.sync)).toMatchObject({ byOrchid: true, commit: merged });
  }, CALLS_BUDGET);

  it("one whose checks fail, or that did not merge main in, stays held", async () => {
    const p = held();
    // Main not merged in, checks pass on the old head: held, saying what is missing.
    await p.test();
    const unmerged = await p.finish();
    expect(unmerged.code).toBe(1);
    expect(unmerged.err).toMatch(/main \([0-9a-f]{10}\) is not merged into [0-9a-f]{10} yet: merge it in and run the checks again/);
    // Merged, but its checks fail on the merged commit: held by the evidence gate.
    mergeMain(p, "b");
    await runFailed(p.cli(["run", "test", "--task", p.sync, "--", "false"]));
    const failing = await p.finish();
    expect(failing.code).toBe(1);
    expect(failing.err).toMatch(/has no passing run on [0-9a-f]{10}/);
    expect(p.ledger.getTask(p.sync)!.status).not.toBe("done");
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
  });

  it("a forged local main branch or a tag shadowing main's short id in the worker's clone does not count as main merged in", async () => {
    const p = held();
    const short = p.sync.slice(-12);
    git(p.place("b"), "branch", "-f", "main", "HEAD");
    git(p.place("b"), "tag", short, "HEAD");
    await p.test();
    const r = await p.finish();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/main \([0-9a-f]{10}\) is not merged into/);
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
  });

  it("a passing `true` or the test command with arguments added is not the project's tests: held", async () => {
    const p = held();
    mergeMain(p, "b");
    await runPassed(p.cli(["run", "test", "--task", p.sync, "--", "true"]));
    // The test command with arguments added may run no test at all (`-t nothing-matches`): no proof for Orchid's record either.
    await runPassed(p.cli(["run", "test", "--task", p.sync, "--", "node -e 0 nothing-matches"]));
    const r = await p.finish();
    expect(r.code).toBe(1);
    expect(r.err).toContain("no passing run of the project's test command (`npm test`)");
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
  });

  it("beside a passing `true`, the project's test command passing on the merged commit reaches done", async () => {
    const p = held();
    mergeMain(p, "b");
    await runPassed(p.cli(["run", "test", "--task", p.sync, "--", "true"]));
    await p.test();
    expect((await p.finish()).code).toBe(0);
    expect(selfCheck(p.ledger, p.sync)).toMatchObject({ byOrchid: true });
  });

  it("a sync with an extra edit needs the worker's own self-check, beside the clean merge Orchid vouches for", async () => {
    const p = held();
    mergeMain(p, "b");
    p.commit("b", { "b.txt": "b, and an edit nobody reviewed\n" });
    await p.test();
    const r = await p.finish();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/is not git's own merge of main \([0-9a-f]{10}\) into [0-9a-f]{10}: it changes more than that merge does/);
    expect(r.err).toContain(`orchid task selfcheck ${p.sync} --file -`);
    expect(selfCheck(p.ledger, p.sync)).toBeUndefined();
  });

  it("a merge whose conflict the worker resolved needs the worker's own self-check", async () => {
    const p = await project(["a", "b"], SYNC_CONFIG);
    const a = p.commit("a", { "lib.js": "export const f = () => 2;\n" });
    await p.done("A1");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    const b = p.commit("b", { "lib.js": "export const f = () => 3;\n" });
    await p.done("B1");
    approveLanding(p.ledger, "b", b);
    landApproved(p.env);
    const sync = `b-sync-${p.main().slice(0, 12)}`;
    p.ledger.updateTask(sync, { status: "verifying" });
    git(p.place("b"), "fetch", "-q", "origin", "main");
    git(p.place("b"), "-c", "user.name=w", "-c", "user.email=w@x", "merge", "-q", "--no-edit", "-X", "ours", "FETCH_HEAD");
    const cli = workerCli(p.place("b"), sync);
    await runPassed(cli(["run", "test", "--task", sync, "--", "node -e 0"]));
    const r = await cli(["task", "done", sync]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/conflicts in lib\.js, and Orchid does not vouch for how a conflict was resolved/);
    expect(selfCheck(p.ledger, sync)).toBeUndefined();
  }, SYNC_BUDGET);

  it("keeps a self-check the worker recorded, even an incomplete one, beside the clean merge Orchid records for", async () => {
    const p = held();
    mergeMain(p, "b");
    await p.test();
    const mine = { doneWhen: [], failureModes: [{ text: "the worker's own note", proof: "" }], docPromises: [], commit: git(p.place("b"), "rev-parse", "HEAD") };
    recordSelfCheck(p.ledger, p.sync, mine, "w1");
    const r = await p.finish();
    expect(r.code).toBe(1);
    expect(r.err).toContain(`orchid task selfcheck ${p.sync} --file -`);
    expect(selfCheck(p.ledger, p.sync)).toMatchObject(mine);
    expect(selfCheck(p.ledger, p.sync)?.byOrchid).toBeUndefined();
  });

  it("a task with a sync-form id that Orchid did not make never gets Orchid's self-check", async () => {
    const p = held();
    // As if adopted into the stream: the id has the form, but Orchid's note is not there.
    const id = `b-sync-${"0123456789ab"}`;
    p.ledger.addTask({ id, title: "Looks like a sync", status: "verifying", stream_id: "b" });
    mergeMain(p, "b");
    await runPassed(p.cli(["run", "test", "--task", id, "--", "node -e 0"]));
    const r = await p.cli(["task", "done", id]);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain(SYNC_DONE_WHEN);
    expect(selfCheck(p.ledger, id)).toBeUndefined();
  });
});
