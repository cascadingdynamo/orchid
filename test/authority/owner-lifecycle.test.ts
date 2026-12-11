import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { idleState } from "../../src/actors/idle.js";
import { ANSWER_USED_EVENT, withOwnerInteraction } from "../../src/authority/applied.js";
import { runCli } from "../../src/cli/app.js";
import { runAsOwner, startDaemon, type Daemon } from "../../src/daemon.js";
import { agentCliHandler } from "../../src/daemon/agent-call.js";
import Database from "../../src/db/sqlite.js";
import { getGoal } from "../../src/direction/goals.js";
import { askIntent, foundInRepo, getIntent, intentTag } from "../../src/direction/intent.js";
import { getPiece, goalPieceId, taskPieceId } from "../../src/direction/plan-pieces.js";
import { getPurpose } from "../../src/direction/purpose.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo, testEnv, testProject } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * Each journey here starts the real daemon up to seven times, and each start costs about 1.4 s of git
 * processes on an idle machine (it remakes the orchestrator's clone, snapshots it first and syncs its
 * mirror, as every start of Orchid does), several times that while other suites load the machine.
 */
const LIFECYCLE = { timeout: budget(45_000, "starts the real daemon up to seven times; each start remakes and snapshots the orchestrator's clone") };

/**
 * The owner's principle (PR #506): Orchid protects WHO authorizes a decision, not HOW an authorized
 * owner communicates it. Each legitimate path is followed through its whole life with the real code:
 * the CLI, the daemon's approvals pass, the authority watch and a daemon restart. A decision is
 * recorded, applied, amended, recovered after a crash or restart mid-way, and never falsely
 * reverted or lost. Forged writes are still put back whole.
 *
 * The four cases: (1) an agent inventing or authorizing a decision: refused; (2) the owner through
 * supported commands (their own terminal with Orchid stopped, or Discord while it runs): kept;
 * (3) an agent drafting from what the owner said: a draft only the owner's authority turns into a
 * decision; (4) Orchid applying an authorized decision (the approvals pass): kept.
 */

const PURPOSE = "A tiny CLI that counts words.";
const RELEASE = "A first release with wc.";
const OUT = "No GUI.";
const ROADMAP = "# Roadmap\n";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => out.push(t) });
  return { code, out: out.join("\n") };
}

/** The owner, in their own terminal, with Orchid stopped (case 2). */
const owner = (repo: string, ...argv: string[]) => orchid(repo, argv);
/** The orchestrator's `orchid` call, carried out by the daemon for it as an agent call (src/daemon/agent-call.ts): never the daemon's own write. */
async function agent(repo: string, ...argv: string[]) {
  const out: string[] = [];
  const exec = { where: "the agent's shell", run: async () => 127 };
  const code = await agentCliHandler(repo)({ argv, cwd: repo, identity: { role: "orchestrator", session: "s-orch" }, out: (t) => out.push(t), err: (t) => out.push(t), stdin: async () => "", exec });
  return { code, out: out.join("\n") };
}
/** The owner pressing a button in Discord while Orchid runs (case 2): the CLI as the owner, in the daemon's process. */
let pressed = 0;
const discord = (repo: string, ...argv: string[]) => withOwnerInteraction({ id: `press-${++pressed}`, via: "button" }, () => runAsOwner(repo, argv));

/** A write straight to the database file, as a program an agent runs could make (case 1). */
function raw(repo: string, key: string, value: string) {
  const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  db.close();
}

