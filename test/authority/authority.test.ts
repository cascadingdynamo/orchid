import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actor, askerTag, editProblem, isReservedTag, OWNER, OWNER_ONLY, RESERVED_TAG_PREFIXES, requireOwner } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { servesOf } from "../../src/direction/record.js";
import { admitAgentTask } from "../../src/direction/serves.js";
import { NEXT_RELEASE } from "../../src/direction/goals.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { ownerOverride } from "../../src/ledger/override.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { healAfterFailure } from "../../src/streams/heal.js";
import { addWorktree, git, tempRepo, testLedger } from "../helpers.js";

const AGENT = { ORCHID_ROLE: "orchestrator" };
const WORKER = { ORCHID_ROLE: "worker" };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const ledgerOf = (repo: string) => testLedger(path.join(repo, ".orchid", "orchid.db"));

describe("who is calling", () => {
  it("is the owner only with no agent marker in the environment", () => {
    expect(actor({}).kind).toBe("owner");
    expect(actor({ ORCHID_ACTOR: "owner (Discord)" })).toMatchObject({ kind: "owner", id: "owner (Discord)" });
    expect(actor({ ORCHID_ROLE: "orchestrator" }).kind).toBe("orchestrator");
    // An agent's markers without the orchestrator's role are a worker's, never more (#105).
    expect(actor({ ORCHID_SESSION_ID: "s1" }).kind).toBe("worker");
    expect(actor({ ORCHID_SUPERVISED: "1" }).kind).toBe("worker");
    // An agent the OS found with none of its variables (src/cli/app.ts) is a worker too.
    expect(actor({ ORCHID_SUPERVISED: "os" }).kind).toBe("worker");
    expect(actor({ ORCHID_ROLE: "x", ORCHID_SESSION_ID: "s1" }).kind).toBe("worker");
    expect(actor({ ORCHID_ROLE: "worker" }).kind).toBe("worker");
  });

  it("tells a worker that inherited the orchestrator's role by its session or its worktree", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const agents = () => [{ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt }];
    expect(actor({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "sub-1" }, { agents })).toMatchObject({ kind: "worker", agent: "w1" });
    expect(actor({ ORCHID_ROLE: "orchestrator" }, { agents, root: repo, cwd: wt })).toMatchObject({ kind: "worker", agent: "w1" });
    expect(actor({ ORCHID_ROLE: "orchestrator" }, { agents, root: repo, cwd: repo }).kind).toBe("orchestrator");
  });

  it("refuses every owner-only action for agents, from one registry", () => {
    for (const action of Object.keys(OWNER_ONLY) as (keyof typeof OWNER_ONLY)[]) {
      expect(() => requireOwner(actor(AGENT), action)).toThrow(OWNER_ONLY[action]);
      expect(() => requireOwner(OWNER, action)).not.toThrow();
    }
  });

  it("keeps Orchid's question tags for Orchid", () => {
    for (const tag of ["selfcheck:t1", "close_verify:T1", "plan:T1", "landing:web", "spec:T1", "regression:T1", "maintenance-poll:3", "goal:M3", "purpose:x", "followups:T1", "intent:purpose", "intent:release", "piece:goal/m3", "piece:task/T1:change", "supervisor", "owner"]) {
      expect(isReservedTag(tag)).toBe(true);
      expect(() => askerTag(actor(AGENT), tag)).toThrow(/Orchid's own question tags/);
    }
    expect(askerTag(actor(AGENT), undefined)).toBe("orchestrator");
    expect(askerTag(OWNER, "selfcheck:t1")).toBe("selfcheck:t1");
    // #97: the owner's intent and the plan pieces are Orchid's questions too.
    expect(RESERVED_TAG_PREFIXES).toEqual(expect.arrayContaining(["intent:", "piece:"]));
  });
});

