import { execFileSync } from "node:child_process";
import { OWNER } from "../../src/authority/index.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { OPEN_THREADS } from "../../src/forge/pulls.js";
import { landReady } from "../../src/streams/land.js";
import { loadConfig } from "../../src/config.js";
import { git, tempDir, testProject } from "../helpers.js";
import { type World, world, finish, landEnv } from "./merge-world.js";

/**
 * Orchid lands its own work (#45), and stream revert opens a revert PR that lands like any stream.
 * The fixtures are shared with the other merge test files through test/streams/merge-world.ts (#362).
 */

describe("Orchid lands its own work", () => {
  it("opens the PR of a finished stream, then merges it once checks are green, asking nobody", async () => {
    const w = await world();
    const env = landEnv(w);
    // Not finished: nothing happens.
    expect(await landReady(env)).toEqual([]);
    finish(w);
    const opened = await landReady(env);
    expect(opened).toMatchObject([{ stream: "parser", action: "opened", pr: 100 }]);
    expect(w.pulls.prs[0]!.body).toContain("Closes #45");
    const waiting = await landReady(env);
    expect(waiting).toMatchObject([{ stream: "parser", action: "waiting" }]);
    expect(waiting[0]!.lines.join(" ")).toContain("is not green");
    // The same reasons are not reported again on the next pass.
    expect(await landReady(env)).toEqual([]);
    w.ci.set(w.head(), "success");
    const merged = await landReady(env);
    expect(merged).toMatchObject([{ stream: "parser", action: "merged", pr: 100 }]);
    expect(merged[0]!.lines.join(" ")).toContain("deleted origin/orchid/parser");
    expect(env.ledger.getStream("parser")!.status).toBe("merged");
    expect(env.ledger.listQuestions()).toEqual([]);
  });

  it("never merges a PR whose CI ran on an older main: main goes in first, checked again (#622)", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    // Another stream lands meanwhile: main moves on, on the forge and here.
    env.ledger.addStream({ id: "lexer", lane: "feature" });
    env.ledger.updateStream("lexer", { status: "merged" });
    writeFileSync(path.join(w.repo, "lexer.ts"), "export const g = 1;\n");
    git(w.repo, "add", "lexer.ts");
    git(w.repo, "commit", "-q", "-m", "feat: lexer");
    git(w.repo, "push", "-q", "origin", "main");
    const r = await landReady(env);
    expect(r).toMatchObject([{ stream: "parser", action: "waiting" }]);
    expect(r[0]!.lines.join(" ")).toContain("Main has moved on since its checks ran");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    expect(env.ledger.getTask("parser-sync-lexer")).toMatchObject({ stream_id: "parser", status: "ready" });
  });

  it("merges nothing on its own while agents run unsandboxed (restricted mode)", async () => {
    const w = await world();
    const env = landEnv(w);
    env.ledger.setSetting("sandbox.mode", "restricted");
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain("Unsandboxed: restricted: PR #100 merges only when you say so");
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("holds a PR someone asked changes on", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    w.pulls.reviews.set(100, ["marc"]);
    const r = await landReady(env);
    expect(r[0]!.lines).toContain("Changes requested on PR #100 by marc.");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    w.pulls.reviews.set(100, []);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("holds a PR with open review threads the project requires resolved", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    w.pulls.reviews.set(100, ["marc", OPEN_THREADS]);
    const lines = (await landReady(env))[0]!.lines;
    expect(lines).toContain("Changes requested on PR #100 by marc.");
    expect(lines).toContain("PR #100 has open review threads the project requires resolved.");
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("asks the owner once before landing high-risk work, and merges on their yes", async () => {
    const w = await world();
    const env = landEnv(w);
    env.ledger.updateTask("T1", { risk: "high" });
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const first = await landReady(env);
    expect(first[0]!.action).toBe("waiting");
    const [q] = env.ledger.listQuestions("open");
    expect(q!.text).toContain("PR #100 for stream parser is ready to merge into main");
    expect(q!.kind).toBe("confirm");
    await landReady(env);
    expect(env.ledger.listQuestions()).toHaveLength(1);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    env.ledger.answerQuestion(q!.id, "Approved", OWNER);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("lets the orchestrator merge high-risk work only with the owner's yes, and the owner merge it directly", async () => {
    const w = await world();
    w.ledger().updateTask("T1", { risk: "high" });
    finish(w);
    await w.orchid("stream", "pr", "parser");
    w.ci.set(w.head(), "success");
    const asOrchestrator = async () => {
      const err: string[] = [];
      const code = await runCli(["stream", "merge", "parser"], { cwd: w.repo, env: { ORCHID_ROLE: "orchestrator" }, out: () => undefined, err: (t) => err.push(t), pulls: w.pulls, ci: w.ci });
      return { code, err: err.join("\n") };
    };
    expect(await asOrchestrator()).toMatchObject({ code: 1, err: expect.stringContaining("waits for the owner's yes (question #1)") });
    expect(await w.orchid("stream", "merge", "parser")).toMatchObject({ code: 0 });
  });
});

describe("orchid stream revert", () => {
  const land = async (w: World) => {
    git(w.repo, "checkout", "-q", "orchid/parser");
    writeFileSync(path.join(w.repo, "lexer.ts"), "export const tokens = [];\n");
    git(w.repo, "add", "lexer.ts");
    git(w.repo, "commit", "-q", "-m", "feat: lexer");
    git(w.repo, "checkout", "-q", "main");
    finish(w);
    await w.orchid("stream", "pr", "parser");
    w.ci.set(w.head(), "success");
    expect((await w.orchid("stream", "merge", "parser")).code).toBe(0);
    expect(git(w.remote, "show", "main:lexer.ts")).toContain("tokens");
  };

  it("opens a revert PR for a fast-forwarded merge, which lands like any stream", async () => {
    const w = await world();
    expect((await w.orchid("stream", "revert", "parser")).err).toContain("is open, not merged");
    await land(w);
    const r = await w.orchid("stream", "revert", "parser");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("Opened PR #101 to revert parser") });
    expect(w.pulls.prs[1]).toMatchObject({ head: "revert/parser", base: "main", title: "Revert parser (PR #100)" });
    // The revert branch drops the stream's work; main itself is untouched until the PR merges.
    expect(() => git(w.remote, "show", "revert/parser:lexer.ts")).toThrow();
    expect(git(w.remote, "show", "main:lexer.ts")).toContain("tokens");
    expect(git(w.repo, "worktree", "list")).not.toContain("orchid-revert-");
    const project = testProject(w.repo);
    w.ci.set(git(w.remote, "rev-parse", "refs/heads/revert/parser"), "success");
    const landed = await landReady({ ledger: project.ledger, root: w.repo, orchidDir: project.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: w.ci });
    expect(landed).toMatchObject([{ stream: "parser-revert", action: "merged", pr: 101 }]);
    expect(() => git(w.remote, "show", "main:lexer.ts")).toThrow();
    // The reverted work is not done any more: T1 is planned again, out of the merged stream.
    expect(project.ledger.getTask("T1")).toMatchObject({ status: "planned", stream_id: null });
    expect(project.ledger.listEvents({ kind: "task.reopened_by_revert" })[0]!.payload).toMatchObject({ task: "T1", pr: 101 });
    expect((await w.orchid("stream", "revert", "parser")).err).toContain("already exists");
  });

  it("reverts a merge commit by its first parent", async () => {
    const w = await world();
    // This forge makes a merge commit, as GitHub's merge button does.
    w.pulls.onMerge = (pr) => {
      const clone = path.join(tempDir(), "c");
      execFileSync("git", ["clone", "-q", w.remote, clone]);
      git(clone, "config", "user.email", "t@e.com");
      git(clone, "config", "user.name", "T");
      git(clone, "commit", "-q", "--allow-empty", "-m", "someone else on main");
      git(clone, "merge", "-q", "--no-ff", "--no-edit", pr.headSha!);
      git(clone, "push", "-q", "origin", "HEAD:main");
    };
    await land(w);
    expect((await w.orchid("stream", "revert", "parser")).code).toBe(0);
    expect(() => git(w.remote, "show", "revert/parser:lexer.ts")).toThrow();
    expect(git(w.remote, "log", "-1", "--format=%s", "revert/parser")).toBe("Revert parser (PR #100)");
  });
});