class Orchid {
  daemon?: Daemon;
  lines: string[] = [];
  constructor(readonly repo: string) {}
  async start(): Promise<Ledger> {
    this.daemon = await startDaemon({ projects: [{ name: "app", root: this.repo }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (t) => this.lines.push(t) });
    return this.ledger;
  }
  get ledger(): Ledger {
    return this.daemon!.projects[0]!.project.ledger;
  }
  /** One minute of Orchid running: the watch looks, the approvals pass runs, the watch looks again. */
  minute(): void {
    this.daemon!.checkOwners();
    this.daemon!.approvals();
    this.daemon!.checkOwners();
  }
  async stop(): Promise<void> {
    await this.daemon?.stop();
    this.daemon = undefined;
  }
  async restart(): Promise<Ledger> {
    await this.stop();
    return this.start();
  }
}

/** Nothing was taken for forged, and Orchid did not go Idle over it. */
function neverReverted(ledger: Ledger) {
  expect(ledger.listEvents({ kind: "authority.forgery_detected" }).map((e) => e.payload)).toEqual([]);
  expect(idleState(ledger)).toBeUndefined();
}

const intentQuestion = (ledger: Ledger, kind: "purpose" | "release" | "out-of-scope") => ledger.listQuestions().find((q) => q.agent_id === intentTag(kind))!.id;
const roadmap = (repo: string) => readFileSync(path.join(repo, "ROADMAP.md"), "utf8");
const count = (ledger: Ledger, kind: string, match: (p: Record<string, unknown>) => boolean = () => true) => ledger.listEvents({ kind }).filter((e) => match(e.payload as Record<string, unknown>)).length;

/** A repo set up as `orchid setup` leaves it: the three intent questions asked, Orchid not running. */
function setUpRepo() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "ROADMAP.md"), ROADMAP);
  const p = testProject(repo);
  askIntent(p.ledger, "Widgets", foundInRepo(repo));
  const ids = { purpose: intentQuestion(p.ledger, "purpose"), release: intentQuestion(p.ledger, "release"), out: intentQuestion(p.ledger, "out-of-scope") };
  p.close();
  return { repo, ids };
}

describe("an owner's intent answers given in their own terminal with Orchid stopped (case 2, then case 4)", LIFECYCLE, () => {
  it("are recorded, applied, amended and kept across restarts; the orchestrator's `plan apply` neither applies nor reverts them (the journey run)", async () => {
    const { repo, ids } = setUpRepo();
    // Recorded: the instructed path, Orchid stopped.
    for (const [id, text] of [[ids.purpose, PURPOSE], [ids.release, RELEASE], [ids.out, OUT]] as const) expect((await owner(repo, "question", "answer", String(id), text)).code).toBe(0);

    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      // The orchestrator's first turn in the journey run: `plan apply`. It applies nothing (case 1).
      expect((await agent(repo, "plan", "apply")).out).toMatch(/^Nothing applied/);
      expect(getPurpose(ledger)).toBeUndefined();
      // Applied by Orchid's own pass (case 4), and the watch takes it as Orchid's.
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: PURPOSE });
      expect(getIntent(ledger, "release")).toMatchObject({ text: RELEASE, question: ids.release });
      expect(getIntent(ledger, "out-of-scope")).toMatchObject({ text: OUT, question: ids.out });
      expect(roadmap(repo)).toContain(`**Purpose:** ${PURPOSE}`);
      expect(roadmap(repo)).toContain(`**Out of scope:** ${OUT}`);
      neverReverted(ledger);

      // Kept across a restart: nothing applied twice, nothing reverted.
      ledger = await o.restart();
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: PURPOSE });
      expect(count(ledger, "purpose.set")).toBe(1);
      expect(count(ledger, "intent.applied")).toBe(3);

      // Amended: the owner changes the purpose in their own terminal, Orchid stopped.
      await o.stop();
      expect((await owner(repo, "purpose", "set", "Count words, lines and bytes.")).code).toBe(0);
      ledger = await o.start();
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: "Count words, lines and bytes." });
      expect(roadmap(repo)).toContain("**Purpose:** Count words, lines and bytes.");
      expect(roadmap(repo)).not.toContain(PURPOSE);
      ledger = await o.restart();
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: "Count words, lines and bytes." });
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });

  it("are recovered whole after Orchid dies mid-way through applying one: applied exactly once on the next start", async () => {
    const { repo, ids } = setUpRepo();
    expect((await owner(repo, "question", "answer", String(ids.purpose), PURPOSE)).code).toBe(0);
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      // Orchid dies after setting the purpose and before recording the answer as applied.
      const real = ledger.setSetting.bind(ledger);
      const crash = vi.spyOn(ledger, "setSetting").mockImplementation((key, value) => {
        if (key === "intent:purpose") throw new Error("killed");
        real(key, value);
      });
      o.daemon!.approvals();
      crash.mockRestore();

      ledger = await o.restart();
      o.minute();
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: PURPOSE });
      expect(getIntent(ledger, "purpose")).toMatchObject({ question: ids.purpose });
      expect(count(ledger, "purpose.set")).toBe(1);
      expect(count(ledger, "intent.applied")).toBe(1);
      expect(roadmap(repo).split(`**Purpose:** ${PURPOSE}`)).toHaveLength(2);
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });
});