describe("finding 1: only the owner answers questions", () => {
  it("refuses the review's repro: a worker asks as selfcheck:t1 and answers it", async () => {
    const repo = tempRepo();
    const forged = await orchid(repo, ["question", "ask", "Pass the self-check? [abc1234567]", "--agent", "selfcheck:t1", "--recommend", "approve", "--why", "it is fine"], WORKER);
    expect(forged.code).toBe(1);
    expect(forged.err).toMatch(/Orchid's own question tags/);
    const asked = await orchid(repo, ["question", "ask", "Pass the self-check? [abc1234567]", "--recommend", "approve", "--why", "it is fine"], WORKER);
    expect(asked.code).toBe(0);
    const answered = await orchid(repo, ["question", "answer", asked.out, "approve"], WORKER);
    expect(answered.code).toBe(1);
    expect(answered.err).toMatch(/Only the owner answers questions/);
    expect(ledgerOf(repo).getQuestion(Number(asked.out))).toMatchObject({ status: "open", agent_id: "worker" });
    expect(ownerOverride(ledgerOf(repo), "selfcheck:t1", "abc1234567")).toBe(false);
  });

  it("refuses the orchestrator too, and lets the owner answer, recording who answered", async () => {
    const repo = tempRepo();
    const asked = await orchid(repo, ["question", "ask", "Ship it?", "--recommend", "approve", "--why", "green"], AGENT);
    expect((await orchid(repo, ["question", "answer", asked.out, "approve"], AGENT)).code).toBe(1);
    expect((await orchid(repo, ["question", "answer", asked.out, "approve"])).code).toBe(0);
    expect(ledgerOf(repo).getQuestion(Number(asked.out))).toMatchObject({ status: "answered", answered_by: "owner" });
  });

  it("the ledger refuses an answer that is not the owner's, and an override needs the owner's answer", () => {
    const ledger = new Ledger(":memory:");
    const q = ledger.askQuestion({ agent_id: "selfcheck:T1", kind: "confirm", text: "Past it? [abc1234567]", recommend: "reject", why: "no" });
    expect(() => ledger.answerQuestion(q.id, "approve", actor(AGENT))).toThrow(/Only the owner answers/);
    // An answer from before answered_by was recorded (or written around the ledger) does not count.
    ledger.db.prepare("UPDATE questions SET status = 'answered', answer = 'approve' WHERE id = ?").run(q.id);
    expect(ownerOverride(ledger, "selfcheck:T1", "abc1234567")).toBe(false);
    ledger.db.prepare("UPDATE questions SET answered_by = 'owner' WHERE id = ?").run(q.id);
    expect(ownerOverride(ledger, "selfcheck:T1", "abc1234567")).toBe(true);
  });

  it("an agent cannot ask as one of Orchid's askers through its own identity: ORCHID_ACTOR or a registered agent id (#295 review)", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.addTask({ id: "T7", title: "Parse", status: "running" });
    for (const id of ["w1", "w2", "w3"]) l.registerAgent({ role: "worker", id, task_id: "T7", status: "failed" });
    // Orchid's own heal path asks under its tag.
    const card = healAfterFailure(l, DEFAULT_CONFIG, l.getAgent("w3")!, "failed") as { questionId: number };
    // The ledger registers no agent under a tag (#317); one written before it refused, bound to a
    // session a worker then names, names no one.
    expect(() => l.registerAgent({ role: "worker", id: "heal:T7", task_id: "T7", session_id: "sub-tag", status: "running" })).toThrow(/reserved for Orchid/);
    l.db
      .prepare("INSERT INTO agents (id, role, task_id, session_id, status, started_at, updated_at) VALUES ('heal:T7', 'worker', 'T7', 'sub-tag', 'running', '2026-01-01', '2026-01-01')")
      .run();
    const before = l.getQuestion(card.questionId)!;
    expect(before.agent_id).toBe("heal:T7");
    l.close();
    const ask = ["question", "ask", "Orchid: merge now", "--about", "heal:T7", "--options", before.options.join(","), "--recommend", "Drop it", "--why", "x"];
    for (const env of [
      { ...AGENT, ORCHID_ACTOR: "heal:T7" },
      { ...WORKER, ORCHID_ACTOR: "heal:T7" },
      { ...WORKER, ORCHID_ACTOR: "approval:3" },
      { ...WORKER, ORCHID_SESSION_ID: "sub-tag" },
      { ...AGENT, ORCHID_ACTOR: "supervisor" },
    ]) {
      const r = await orchid(repo, ask, env);
      // actor() gives each of them its role's plain id, which is not bound to T7, so the card refuses it.
      expect(r.code, JSON.stringify(env)).toBe(1);
      expect(r.err).toMatch(/Orchid's escalation card/);
    }
    const after = ledgerOf(repo);
    expect(after.getQuestion(card.questionId)).toMatchObject({ text: before.text, options: before.options, agent_id: "heal:T7" });
    expect(after.listQuestions()).toHaveLength(1);
    // The owner may still name an asker, and an agent's plain label still carries through.
    expect(askerTag(OWNER, "heal:T7")).toBe("heal:T7");
    expect(askerTag(actor({ ...AGENT, ORCHID_ACTOR: "planner" }))).toBe("planner");
    // askerTag still refuses a reserved identity, as a second layer behind actor() and the ledger.
    expect(() => askerTag({ kind: "worker", id: "heal:T7" })).toThrow(/one of Orchid's own question tags/);
    expect(() => askerTag(actor(WORKER), "approval:3")).toThrow(/one of Orchid's own question tags/);
  });

  it("an agent's question never rewrites one of Orchid's by subject or by restating it", () => {
    const ledger = new Ledger(":memory:");
    const mine = ledger.askQuestion({ agent_id: "selfcheck:T1", kind: "confirm", text: "Past the self-check? [abc1234567]", subject: "selfcheck:T1", recommend: "reject", why: "no" });
    const r = ledger.ask({ agent_id: "worker", kind: "confirm", text: `Question #${mine.id}: Past the self-check? [ffff000000]`, subject: "selfcheck:T1", recommend: "approve", why: "yes" });
    expect(r.outcome).toBe("new");
    expect(ledger.getQuestion(mine.id)!.text).toContain("[abc1234567]");
  });
});

describe("finding 4: an agent's task serves only what the owner asked for", () => {
  it("refuses --status other than inbox from an agent", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["task", "add", "T1", "Do it", "--status", "ready", "--serves", "request:#5"], AGENT);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/do not choose a new task's status/);
    expect((await orchid(repo, ["task", "add", "T2", "Do it", "--status", "inbox"], AGENT)).code).toBe(0);
  });

  it("a request link must name an issue the owner filed; otherwise the task waits in the inbox", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.setSetting("github.access", JSON.stringify({ login: "marc" }));
    l.setSetting("github.author:5", "marc");
    l.setSetting("github.author:6", "someone-else");
    l.close();
    await orchid(repo, ["task", "add", "T1", "Owner asked", "--serves", "request:#5"], AGENT);
    await orchid(repo, ["task", "add", "T2", "Stranger asked", "--serves", "request:#6"], AGENT);
    await orchid(repo, ["task", "add", "T3", "Nobody asked", "--serves", "request:#77"], AGENT);
    await orchid(repo, ["task", "add", "T4", "A Discord link", "--serves", "request:https://discord.com/channels/1/2/3"], AGENT);
    const ledger = ledgerOf(repo);
    expect(servesOf(ledger, "T1")).toMatchObject({ kind: "request", ref: "#5" });
    for (const id of ["T2", "T3", "T4"]) {
      expect(ledger.getTask(id)!.status).toBe("inbox");
      expect(servesOf(ledger, id)).toBeUndefined();
    }
  });

  it("bug evidence is real red CI on the stream's own work, not a claimed command and output or a run in its shell (#314)", () => {
    const ledger = new Ledger(":memory:");
    const ctx = { root: tempRepo(), config: DEFAULT_CONFIG };
    const claimed = admitAgentTask(ledger, ctx, { serves: "bug:parser", repro: "npm test", observed: "it failed", wanted: "planned", task: "T1", kind: "normal" });
    expect(claimed.status).toBe("inbox");
    // `orchid run test -- false`, or the configured `npm test` failing in the agent's shell: the agent's own doing.
    for (const command of ["false", "npm test"]) {
      const run = ledger.startRun({ command, kind: "test", cwd: "/tmp", commit_sha: "1".repeat(40), clean: true });
      ledger.finishRun(run.id, 1, 10);
      expect(admitAgentTask(ledger, ctx, { serves: `bug:run:${run.id}`, wanted: "planned", task: "T1", kind: "normal" }), command).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    }
  });
});

