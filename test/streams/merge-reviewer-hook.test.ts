import { recordSession } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claimReviewerSession, preMergeReview, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { git, tempDir, testProject } from "../helpers.js";
import { runIn, runAs, reviewer, heldForReview, BLIND, ORCH, subagentStart, spawnedReviewer, RUNNING } from "./merge-world.js";

/**
 * Review before merge for critical areas (#110): how a reviewer's session is claimed (the
 * SubagentStart hook), and what is refused.
 * The fixtures are shared with the other merge test files through test/streams/merge-world.ts (#362).
 */

describe("review before merge for critical areas (#110)", () => {
  it("takes a reviewer's session from its first command (the SubagentStart hook), and never from a worker's hook run", async () => {
    const { w, env } = await heldForReview();
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
    const r = await runAs(w, orch, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", "--json");
    expect(r.code, r.err).toBe(0);
    const rev = JSON.parse(r.out) as { id: string; worktree_path: string };
    env.ledger.logEvent("agent.spawn_requested", { id: rev.id }, "hook");
    const hook = (env2: Record<string, string>, agentId: string) => subagentStart(w, env2, { agent_id: agentId, agent_type: BLIND });
    // A worker piping a made-up payload into the hook does not pick the reviewer's session.
    await hook({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "forged");
    expect(await runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "forged" }, "review", "done", "parser")).toMatchObject({ code: 1 });
    // Claude Code's own SubagentStart names the session; a later row edit doesn't change who it is.
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    await hook(orch, "sub-1");
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-1");
    expect((await runAs(w, orch, "agent", "update", rev.id, "--session", "chosen")).code).toBe(0);
    expect(await runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "chosen" }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect((await runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "sub-1" }, "review", "done", "parser")).code).toBe(0);
  });

  it("a reviewer and a worker spawned together each claim their own row", async () => {
    const { w, env } = await heldForReview();
    // The reviewer is asked for first, so its row is the oldest when the worker starts.
    const rev = await spawnedReviewer(w, env.ledger);
    const wk = await runAs(w, ORCH, "agent", "register", "--role", "worker", "--stream", "parser", "--json");
    expect(wk.code, wk.err).toBe(0);
    const wkId = (JSON.parse(wk.out) as { id: string }).id;
    env.ledger.logEvent("agent.spawn_requested", { id: wkId }, "hook");
    await Promise.all([subagentStart(w, ORCH, { agent_id: "sub-w", agent_type: "orchid:implementer" }), subagentStart(w, ORCH, { agent_id: "sub-r", agent_type: BLIND })]);
    expect(env.ledger.getAgent(wkId)!.session_id).toBe("sub-w");
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-r");
    expect(await rev.done("sub-w")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect((await rev.done("sub-r")).code).toBe(0);
  });

  it("only a blind-reviewer start claims a bound reviewer's row, and it claims nothing else", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    // Any other kind of subagent, or one Claude Code didn't name, is not the reviewer.
    for (const [id, type] of [["sub-gp", "general-purpose"], ["sub-impl", "orchid:implementer"], ["sub-rv", "orchid:reviewer"], ["sub-none", undefined]] as const)
      await subagentStart(w, ORCH, { agent_id: id, ...(type ? { agent_type: type } : {}) });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    expect(env.ledger.listEvents({ kind: "subagent.untracked" }).map((e) => e.payload.agent_id)).toEqual(["sub-gp", "sub-impl", "sub-rv", "sub-none"]);
    // A blind-reviewer start with no bound reviewer waiting doesn't take a worker's row.
    const wk = await runAs(w, ORCH, "agent", "register", "--role", "worker", "--stream", "parser", "--json");
    const wkId = (JSON.parse(wk.out) as { id: string }).id;
    env.ledger.logEvent("agent.spawn_requested", { id: wkId }, "hook");
    await subagentStart(w, ORCH, { agent_id: "sub-r", agent_type: BLIND });
    await subagentStart(w, ORCH, { agent_id: "sub-r2", agent_type: BLIND });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-r");
    expect(env.ledger.getAgent(wkId)!.session_id).toBeNull();
    expect((await rev.done("sub-r")).code).toBe(0);
  });

  it("a reviewer's session is claimed once, whichever ledger connection gets there first", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    const other = testProject(w.repo).ledger;
    expect(claimReviewerSession(env.ledger, rev.id, "sub-1")).toBe(true);
    expect(claimReviewerSession(other, rev.id, "sub-2")).toBe(false);
    expect(claimReviewerSession(env.ledger, rev.id, "sub-3")).toBe(false);
    other.close();
    expect((await rev.done("sub-2")).code).toBe(1);
    expect((await rev.done("sub-1")).code).toBe(0);
  });

  it("refuses the hook forged with a stripped env while a supervisor runs, or with any role but the orchestrator's", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    const forged = { agent_id: "forged", agent_type: BLIND };
    // No agent variables at all while the supervisor runs: unconfirmed, not the orchestrator.
    await subagentStart(w, {}, forged, { supervision: () => RUNNING });
    // The OS places it in the daemon's tree: an agent, whatever its environment says.
    await subagentStart(w, {}, forged, { supervision: () => RUNNING, processCheck: () => "agent" });
    // A role that is not the orchestrator's, or only a session.
    await subagentStart(w, { ORCHID_ROLE: "reviewer" }, forged);
    await subagentStart(w, { ORCHID_SESSION_ID: "orch-s" }, forged);
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    expect(env.ledger.listEvents({ kind: "subagent.claim_refused" })).toHaveLength(4);
    expect(await rev.done("forged")).toMatchObject({ code: 1 });
    // While a supervisor runs, the orchestrator's role and session alone are not enough: without the
    // session's key from the supervisor's record, it names no one (#309).
    await subagentStart(w, ORCH, forged, { supervision: () => RUNNING });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    // Claude Code runs the hook with the orchestrator's environment, which holds its session's key.
    env.ledger.startSession("orch-s", "startup");
    const key = recordSession(env.ledger, { session: "orch-s", role: "orchestrator" });
    await subagentStart(w, { ...ORCH, ORCHID_SESSION_KEY: key }, { agent_id: "sub-1", agent_type: BLIND }, { supervision: () => RUNNING });
    expect((await rev.done("sub-1")).code).toBe(0);
  });

  it("refuses the hook from a worker that names the orchestrator but keeps its own session or place (#182)", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    const place = path.join(tempDir(), "wk");
    git(w.repo, "worktree", "add", "-q", "--detach", place, "orchid/parser");
    const wk = await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--worktree", place, "--session", "wk-1");
    expect(wk.code, wk.err).toBe(0);
    const forged = { agent_id: "forged", agent_type: BLIND };
    // Its own session, from the main checkout: the ledger names it a worker.
    await subagentStart(w, { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "wk-1" }, forged);
    // A session the ledger doesn't know, from its own worktree: the place names it a worker.
    await subagentStart(w, { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "made-up" }, forged, { cwd: place });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    expect(env.ledger.listEvents({ kind: "subagent.claim_refused" }).map((e) => e.payload.caller)).toEqual(["worker", "worker"]);
    expect(await rev.done("forged")).toMatchObject({ code: 1 });
  });

  it("lets the owner's own hook claim the reviewer when no supervisor runs (#182)", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    await subagentStart(w, {}, { agent_id: "sub-1", agent_type: BLIND });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-1");
    expect(env.ledger.listEvents({ kind: "subagent.claim_refused" })).toEqual([]);
    expect((await rev.done("sub-1")).code).toBe(0);
  });

  it("refuses a binding made before the frozen copy (no worktree key)", async () => {
    const { w, env } = await heldForReview();
    const rev = await reviewer(w, "parser", "rev-1");
    const key = `review.agent:${rev.id}`;
    const { worktree: _w, ...old } = JSON.parse(env.ledger.getSetting(key)!) as Record<string, unknown>;
    env.ledger.setSetting(key, JSON.stringify(old));
    expect(old).toMatchObject({ stream: "parser", session: "rev-1" });
    expect(await rev.as("review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(await rev.as("review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c")).toMatchObject({ code: 1 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", findings: [] });
  });

  it("a reviewer of one stream can't record another stream's review", async () => {
    const { w, env } = await heldForReview();
    env.ledger.addStream({ id: "lexer", branch: "orchid/lexer" });
    requestPreMergeReview(env.ledger, "lexer", { head: "c".repeat(40), areas: ["authority"] });
    const rev = await reviewer(w, "parser", "rev-1");
    expect(await rev.as("review", "done", "lexer")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for lexer") });
    expect(await rev.as("review", "finding", "lexer", "--title", "x", "--scenario", "s", "--evidence", "e", "--relevance", "plan", "--impact", "i", "--cause", "c")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for lexer") });
    expect(preMergeReview(env.ledger, "lexer")).toMatchObject({ status: "pending", findings: [] });
  });
});