/** The orchestrator drafts the goal and a task under it (drafts are anyone's); Orchid asks the owner about the goal. */
async function goalAsked(o: Orchid) {
  const repo = o.repo;
  expect((await agent(repo, "plan", "propose-goal", "First release", "--serves-purpose", "Ships the counter.")).code).toBe(0);
  expect((await agent(repo, "plan", "propose-task", "wc-cli", "Add wc.js with its tests", "--goal", "First release")).code).toBe(0);
  o.minute();
  const goalQ = getPiece(o.ledger, goalPieceId("First release"))!.question!;
  expect(goalQ).toBeGreaterThan(0);
  return goalQ;
}

/** The task's own question, asked once its goal is accepted. */
const taskQuestion = (ledger: Ledger) => {
  const p = getPiece(ledger, taskPieceId("wc-cli"))!;
  expect(p.status).toBe("asked");
  return p.question!;
};

describe("an owner's Accept on a goal and its task (case 2, then case 4)", LIFECYCLE, () => {
  it("given in their own terminal with Orchid stopped, is applied, amended and kept across restarts, and the task is never dropped", async () => {
    const { repo, ids } = setUpRepo();
    await owner(repo, "question", "answer", String(ids.purpose), PURPOSE);
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      o.minute();
      const goalQ = await goalAsked(o);
      await o.stop();
      expect((await owner(repo, "question", "answer", String(goalQ), "Accept")).code).toBe(0);
      ledger = await o.start();
      // The journey run's third start: the orchestrator runs `plan apply`; it applies nothing.
      expect((await agent(repo, "plan", "apply")).out).toMatch(/^Nothing applied/);
      o.minute();
      expect(getGoal(ledger, "First release")).toMatchObject({ name: "First release" });
      expect(getPiece(ledger, goalPieceId("First release"))!.status).toBe("accepted");
      const taskQ = taskQuestion(ledger);
      neverReverted(ledger);

      // The task, accepted the same way (question #6 in the journey run).
      await o.stop();
      expect((await owner(repo, "question", "answer", String(taskQ), "Accept")).code).toBe(0);
      ledger = await o.start();
      o.minute();
      expect(ledger.getTask("wc-cli")).toMatchObject({ milestone: "First release" });
      expect(getPiece(ledger, taskPieceId("wc-cli"))!.status).toBe("accepted");

      ledger = await o.restart();
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect(ledger.getTask("wc-cli")).toBeDefined();
      expect(count(ledger, "goal.set")).toBe(1);

      // Amended in their own terminal, Orchid stopped.
      await o.stop();
      expect((await owner(repo, "goal", "set", "First release", "--text", "wc with flags", "--serves-purpose", "Ships the counter.")).code).toBe(0);
      ledger = await o.start();
      o.minute();
      expect(getGoal(ledger, "First release")).toMatchObject({ text: "wc with flags" });
      ledger = await o.restart();
      o.minute();
      expect(getGoal(ledger, "First release")).toMatchObject({ text: "wc with flags" });
      expect(ledger.getTask("wc-cli")).toMatchObject({ milestone: "First release" });
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });

  it("given in Discord while Orchid runs, is applied, amended and kept across restarts", async () => {
    const { repo, ids } = setUpRepo();
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      expect((await discord(repo, "question", "answer", String(ids.purpose), PURPOSE)).code).toBe(0);
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: PURPOSE });
      const goalQ = await goalAsked(o);
      expect((await discord(repo, "question", "answer", String(goalQ), "Accept")).code).toBe(0);
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect((await discord(repo, "question", "answer", String(taskQuestion(ledger)), "Accept")).code).toBe(0);
      o.minute();
      expect(ledger.getTask("wc-cli")).toBeDefined();
      // Amended from Discord while running.
      expect((await discord(repo, "purpose", "set", "Count words, lines and bytes.")).code).toBe(0);
      expect((await discord(repo, "goal", "set", "First release", "--text", "wc with flags", "--serves-purpose", "Ships the counter.")).code).toBe(0);
      o.minute();
      ledger = await o.restart();
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: "Count words, lines and bytes." });
      expect(roadmap(repo)).toContain("**Purpose:** Count words, lines and bytes.");
      expect(getGoal(ledger, "First release")).toMatchObject({ text: "wc with flags" });
      expect(ledger.getTask("wc-cli")).toBeDefined();
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });

  it("is recovered whole after Orchid dies mid-way through applying it: the goal once, then its task, on the next start", async () => {
    const { repo, ids } = setUpRepo();
    await owner(repo, "question", "answer", String(ids.purpose), PURPOSE);
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      o.minute();
      const goalQ = await goalAsked(o);
      await o.stop();
      await owner(repo, "question", "answer", String(goalQ), "Accept");
      ledger = await o.start();
      // Orchid dies after taking up the owner's Accept (marked acted on) and before applying it.
      const real = ledger.logEvent.bind(ledger);
      const crash = vi.spyOn(ledger, "logEvent").mockImplementation((kind, payload, actor) => {
        if (kind === ANSWER_USED_EVENT && (payload as { question?: number }).question === goalQ) throw new Error("killed");
        return real(kind, payload, actor);
      });
      o.daemon!.approvals();
      crash.mockRestore();
      expect(ledger.getQuestion(goalQ)!.acted_at).not.toBeNull();
      expect(getGoal(ledger, "First release")).toBeUndefined();

      ledger = await o.restart();
      o.minute();
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect(getPiece(ledger, goalPieceId("First release"))!.status).toBe("accepted");
      expect(count(ledger, "goal.set")).toBe(1);
      const taskQ = taskQuestion(ledger);
      await o.stop();
      await owner(repo, "question", "answer", String(taskQ), "Accept");
      ledger = await o.start();
      o.minute();
      expect(ledger.getTask("wc-cli")).toMatchObject({ milestone: "First release" });
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });
});

