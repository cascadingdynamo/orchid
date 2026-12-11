import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { bringBackStreams } from "../../src/streams/bring-back.js";
import { landLocally } from "../../src/streams/local-land.js";
import { git, tempRepo, testEnv, testLedger } from "../helpers.js";

/**
 * After a merge (#622): only a stream that needs main gets a worker to merge it in, and the merged
 * stream's place goes without a warning, unless it holds uncommitted work or a session.
 */

async function orchid(cwd: string, argv: string[]) {
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv({}), out: () => {}, err: (t) => err.push(t) });
  expect(code, err.join("\n")).toBe(0);
}

/** A project with no remote and streams `a`, `b`, `c`, each with one task in its own clone. */
async function project() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "shared.txt"), "one\ntwo\nthree\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "shared");
  for (const s of ["a", "b", "c"]) {
    await orchid(repo, ["task", "add", `${s.toUpperCase()}1`, `Work ${s}`, "--status", "ready"]);
    await orchid(repo, ["stream", "open", s, "--task", `${s.toUpperCase()}1`, "--branch", `feat/${s}`, "--worktree", s]);
  }
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  const place = (s: string) => ledger.getStream(s)!.worktree!;
  const commit = (s: string, file: string, text: string) => {
    writeFileSync(path.join(place(s), file), text);
    git(place(s), "add", "-A");
    git(place(s), "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", `work on ${s}`);
    bringBackStreams(ledger, repo, "main");
    return git(place(s), "rev-parse", "HEAD");
  };
  const finish = async (s: string) => {
    const task = `${s.toUpperCase()}1`;
    ledger.updateTask(task, { status: "verifying" });
    await orchid(repo, ["task", "done", task, "--force"]);
    bringBackStreams(ledger, repo, "main");
  };
  for (const s of ["b", "c"]) ledger.updateTask(`${s.toUpperCase()}1`, { status: "running" });
  return { repo, ledger, place, commit, finish, env: { ledger, root: repo, config: loadConfig(repo) } };
}

const syncTasks = (p: Awaited<ReturnType<typeof project>>) => p.ledger.listTasks().filter((t) => t.id.includes("-sync-")).map((t) => t.id);

describe("a merge queues a merge of main only where it is needed (#622)", () => {
  it("no worker for a stream that merges cleanly, one for a stream that conflicts, and the clean one still lands", async () => {
    const p = await project();
    const a = p.commit("a", "shared.txt", "ONE\ntwo\nthree\n");
    await p.finish("a");
    p.commit("b", "b.txt", "b\n");
    p.commit("c", "shared.txt", "uno\ntwo\nthree\n");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    expect(syncTasks(p)).toEqual(["c-sync-a"]);
    // b lands beside a, merged by git with no agent.
    await p.finish("b");
    const b = git(p.place("b"), "rev-parse", "HEAD");
    expect(landLocally(p.env, "b", b)).toMatchObject({ merged: true });
    expect(git(p.repo, "show", "main:shared.txt")).toBe("ONE\ntwo\nthree");
    expect(git(p.repo, "show", "main:b.txt")).toBe("b");
    expect(syncTasks(p)).toEqual(["c-sync-a"]);
  });

  it("a stream that depends on the one that landed still gets main", async () => {
    const p = await project();
    p.ledger.updateStream("b", { depends_on: ["a"] });
    const a = p.commit("a", "a.txt", "a\n");
    await p.finish("a");
    p.commit("b", "b.txt", "b\n");
    expect(landLocally(p.env, "a", a)).toMatchObject({ merged: true });
    expect(syncTasks(p)).toEqual(["b-sync-a"]);
  });
});

describe("cleanup after a local merge (#622)", () => {
  it("removes the merged stream's place, with no warning", async () => {
    const p = await project();
    const a = p.commit("a", "a.txt", "a\n");
    await p.finish("a");
    const place = p.place("a");
    const r = landLocally(p.env, "a", a);
    expect(r).toMatchObject({ merged: true });
    expect(existsSync(place)).toBe(false);
    expect(r.merged && r.lines.join("\n")).not.toMatch(/could not|kept/);
    expect(git(p.repo, "branch", "--list", "feat/a")).toBe("");
  });

  it("keeps a place with uncommitted work, and one a session still works in", async () => {
    const p = await project();
    const a = p.commit("a", "a.txt", "a\n");
    await p.finish("a");
    writeFileSync(path.join(p.place("a"), "notes.txt"), "half done\n");
    const r = landLocally(p.env, "a", a);
    expect(r.merged && r.lines.join("\n")).toContain("uncommitted changes");
    expect(existsSync(path.join(p.place("a"), "notes.txt"))).toBe(true);

    const q = await project();
    const qa = q.commit("a", "a.txt", "a\n");
    await q.finish("a");
    q.ledger.registerAgent({ role: "worker", id: "rev-1", task_id: "A1", status: "running", worktree_path: q.place("a") });
    const s = landLocally(q.env, "a", qa);
    expect(s.merged && s.lines.join("\n")).toContain("a session may still work there");
    expect(existsSync(path.join(q.place("a"), "a.txt"))).toBe(true);
  });
});