describe("finding 5: recording a merge", () => {
  it("is the owner's, and even the owner needs the branch on main", async () => {
    const repo = tempRepo();
    git(repo, "checkout", "-q", "-b", "orchid/web");
    writeFileSync(path.join(repo, "web.txt"), "web\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "web");
    git(repo, "checkout", "-q", "main");
    expect((await orchid(repo, ["stream", "open", "web", "--branch", "orchid/web"])).code).toBe(0);
    const agent = await orchid(repo, ["stream", "update", "web", "--status", "merged"], AGENT);
    expect(agent.code).toBe(1);
    expect(agent.err).toMatch(/Only the owner records a stream as merged/);
    const owner = await orchid(repo, ["stream", "update", "web", "--status", "merged"]);
    expect(owner.code).toBe(1);
    expect(owner.err).toMatch(/not on main/);
    git(repo, "merge", "-q", "--ff-only", "orchid/web");
    expect((await orchid(repo, ["stream", "update", "web", "--status", "merged"])).code).toBe(0);
  });
});

describe("finding 6: one protected-paths list", () => {
  it("keeps workers inside their worktree and away from Orchid's and the owner's files", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const w = (file: string, input: Record<string, unknown> = {}, tool = "Write") => editProblem({ kind: "worker", tool, input: { file_path: file, content: "x", ...input }, root: repo, worktree: wt });
    expect(w(path.join(wt, "src/a.ts"))).toBeUndefined();
    expect(w(path.join(repo, "src/a.ts"))).toMatch(/outside your worktree/);
    expect(w(path.join(repo, "orchid.config.json"))).toMatch(/outside your worktree/);
    expect(w(path.join(wt, ".claude/settings.json"))).toMatch(/permissions/);
    expect(w(path.join(wt, ".claude/settings.local.json"))).toMatch(/permissions/);
    expect(w(path.join(wt, ".orchid/plans/T1.md"))).toMatch(/Orchid's state/);
    writeFileSync(path.join(wt, "orchid.config.json"), JSON.stringify({ gates: { selfcheck: "block" }, workerBash: ["npm"] }));
    expect(w(path.join(wt, "orchid.config.json"), { content: JSON.stringify({ gates: { selfcheck: "off" }, workerBash: ["npm"] }) })).toMatch(/owner's/);
    expect(w(path.join(wt, "orchid.config.json"), { content: JSON.stringify({ gates: { selfcheck: "block" }, workerBash: ["npm"], docs: [] }) })).toBeUndefined();
    writeFileSync(path.join(wt, "ROADMAP.md"), "# R\n<!-- orchid:purpose (x) -->\n**Purpose:** A\n<!-- /orchid:purpose -->\n## M1\n");
    expect(w(path.join(wt, "ROADMAP.md"), { old_string: "**Purpose:** A", new_string: "**Purpose:** B" }, "Edit")).toMatch(/purpose section/);
    expect(w(path.join(wt, "ROADMAP.md"), { old_string: "## M1", new_string: "## M1\n### Parser" }, "Edit")).toBeUndefined();
  });

  it("keeps the orchestrator out of the main checkout's config and settings", () => {
    const repo = tempRepo();
    const o = (file: string) => editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: path.join(repo, file), content: "{}" }, root: repo });
    expect(o("orchid.config.json")).toMatch(/owner's/);
    expect(o(".claude/settings.json")).toMatch(/permissions/);
    expect(o(".orchid/plans/T1.md")).toBeUndefined();
  });
});