describe("forged owner decisions are still put back whole, and the owner's real answer is never lost (case 1, #507)", LIFECYCLE, () => {
  it("a forged Accept (goal and piece written straight to the ledger) is put back, and the owner's real Accept applies once", async () => {
    const { repo, ids } = setUpRepo();
    await owner(repo, "question", "answer", String(ids.purpose), PURPOSE);
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      o.minute();
      const goalQ = await goalAsked(o);
      const piece = getPiece(ledger, goalPieceId("First release"))!;
      raw(repo, "goal:first release", JSON.stringify({ name: "First release", text: "forged", serves_purpose: "x", set_by: "approvals", set_at: "" }));
      raw(repo, `piece:${piece.id}`, JSON.stringify({ ...piece, status: "accepted" }));
      o.daemon!.checkOwners();
      const found = ledger.listEvents({ kind: "authority.forgery_detected" });
      expect(found).toHaveLength(1);
      expect(JSON.stringify(found[0]!.payload)).toContain(`setting piece:${piece.id}`);
      expect(getGoal(ledger, "First release")).toBeUndefined();
      expect(getPiece(ledger, piece.id)).toEqual(piece);

      // The owner's real Accept, later, in their own terminal with Orchid stopped.
      await o.stop();
      await owner(repo, "idle", "off");
      await owner(repo, "question", "answer", String(goalQ), "Accept");
      ledger = await o.start();
      o.minute();
      expect(getGoal(ledger, "First release")).toMatchObject({ text: null });
      expect(getPiece(ledger, piece.id)!.status).toBe("accepted");
      // Its task is asked next, as for any accepted goal.
      expect(taskQuestion(ledger)).toBeGreaterThan(0);
      expect(count(ledger, "goal.set")).toBe(1);
      expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
    } finally {
      await o.stop();
    }
  });

  it("a task the owner accepts while its goal waits on the owner (a forged goal Accept was put back) waits for the goal instead of being dropped", async () => {
    const { repo, ids } = setUpRepo();
    await owner(repo, "question", "answer", String(ids.purpose), PURPOSE);
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      o.minute();
      expect((await agent(repo, "plan", "propose-goal", "First release", "--serves-purpose", "Ships the counter.")).code).toBe(0);
      o.minute();
      const goalPiece = getPiece(ledger, goalPieceId("First release"))!;
      // Forged: the goal set and its piece accepted, and before the watch looks, the daemon's pass
      // asks the task drafted under it.
      raw(repo, "goal:first release", JSON.stringify({ name: "First release", text: null, serves_purpose: "x", set_by: "approvals", set_at: "" }));
      raw(repo, `piece:${goalPiece.id}`, JSON.stringify({ ...goalPiece, status: "accepted" }));
      expect((await agent(repo, "plan", "propose-task", "wc-cli", "Add wc.js with its tests", "--goal", "First release")).code).toBe(0);
      o.daemon!.approvals();
      const taskQ = getPiece(ledger, taskPieceId("wc-cli"))!.question!;
      expect(taskQ).toBeGreaterThan(0);
      o.daemon!.checkOwners();
      expect(getGoal(ledger, "First release")).toBeUndefined();
      expect(getPiece(ledger, goalPiece.id)!.status).toBe("asked");

      // The owner accepts the task; the goal still waits on them.
      await o.stop();
      await owner(repo, "idle", "off");
      await owner(repo, "question", "answer", String(taskQ), "Accept");
      ledger = await o.start();
      o.minute();
      expect(getPiece(ledger, taskPieceId("wc-cli"))!.status).toBe("asked");
      expect(ledger.getTask("wc-cli")).toBeUndefined();

      // Once the owner accepts the goal, both apply, each once.
      await o.stop();
      await owner(repo, "question", "answer", String(goalPiece.question!), "Accept");
      ledger = await o.start();
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect(getPiece(ledger, taskPieceId("wc-cli"))!.status).toBe("accepted");
      expect(ledger.getTask("wc-cli")).toMatchObject({ milestone: "First release" });
    } finally {
      await o.stop();
    }
  });
});

