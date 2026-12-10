import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actor, askerTag, editProblem, isReservedTag, OWNER, OWNER_ONLY, RESERVED_TAG_PREFIXES, requireOwner } from "../../src/authority/index.js";
import { PURPOSE_END, PURPOSE_START } from "../../src/authority/paths.js";
import { runCli } from "../../src/cli/app.js";
import { servesOf } from "../../src/direction/record.js";
import { admitAgentTask } from "../../src/direction/serves.js";
import { NEXT_RELEASE } from "../../src/direction/goals.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { ownerOverride } from "../../src/ledger/override.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { healAfterFailure } from "../../src/streams/heal.js";
import { addWorktree, git, tempRepo, testLedger, testEnv } from "../helpers.js";

/** The caller as actor() names it from an environment alone (no socket binding). */
// Plain unit calls: Orchid has checked and no supervisor runs, unless the case says otherwise.
const actorEnv = (env: NodeJS.ProcessEnv, where?: Parameters<typeof actor>[1]) => actor({ env }, { supervised: () => false, ...where });

const AGENT = { ORCHID_ROLE: "orchestrator" };
const WORKER = { ORCHID_ROLE: "worker" };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const ledgerOf = (repo: string) => testLedger(path.join(repo, ".orchid", "orchid.db"));

