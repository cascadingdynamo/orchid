import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { landReady } from "../../src/streams/land.js";
import { preMergeReview } from "../../src/streams/blind-review.js";
import { git, tempDir } from "../helpers.js";
import { runIn, runAs, reviewer, heldForReview, streamWorker } from "./merge-world.js";

/**
 * Review before merge for critical areas (#110): who may record a review, and who may register a
 * reviewer.
 * The fixtures are shared with the other merge test files through test/streams/merge-world.ts (#362).
 */

describe("review before merge for critical areas (#110)", () => {
  it("lets only a registered reviewer or the owner record the review; the stream's worker and the orchestrator are refused", async () => {
    const { w, env } = await heldForReview();
    expect((await w.orchid("agent", "register", "--role", "worker", "--kind", "implementer", "--stream", "parser", "--session", "wk-1")).code).toBe(0);
    const worker = await runAs(w, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "review", "done", "parser");
    expect(worker).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    const orch = await runAs(w, { ORCHID_ROLE: "orchestrator" }, "review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c");
    expect(orch).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    // A worker can't register a reviewer for itself either.
    expect(await runAs(w, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "agent", "register", "--role", "worker", "--review", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only the owner or the orchestrator registers a checking agent") });
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
    // A reviewer registered for this head may, from its own worktree.
    const rev = await (await reviewer(w, "parser", "rev-1")).as("review", "done", "parser", "--flagged", "naming");
    expect(rev).toMatchObject({ code: 0, out: expect.stringContaining("its PR may merge") });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ by_owner: false, flagged_approved: true });
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("a reviewer of one head can't pass the next: a push while its review is pending needs a fresh reviewer", async () => {
    const { w, env } = await heldForReview();
    const first = w.head();
    const rev1 = await reviewer(w, "parser", "rev-1");
    w.commitOnBranch("feat: more grants");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    await landReady(env);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", head: w.head(), round: 2 });
    const stale = await rev1.as("review", "done", "parser");
    expect(stale).toMatchObject({ code: 1, err: expect.stringContaining(`registered for ${first.slice(0, 10)}`) });
    const finding = await rev1.as("review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c");
    expect(finding.code).toBe(1);
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    expect((await (await reviewer(w, "parser", "rev-2")).as("review", "done", "parser")).code).toBe(0);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("a shell with no agent's variables can't register a reviewer while Orchid runs agents: it asks the owner in Discord", async () => {
    const { w, env } = await heldForReview();
    const out: string[] = [];
    const running = { running: true, pid: 1, token: null, discord: true, at: "" };
    const code = await runCli(["agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", "--session", "X"], { cwd: w.repo, env: {}, out: (t) => out.push(t), err: (t) => out.push(t), pulls: w.pulls, ci: w.ci, supervision: () => running });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/^Confirm in Discord: question #\d+/);
    expect(env.ledger.listAgents().filter((a) => a.kind === "reviewer")).toEqual([]);
    // The stripped shell can't record the review either: it is not the owner, and not a reviewer.
    const done: string[] = [];
    await runCli(["review", "done", "parser"], { cwd: w.repo, env: { ORCHID_SESSION_ID: "X" }, out: (t) => done.push(t), err: (t) => done.push(t), pulls: w.pulls, ci: w.ci, supervision: () => running });
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
  });

  it("knowing a reviewer's session or id is not enough: the review is recorded only from the reviewer's own worktree and session", async () => {
    const { w, env } = await heldForReview();
    const rev = await reviewer(w, "parser", "rev-1");
    // Its session, from somewhere else (the main checkout).
    expect(await runAs(w, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "rev-1" }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    // Its id as the session, even in its worktree.
    expect(await runIn(w, rev.place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: rev.id }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(await runIn(w, rev.place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: rev.id }, "review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c")).toMatchObject({ code: 1 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", findings: [] });
    expect((await rev.as("review", "done", "parser")).code).toBe(0);
  });

  it("the orchestrator can't register a reviewer under its own session or another agent's, and a worker with the orchestrator's role is a worker", async () => {
    const { w, env } = await heldForReview();
    expect((await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--session", "wk-1")).code).toBe(0);
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
    const reg = (...extra: string[]) => runAs(w, orch, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", ...extra);
    // The orchestrator never picks a reviewer's session: it comes from the reviewer's first command.
    expect(await reg("--session", "orch-s")).toMatchObject({ code: 1, err: expect.stringContaining("--session is for the owner") });
    expect(await reg("--session", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining("--session is for the owner") });
    expect(await reg("--id", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining("already belongs to") });
    expect(await reg("--id", "orch-s")).toMatchObject({ code: 1, err: expect.stringContaining("your own session") });
    expect(env.ledger.listAgents().filter((a) => a.kind === "reviewer")).toEqual([]);
    // A worker that inherited the orchestrator's role, running in its own worktree, is refused.
    const place = path.join(tempDir(), "wt");
    git(w.repo, "worktree", "add", "-q", "--detach", place, "orchid/parser");
    expect((await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--worktree", place)).code).toBe(0);
    expect(await runIn(w, place, { ORCHID_ROLE: "orchestrator" }, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only the owner or the orchestrator registers a checking agent") });
    // A fresh reviewer with no session is fine.
    expect((await reg()).code).toBe(0);
  });

  it("a worker can't hand its session to the reviewer with agent update and pass its own review", async () => {
    const { w, env } = await heldForReview();
    const wk = await streamWorker(w, "wk-1");
    const rev = await reviewer(w, "parser", "rev-1");
    // 1. free its own session; 2. give it to the reviewer: both refused for a worker.
    expect(await wk.as("agent", "update", wk.id, "--session", "junk")).toMatchObject({ code: 1, err: expect.stringContaining("Only the owner or the orchestrator changes an agent's session or worktree") });
    expect(await wk.as("agent", "update", rev.id, "--session", "wk-1")).toMatchObject({ code: 1 });
    expect(await wk.as("agent", "update", rev.id, "--worktree", wk.place)).toMatchObject({ code: 1 });
    expect(env.ledger.getAgent(rev.id)).toMatchObject({ session_id: "rev-1", worktree_path: rev.place });
    // A worker still reports on itself.
    expect((await wk.as("agent", "update", wk.id, "--status", "running", "--summary", "fixing")).code).toBe(0);
    // 3. Even with both rows edited (by the owner, say), the review stays with the reviewer as it was bound.
    env.ledger.updateAgent(wk.id, { session_id: "junk" });
    env.ledger.updateAgent(rev.id, { session_id: "wk-1" });
    expect(await runIn(w, rev.place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
    expect((await rev.as("review", "done", "parser")).code).toBe(0);
  });

  it("a reviewer row edited after binding doesn't move the review to another place or session", async () => {
    const { w, env } = await heldForReview();
    const wk = await streamWorker(w, "wk-1");
    const rev = await reviewer(w, "parser", "rev-1");
    // The orchestrator may edit the row, but the binding keeps the reviewer it was made for.
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
    expect((await runAs(w, orch, "agent", "update", rev.id, "--worktree", wk.place)).code).toBe(0);
    env.ledger.updateAgent(wk.id, { session_id: "junk" });
    expect((await runAs(w, orch, "agent", "update", rev.id, "--session", "wk-1")).code).toBe(0);
    expect(await wk.as("review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(await wk.as("review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c")).toMatchObject({ code: 1 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", findings: [] });
    expect((await rev.as("review", "done", "parser")).code).toBe(0);
  });

  it("refuses a --session another agent already holds, in agent update and agent register", async () => {
    const { w, env } = await heldForReview();
    const wk = await streamWorker(w, "wk-1");
    expect((await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--id", "w2", "--session", "wk-2")).code).toBe(0);
    expect(await w.orchid("agent", "update", "w2", "--session", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining(`already belongs to ${wk.id}`) });
    expect(await w.orchid("agent", "update", "w2", "--session", wk.id)).toMatchObject({ code: 1, err: expect.stringContaining(`already belongs to ${wk.id}`) });
    expect(await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--session", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining(`already belongs to ${wk.id}`) });
    expect(env.ledger.getAgent("w2")!.session_id).toBe("wk-2");
    // Its own session again is no change.
    expect((await w.orchid("agent", "update", "w2", "--session", "wk-2")).code).toBe(0);
  });
});