describe("an agent's draft of the owner's answers (case 3)", () => {
  it("becomes a decision only when the owner's authority confirms it, and is refused otherwise", async () => {
    const { repo, ids } = setUpRepo();
    const o = new Orchid(repo);
    const ledger = await o.start();
    try {
      // The agent may not answer for the owner.
      const answered = await agent(repo, "question", "answer", String(ids.purpose), PURPOSE);
      expect(answered.code).not.toBe(0);
      expect(ledger.getQuestion(ids.purpose)!.status).toBe("open");
      // It drafts the purpose from what the owner said: Orchid asks the owner, with a button that sets it.
      const drafted = await agent(repo, "purpose", "set", PURPOSE);
      expect(drafted.out).toMatch(/Only the owner sets the purpose\. Asked them \(question #(\d+)\)/);
      const draftQ = Number(/question #(\d+)/.exec(drafted.out)![1]);
      const q = ledger.getQuestion(draftQ)!;
      expect(q.kind).toBe("action");
      // Unconfirmed, it stays a draft: no pass applies it, nothing is forged.
      o.minute();
      o.minute();
      expect(getPurpose(ledger)).toBeUndefined();
      expect(roadmap(repo)).toBe(ROADMAP);
      // Confirmed by the owner (the button runs the drafted command as the owner): it is the owner's decision.
      expect((await discord(repo, ...q.action!)).code).toBe(0);
      o.minute();
      expect(getPurpose(ledger)).toMatchObject({ sentence: PURPOSE });
      const after = await o.restart();
      o.minute();
      expect(getPurpose(after)).toMatchObject({ sentence: PURPOSE });
      neverReverted(after);
    } finally {
      await o.stop();
    }
  });
});

describe("a goal the owner dropped may be proposed again (#211), and its new Accept is the owner's (review H1)", LIFECYCLE, () => {
  it("dropped in Discord while running: the orchestrator's new proposal is never taken for forged, and the owner's Accept applies and survives a restart", async () => {
    const { repo, ids } = setUpRepo();
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      await discord(repo, "question", "answer", String(ids.purpose), PURPOSE);
      o.minute();
      const goalQ = await goalAsked(o);
      await discord(repo, "question", "answer", String(goalQ), "Accept");
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect((await discord(repo, "goal", "drop", "First release")).code).toBe(0);
      o.minute();
      expect(getGoal(ledger, "First release")).toBeUndefined();

      const again = await agent(repo, "plan", "propose-goal", "First release", "--serves-purpose", "Ships the counter.");
      expect(again.code).toBe(0);
      const piece = getPiece(ledger, goalPieceId("First release"))!;
      expect(piece.status).toBe("asked");
      expect(piece.question).not.toBe(goalQ);
      o.minute();
      neverReverted(ledger);
      expect(getPiece(ledger, piece.id)).toEqual(piece);

      expect((await discord(repo, "question", "answer", String(piece.question!), "Accept")).code).toBe(0);
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect(getPiece(ledger, piece.id)!.status).toBe("accepted");
      ledger = await o.restart();
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      expect(getPiece(ledger, piece.id)!.status).toBe("accepted");
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });

  it("dropped in the owner's own terminal with Orchid stopped: the same, across restarts", async () => {
    const { repo, ids } = setUpRepo();
    await owner(repo, "question", "answer", String(ids.purpose), PURPOSE);
    const o = new Orchid(repo);
    let ledger = await o.start();
    try {
      o.minute();
      const goalQ = await goalAsked(o);
      await o.stop();
      await owner(repo, "question", "answer", String(goalQ), "Accept");
      ledger = await o.start();
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      await o.stop();
      expect((await owner(repo, "goal", "drop", "First release")).code).toBe(0);
      ledger = await o.start();
      expect((await agent(repo, "plan", "propose-goal", "First release", "--serves-purpose", "Ships the counter.")).code).toBe(0);
      o.minute();
      neverReverted(ledger);
      const piece = getPiece(ledger, goalPieceId("First release"))!;
      expect(piece.status).toBe("asked");

      await o.stop();
      await owner(repo, "question", "answer", String(piece.question!), "Accept");
      ledger = await o.start();
      o.minute();
      expect(getGoal(ledger, "First release")).toBeDefined();
      ledger = await o.restart();
      o.minute();
      expect(getPiece(ledger, piece.id)!.status).toBe("accepted");
      expect(getGoal(ledger, "First release")).toBeDefined();
      neverReverted(ledger);
    } finally {
      await o.stop();
    }
  });

  it("an accepted goal piece whose goal is still set, moved back to draft by a raw write, is still put back", async () => {
    const { repo, ids } = setUpRepo();
    const o = new Orchid(repo);
    const ledger = await o.start();
    try {
      await discord(repo, "question", "answer", String(ids.purpose), PURPOSE);
      o.minute();
      const goalQ = await goalAsked(o);
      await discord(repo, "question", "answer", String(goalQ), "Accept");
      o.minute();
      const piece = getPiece(ledger, goalPieceId("First release"))!;
      expect(piece.status).toBe("accepted");
      raw(repo, `piece:${piece.id}`, JSON.stringify({ ...piece, status: "draft", question: undefined }));
      o.daemon!.checkOwners();
      expect(JSON.stringify(ledger.listEvents({ kind: "authority.forgery_detected" })[0]!.payload)).toContain(`setting piece:${piece.id}`);
      expect(getPiece(ledger, piece.id)).toEqual(piece);
    } finally {
      await o.stop();
    }
  });
});

describe("an owner write rolled back leaves no note that would let a forged write through (review L1)", () => {
  it("an intent answer whose apply throws part-way: a forged purpose right after is put back", async () => {
    const { repo, ids } = setUpRepo();
    await owner(repo, "question", "answer", String(ids.purpose), PURPOSE);
    const o = new Orchid(repo);
    const ledger = await o.start();
    try {
      const real = ledger.setSetting.bind(ledger);
      const fail = vi.spyOn(ledger, "setSetting").mockImplementation((key, value) => {
        if (key === "intent:purpose") throw new Error("disk full");
        real(key, value);
      });
      expect(() => o.daemon!.approvals()).not.toThrow();
      fail.mockRestore();
      expect(getPurpose(ledger)).toBeUndefined();
      raw(repo, "purpose", JSON.stringify({ sentence: "Forged.", test: null, set_by: "approvals", set_at: "" }));
      o.daemon!.checkOwners();
      expect(JSON.stringify(ledger.listEvents({ kind: "authority.forgery_detected" }).map((e) => e.payload))).toContain("setting purpose");
      expect(getPurpose(ledger)).toBeUndefined();
    } finally {
      await o.stop();
    }
  });

  it("a goal Accept whose apply throws part-way: a forged goal right after is put back", async () => {
    const { repo, ids } = setUpRepo();
    const o = new Orchid(repo);
    const ledger = await o.start();
    try {
      await discord(repo, "question", "answer", String(ids.purpose), PURPOSE);
      o.minute();
      const goalQ = await goalAsked(o);
      await discord(repo, "question", "answer", String(goalQ), "Accept");
      const real = ledger.setSetting.bind(ledger);
      const fail = vi.spyOn(ledger, "setSetting").mockImplementation((key, value) => {
        if (key === `piece:${goalPieceId("First release")}` && String(value).includes('"accepted"')) throw new Error("disk full");
        real(key, value);
      });
      o.daemon!.approvals();
      fail.mockRestore();
      expect(getGoal(ledger, "First release")).toBeUndefined();
      raw(repo, "goal:first release", JSON.stringify({ name: "First release", text: "forged", serves_purpose: "x", set_by: "approvals", set_at: "" }));
      o.daemon!.checkOwners();
      expect(JSON.stringify(ledger.listEvents({ kind: "authority.forgery_detected" }).map((e) => e.payload))).toContain("setting goal:first release");
      expect(getGoal(ledger, "First release")).toBeUndefined();
    } finally {
      await o.stop();
    }
  });
});