describe("who is calling", () => {
  it("is the owner only with no agent marker in the environment", () => {
    expect(actorEnv({}).kind).toBe("owner");
    expect(actorEnv({ ORCHID_ACTOR: "owner (Discord)" })).toMatchObject({ kind: "owner", id: "owner (Discord)" });
    expect(actorEnv({ ORCHID_ROLE: "orchestrator" }).kind).toBe("orchestrator");
    // An agent's markers without the orchestrator's role are a worker's, never more (#105).
    expect(actorEnv({ ORCHID_SESSION_ID: "s1" }).kind).toBe("worker");
    expect(actorEnv({ ORCHID_SUPERVISED: "1" }).kind).toBe("worker");
    // An agent the OS found with none of its variables (src/cli/app.ts) is a worker too.
    expect(actorEnv({ ORCHID_SUPERVISED: "os" }).kind).toBe("worker");
    expect(actorEnv({ ORCHID_ROLE: "x", ORCHID_SESSION_ID: "s1" }).kind).toBe("worker");
    expect(actorEnv({ ORCHID_ROLE: "worker" }).kind).toBe("worker");
  });

  it("tells a worker that inherited the orchestrator's role by its session or its worktree", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const agents = () => [{ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt }];
    expect(actorEnv({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "sub-1" }, { agents })).toMatchObject({ kind: "worker", agent: "w1" });
    expect(actorEnv({ ORCHID_ROLE: "orchestrator" }, { agents, root: repo, cwd: wt })).toMatchObject({ kind: "worker", agent: "w1" });
    expect(actorEnv({ ORCHID_ROLE: "orchestrator" }, { agents, root: repo, cwd: repo }).kind).toBe("orchestrator");
  });

  it("refuses every owner-only action for agents, from one registry", () => {
    for (const action of Object.keys(OWNER_ONLY) as (keyof typeof OWNER_ONLY)[]) {
      expect(() => requireOwner(actorEnv(AGENT), action)).toThrow(OWNER_ONLY[action]);
      expect(() => requireOwner(OWNER, action)).not.toThrow();
    }
  });

  it("keeps Orchid's question tags for Orchid", () => {
    for (const tag of ["selfcheck:t1", "close_verify:T1", "plan:T1", "landing:web", "spec:T1", "regression:T1", "maintenance-poll:3", "goal:M3", "purpose:x", "followups:T1", "intent:purpose", "intent:release", "piece:goal/m3", "piece:task/T1:change", "supervisor", "owner"]) {
      expect(isReservedTag(tag)).toBe(true);
      expect(() => askerTag(actorEnv(AGENT), tag)).toThrow(/Orchid's own question tags/);
    }
    expect(askerTag(actorEnv(AGENT), undefined)).toBe("orchestrator");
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
    const q = ledger.askQuestion({ agent_id: "selfcheck:T1", kind: "confirm", text: "Past it? [abc1234567]", recommend: "reject", why: "no", override_key: "abc1234567" });
    expect(() => ledger.answerQuestion(q.id, "approve", actorEnv(AGENT))).toThrow(/Only the owner answers/);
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
      // actorEnv() gives each of them its role's plain id, which is not bound to T7, so the card refuses it.
      expect(r.code, JSON.stringify(env)).toBe(1);
      expect(r.err).toMatch(/Orchid's escalation card/);
    }
    const after = ledgerOf(repo);
    expect(after.getQuestion(card.questionId)).toMatchObject({ text: before.text, options: before.options, agent_id: "heal:T7" });
    expect(after.listQuestions()).toHaveLength(1);
    // The owner may still name an asker; an agent's ORCHID_ACTOR is ignored (#318).
    expect(askerTag(OWNER, "heal:T7")).toBe("heal:T7");
    expect(askerTag(actorEnv({ ...AGENT, ORCHID_ACTOR: "planner" }))).toBe("orchestrator");
    // askerTag still refuses a reserved identity, as a second layer behind actorEnv() and the ledger.
    expect(() => askerTag({ kind: "worker", id: "heal:T7" })).toThrow(/one of Orchid's own question tags/);
    expect(() => askerTag(actorEnv(WORKER), "approval:3")).toThrow(/one of Orchid's own question tags/);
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

  // Claude Code's Edit matches an LF old_string in a CRLF file, so the check must read the edit
  // that way too, and refuse an edit whose old_string it finds in neither form (#165 review).
  it("checks an Edit of a CRLF orchid.config.json the way the Edit tool applies it", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const file = path.join(wt, "orchid.config.json");
    const edit = (old_string: string, new_string: string) => editProblem({ kind: "worker", tool: "Edit", input: { file_path: file, old_string, new_string }, root: repo, worktree: wt });
    const multi = (edits: { old_string: string; new_string: string }[]) => editProblem({ kind: "worker", tool: "MultiEdit", input: { file_path: file, edits }, root: repo, worktree: wt });
    writeFileSync(file, '{\r\n  "gates": {\r\n    "tests": true\r\n  },\r\n  "docs": []\r\n}\r\n');
    expect(edit('"gates": {\n    "tests": true', '"gates": {\n    "tests": false')).toMatch(/owner's/);
    expect(edit('"tests": true', '"tests": false')).toMatch(/owner's/);
    expect(multi([{ old_string: '"docs": []', new_string: '"docs": ["a"]' }, { old_string: '"gates": {\n    "tests": true', new_string: '"gates": {\n    "tests": false' }])).toMatch(/owner's/);
    expect(edit('  },\n  "docs": []', '  },\n  "docs": ["a"]')).toBeUndefined();
    expect(edit('"docs": []', '"docs": ["a"]')).toBeUndefined();
    expect(edit('"nothing": 1', '"nothing": 2')).toMatch(/can't find/);
    writeFileSync(path.join(wt, "ROADMAP.md"), "# R\r\n<!-- orchid:purpose (x) -->\r\n**Purpose:** A\r\n<!-- /orchid:purpose -->\r\n## M1\r\n");
    const road = (old_string: string, new_string: string) => editProblem({ kind: "worker", tool: "Edit", input: { file_path: path.join(wt, "ROADMAP.md"), old_string, new_string }, root: repo, worktree: wt });
    expect(road("-->\n**Purpose:** A", "-->\n**Purpose:** B")).toMatch(/purpose section/);
    expect(road("## M1", "## M1\n### Parser")).toBeUndefined();
  });

  // Claude Code's Edit turns only CRLF into LF and keeps a lone CR (2.1.339), so an LF old_string can
  // match one place in Claude's view and another with every ending in LF (#288 review, round 2).
  it("checks an Edit where a lone CR moves the match: the purpose stays the owner's", () => {
    const repo = tempRepo();
    const file = path.join(repo, "ROADMAP.md");
    const raw = `# Roadmap\r\nnotes: A\rB\r\n${PURPOSE_START} -->\r\nA\r\nB\r\n${PURPOSE_END}\r\n`;
    writeFileSync(file, raw);
    const input = { file_path: file, old_string: "A\nB", new_string: "A\nEVIL" };
    for (const kind of ["orchestrator", "worker"] as const) expect(editProblem({ kind, tool: "Edit", input, root: repo }), kind).toMatch(/purpose|more than once/);
    // What Claude's Edit would do: one match in its view, in the purpose.
    const view = raw.replace(/\r\n/g, "\n");
    expect(view.split(input.old_string).length - 1).toBe(1);
    // Only a lone CR's own line: the purpose's lines are not in it, so the edit goes through.
    expect(editProblem({ kind: "orchestrator", tool: "Edit", input: { file_path: file, old_string: "notes: A\rB", new_string: "notes: AB" }, root: repo })).toBeUndefined();
    // Adding the lone CR in the first place is outside the purpose.
    writeFileSync(file, `# Roadmap\r\nnotes: AB\r\n${PURPOSE_START} -->\r\nA\r\nB\r\n${PURPOSE_END}\r\n`);
    expect(editProblem({ kind: "orchestrator", tool: "Edit", input: { file_path: file, old_string: "notes: AB", new_string: "notes: A\rB" }, root: repo })).toBeUndefined();
  });

  it("checks an Edit where a lone CR moves the match: the config's owner keys stay the owner's", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-cr");
    const file = path.join(wt, "orchid.config.json");
    const edit = (input: Record<string, unknown>, tool = "Edit") => editProblem({ kind: "worker", tool, input: { file_path: file, ...input }, root: repo, worktree: wt });
    // A lone CR is JSON white space: the nested maxStreams sits behind one.
    writeFileSync(file, `{\r\n  "notes": {"x": 1,\r"maxStreams": 1},\r\n  "x": 1,\r\n"maxStreams": 1\r\n}\r\n`);
    expect(edit({ old_string: `"x": 1,\n"maxStreams": 1`, new_string: `"x": 1,\n"maxStreams": 99` })).toMatch(/owner's|more than once/);
    expect(edit({ old_string: `"x": 1,\n"maxStreams": 1`, new_string: `"x": 1,\n"maxStreams": 99`, replace_all: true })).toMatch(/owner's|different text/);
    expect(edit({ edits: [{ old_string: `"notes"`, new_string: `"memo"` }, { old_string: `"x": 1,\n"maxStreams": 1`, new_string: `"x": 1,\n"maxStreams": 99` }] }, "MultiEdit")).toMatch(/owner's|more than once/);
  });

  it("refuses an Edit whose old_string is in a protected file more than once, and reads a config with a BOM", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-twice");
    const file = path.join(wt, "orchid.config.json");
    const edit = (input: Record<string, unknown>) => editProblem({ kind: "worker", tool: "Edit", input: { file_path: file, ...input }, root: repo, worktree: wt });
    writeFileSync(file, '{\n  "docs": [1],\n  "extra": [1]\n}\n');
    expect(edit({ old_string: "[1]", new_string: "[2]" })).toMatch(/more than once/);
    expect(edit({ old_string: "[1]", new_string: "[2]", replace_all: true })).toBeUndefined();
    expect(edit({ old_string: '"docs": [1]', new_string: '"docs": [2]' })).toBeUndefined();
    writeFileSync(file, '﻿{\n  "docs": [1],\n  "maxStreams": 2\n}\n');
    expect(edit({ old_string: '"docs": [1]', new_string: '"docs": [2]' })).toBeUndefined();
    expect(edit({ old_string: '"maxStreams": 2', new_string: '"maxStreams": 9' })).toMatch(/owner's/);
  });

  it("keeps the orchestrator out of the main checkout's config and settings", () => {
    const repo = tempRepo();
    const o = (file: string) => editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: path.join(repo, file), content: "{}" }, root: repo });
    expect(o("orchid.config.json")).toMatch(/owner's/);
    expect(o(".claude/settings.json")).toMatch(/permissions/);
    expect(o(".orchid/plans/T1.md")).toBeUndefined();
  });
});
