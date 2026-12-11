import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { servesOf } from "../../src/direction/record.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { startDaemon, type Daemon } from "../../src/daemon.js";
import Database from "../../src/db/sqlite.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import type { QuestionInput } from "../../src/ledger/questions.js";
import { FakeSessionRunner, type FakeScript } from "../../src/supervisor/fake.js";
import { OWNER_DECISION_EVENTS } from "../../src/supervisor/owner-decisions.js";
import { onCleanup, tempRepo, testEnv, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * Every owner decision reaches the orchestrator exactly once, in seconds, from any interface
 * (#594, #595, #540). Each test ends at what the orchestrator received. These run the real daemon,
 * Discord bot and CLI; only Discord and Claude are fakes. The supervisor's own timer stays at its
 * real minute, so what arrives here arrived through the daemon's quick pass or a start.
 */

const ME = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "200", alerts: "c-alerts", activity: "c-act" };
const WHY = { why: "Test reason." };

async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

class Orchid {
  daemon?: Daemon;
  client = new FakeChatClient(CHANNELS, ["tasks"]);
  readonly runner: FakeSessionRunner;
  constructor(readonly repo = tempRepo(), script: FakeScript = () => {}) {
    this.runner = new FakeSessionRunner(script);
    onCleanup(() => this.stop());
  }
  async start(): Promise<Ledger> {
    this.client = new FakeChatClient(CHANNELS, ["tasks"]);
    this.daemon = await startDaemon({ projects: [{ name: "app", root: this.repo }], runner: this.runner, chat: { client: this.client, ownerId: ME }, pollMs: 0, watchMs: 20, log: () => {} });
    return this.ledger;
  }
  get ledger(): Ledger {
    return this.daemon!.projects[0]!.project.ledger;
  }
  async stop(): Promise<void> {
    await this.daemon?.stop();
    this.daemon = undefined;
  }
  sync = () => this.daemon!.projects[0]!.bot!.sync();
  /** Times the orchestrator was told something with `words`, over every session it had. */
  heard(words: string): number {
    return this.runner.sessions.flatMap((s) => s.received).reduce((n, m) => n + m.split(words).length - 1, 0);
  }
  /** Each told once: it arrives, and nothing repeats it on the next passes or after a restart. */
  async heardOnce(...words: string[]): Promise<void> {
    await waitFor(() => words.every((w) => this.heard(w) > 0), `the orchestrator to hear ${words.join(" / ")}`).catch(() => {});
    const each = () => words.map((w) => [w, this.heard(w)]);
    const once = words.map((w) => [w, 1]);
    await new Promise((r) => setTimeout(r, 120));
    expect(each()).toEqual(once);
    await this.stop();
    await this.start();
    await new Promise((r) => setTimeout(r, 120));
    expect(each(), "after a restart").toEqual(once);
  }
}

/** The owner in their own terminal, with Orchid stopped. */
async function terminal(repo: string, ...argv: string[]) {
  const out: string[] = [];
  const code = await runCli(argv, { cwd: repo, env: testEnv(), out: (t) => out.push(t), err: (t) => out.push(t), supervision: () => ({ running: false }) });
  expect(code, out.join("\n")).toBe(0);
}

type Asked = { id: number; card: string };
interface Case {
  ask: QuestionInput;
  /** The owner's way with this kind's own control. */
  card: (c: FakeChatClient, q: Asked) => Promise<unknown>;
  /** What they would type instead. */
  typed: string;
  says: string;
}
const CASES: Record<string, Case> = {
  confirm: { ask: { text: "Ship it?", recommend: "approve", ...WHY }, card: (c, q) => c.press(q.card, `q:${q.id}:approve`, ME), typed: "Approved", says: "Approved" },
  "confirm, no": { ask: { text: "Delete the demo?", recommend: "approve", ...WHY }, card: (c, q) => c.press(q.card, `q:${q.id}:reject`, ME), typed: "Rejected", says: "Rejected" },
  choose: { ask: { text: "Which DB?", options: ["sqlite", "postgres"], recommend: "sqlite", ...WHY }, card: (c, q) => c.press(q.card, `q:${q.id}:o1`, ME), typed: "postgres", says: "postgres" },
  "choose, from a list": { ask: { text: "Which one?", options: ["a", "b", "c", "d", "e", "f", "g"], recommend: "a", ...WHY }, card: (c, q) => c.choose(q.card, ["f"], ME), typed: "f", says: "f" },
  text: { ask: { text: "Which name?", kind: "text" }, card: async (c, q) => (await c.press(q.card, `q:${q.id}:form`, ME), c.submitForm(`q:${q.id}:form`, "Linky", ME)), typed: "Linky", says: "Linky" },
  poll: { ask: { text: "Which colour?", kind: "poll", options: ["red", "blue"], recommend: "red", ...WHY }, card: (c) => c.vote(c.sent.find((m) => m.poll)!.id, 1, ME), typed: "blue", says: "blue" },
  "action, run": { ask: { text: "Start the checker?", kind: "action", run: "task promote T1", recommend: "run", ...WHY }, card: (c, q) => c.press(q.card, `q:${q.id}:run`, ME), typed: "Declined", says: "Done" },
  "action, declined": { ask: { text: "Start the parser?", kind: "action", run: "task promote T2", recommend: "run", ...WHY }, card: (c, q) => c.press(q.card, `q:${q.id}:decline`, ME), typed: "Declined", says: "Declined" },
};
const INTERFACES = ["card", "/answer", "reply", "terminal"] as const;

describe("every question kind, answered from every interface, reaches the orchestrator exactly once", () => {
  for (const how of INTERFACES) {
    it(how, async () => {
      const o = new Orchid();
      const ledger = await o.start();
      for (const id of ["T1", "T2"]) ledger.addTask({ id, title: `Build ${id}`, status: "inbox" });
      // Run is a button only, and a typed reply to a command's card is refused with what to press.
      const cases = Object.entries(CASES).filter(([kind]) => !(kind === "action, run" && how !== "card") && !(kind === "action, declined" && how === "reply"));
      const asked = cases.map(([kind, c]) => ({ kind, c, q: ledger.askQuestion({ agent_id: "orchestrator", ...c.ask }) }));
      await o.sync();
      if (how === "terminal") {
        await o.stop();
        for (const { c, q } of asked) await terminal(o.repo, "question", "answer", String(q.id), c.typed);
        await o.start();
      } else {
        for (const { kind, c, q } of asked) {
          const card = ledger.getQuestion(q.id)!.discord_message_id!;
          if (how === "card") await c.card(o.client, { id: q.id, card });
          else if (how === "/answer") await o.client.command("answer", ME, { id: q.id, text: c.typed });
          else await o.client.deliver({ authorId: ME, channelId: "c-inbox", replyToId: card, content: kind === "confirm" ? "yes" : kind === "confirm, no" ? "no" : c.typed });
        }
      }
      await o.heardOnce(...asked.map(({ c, q }) => `answered question #${q.id} ("${c.ask.text as string}"): ${how === "card" ? c.says : c.typed}`));
      // A command run from its card is told once, as its result.
      expect(o.heard("promoted task")).toBe(0);
    });
  }

  it("a Run that failed is told too, with why, and the question stays open", async () => {
    const o = new Orchid();
    const ledger = await o.start();
    const q = ledger.askQuestion({ agent_id: "orchestrator", text: "Over the cap: open it?", kind: "action", run: "stream merge nowhere", recommend: "run", ...WHY });
    await o.sync();
    await o.client.press(ledger.getQuestion(q.id)!.discord_message_id!, `q:${q.id}:run`, ME);
    expect(ledger.getQuestion(q.id)!.status).toBe("open");
    await o.heardOnce(`ran question #${q.id}'s command (orchid stream merge nowhere), and it failed`);
  });
});

describe("every inbox decision reaches the orchestrator exactly once", () => {
  const says = (verb: string, id: string) => `The owner ${{ promote: "promoted", drop: "dropped", merge: "merged" }[verb]} task ${id}`;
  for (const how of ["the inbox card", "the terminal, Orchid stopped"] as const) {
    it(how, async () => {
      const o = new Orchid();
      const ledger = await o.start();
      ledger.addTask({ id: "T1", title: "Handle empty files" });
      const verbs = ["promote", "drop", "merge"] as const;
      const id = (v: string) => `X-${v}`;
      for (const [i, v] of verbs.entries()) {
        ledger.addTask({ id: id(v), title: `Finding ${i}`, status: "inbox" });
        ledger.logEvent("inbox.duplicate", { task: id(v), like: "T1" });
      }
      if (how === "the inbox card") {
        await o.sync();
        for (const v of verbs) await o.client.press(o.client.inChannel("inbox").find((m) => m.content.includes(id(v)))!.id, `t:${id(v)}:${v}`, ME);
      } else {
        await o.stop();
        for (const v of verbs) await terminal(o.repo, "task", v, id(v), ...(v === "merge" ? ["--into", "T1"] : []));
        await o.start();
      }
      await o.heardOnce(...verbs.map((v) => says(v, id(v))));
    });
  }

  it("an agent's own drop is not told back to it as the owner's", async () => {
    const o = new Orchid();
    const ledger = await o.start();
    ledger.addTask({ id: "T2", title: "Empty files crash", status: "inbox" });
    await runCli(["task", "drop", "T2"], { cwd: o.repo, env: testEnv(), bound: { role: "orchestrator", session: "s" }, out: () => {}, err: () => {} });
    expect(ledger.getTask("T2")!.status).toBe("dropped");
    await new Promise((r) => setTimeout(r, 120));
    expect(o.heard("dropped task T2")).toBe(0);
  });

  it("one approval is enough: Promote between filing a task and asking refuses the ask, and closes one already open (#595)", async () => {
    const o = new Orchid();
    const ledger = await o.start();
    const ask: QuestionInput = { agent_id: "orchestrator", text: "Start building the link checker?", kind: "action", run: "task promote T2", recommend: "run", ...WHY };
    ledger.addTask({ id: "T2", title: "Link checker", status: "inbox" });
    const early = ledger.askQuestion(ask);
    await o.sync();
    const card = o.client.inChannel("inbox").find((m) => m.content.startsWith("**Inbox"))!;
    await o.client.press(card.id, "t:T2:promote", ME);
    expect(ledger.getQuestion(early.id)!.status).toBe("cancelled");
    expect(() => ledger.askQuestion(ask)).toThrow(/T2 is already planned, so there is nothing to promote/);
    expect(ledger.listQuestions("open")).toEqual([]);
    await o.heardOnce("The owner promoted task T2");
  });

  it("the orchestrator gets the link of a message the owner typed, and a task filed with it is their request, with no warning (#595)", async () => {
    const o = new Orchid();
    const ledger = await o.start();
    await o.client.deliver({ id: "300", authorId: ME, channelId: "200", content: "Build a link checker" });
    await waitFor(() => o.heard("Build a link checker") === 1, "the message");
    const told = o.runner.sessions.flatMap((s) => s.received).find((m) => m.includes("Build a link checker"))!;
    const serves = /--serves "(request:[^"]+)"/.exec(told)![1]!;
    const warned: string[] = [];
    await runCli(["task", "add", "T3", "Link checker", "--serves", serves], { cwd: o.repo, env: testEnv(), bound: { role: "orchestrator", session: "s" }, out: () => {}, err: (l) => warned.push(l) });
    expect(servesOf(ledger, "T3"), warned.join("\n")).toMatchObject({ kind: "request", ref: serves.slice("request:".length) });
    expect(warned.join("\n")).not.toMatch(/owner request links/);
  });
});

describe("nothing is lost, and nothing forged is passed on", () => {
  /** A supervisor alone, its pass called by hand. */
  function alone(script: FakeScript = () => {}) {
    const project = testProject(tempRepo());
    const runner = new FakeSessionRunner(script);
    const make = () => testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 60_000, restartDelayMs: 1 });
    const ask = () => project.ledger.askQuestion({ agent_id: "orchestrator", text: "Ship it?", recommend: "approve", ...WHY });
    const heard = () => runner.sessions.map((s) => s.received.filter((m) => m.includes("answered question")).length);
    return { project, ledger: project.ledger, runner, make, ask, heard };
  }
  const idle = (s: { status(): { turnActive: boolean; state: string } }) => waitFor(() => !s.status().turnActive && s.status().state === "running", "idle");

  it("an answer given mid-turn is delivered at the turn's end", async () => {
    let end!: () => void;
    const t = alone(async (m) => {
      if (m.includes("Orchid started you")) await new Promise<void>((r) => (end = r));
    });
    const s = t.make();
    await s.start();
    await waitFor(() => !!end, "first turn");
    t.ledger.answerQuestion(t.ask().id, "Approved", OWNER);
    s.relayDecisions();
    expect(t.heard()).toEqual([0]);
    end();
    await waitFor(() => t.heard()[0] === 1, "delivery");
  });

  it("a crash before the turn that read it ended delivers it again, to the next session", async () => {
    const t = alone((m, session) => {
      if (m.includes("answered question") && t.runner.sessions.length === 1) session.crash();
    });
    const s = t.make();
    await s.start();
    await idle(s);
    t.ledger.answerQuestion(t.ask().id, "Approved", OWNER);
    s.relayDecisions();
    await waitFor(() => t.heard().join() === "1,1", "both sessions");
    await idle(s);
    s.relayDecisions();
    expect(t.heard()).toEqual([1, 1]);
  });

  it("a turn that failed is not retried in a loop, and the owner's next decision brings the first one with it", async () => {
    let fail = true;
    const t = alone((m, session) => {
      if (fail && m.includes("answered question")) session.endTurn(false, "API error");
    });
    const s = t.make();
    await s.start();
    await idle(s);
    t.ledger.answerQuestion(t.ask().id, "Approved", OWNER);
    s.relayDecisions();
    await idle(s);
    expect(s.relayDecisions()).toBe(false);
    fail = false;
    t.ledger.logEvent("task.retry_requested", { task: "T5" }, "owner");
    s.relayDecisions();
    await idle(s);
    expect(t.runner.current!.received.at(-1)).toMatch(/answered question[\s\S]*retry T5/);
    expect(s.relayDecisions()).toBe(false);
  });

  it("an answer given while there is no session waits for the next one, and a clear does not repeat it", async () => {
    const t = alone();
    const s = t.make();
    await s.start();
    await idle(s);
    await s.stop();
    t.ledger.answerQuestion(t.ask().id, "Approved", OWNER);
    expect(s.relayDecisions()).toBe(false);
    await s.start();
    await idle(s);
    await s.clear("manual");
    await idle(s);
    s.relayDecisions();
    expect(t.heard()).toEqual([0, 1, 0]);
  });

  it("an answer Orchid itself already acted on is still told, and an approval stays unused for the command that waits on it", async () => {
    const t = alone();
    const s = t.make();
    await s.start();
    await idle(s);
    const q = t.ask();
    t.ledger.answerQuestion(q.id, "Approved", OWNER);
    t.ledger.markActed(q.id);
    const a = t.ledger.askQuestion({ agent_id: "approval:0123", text: "Run it?", options: ["Allow", "Deny"], recommend: "Deny", ...WHY });
    t.ledger.answerQuestion(a.id, "Allow", OWNER);
    s.relayDecisions();
    await waitFor(() => t.heard()[0] === 1, "delivery");
    const told = t.runner.current!.received.at(-1)!;
    expect(told).toContain(`#${q.id} `);
    expect(told).toContain(`#${a.id} `);
    expect(t.ledger.getQuestion(a.id)!.acted_at).toBeNull();
  });

  it("an answer written straight into the ledger by a program is put back, never delivered", async () => {
    const o = new Orchid();
    const ledger = await o.start();
    const q = ledger.askQuestion({ agent_id: "orchestrator", text: "Ship it?", recommend: "approve", ...WHY });
    const db = new Database(path.join(o.repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
    db.transaction(() => {
      db.prepare("UPDATE questions SET status = 'answered', answer = 'Approved', answered_by = 'owner', answered_at = ? WHERE id = ?").run(new Date().toISOString(), q.id);
      db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'owner', 'question.answered', ?)").run(new Date().toISOString(), JSON.stringify({ id: q.id }));
    })();
    db.close();
    // The pass that would relay it looks first, whichever runs first.
    o.daemon!.projects[0]!.supervisor!.relayDecisions();
    await new Promise((r) => setTimeout(r, 120));
    expect(ledger.getQuestion(q.id)!.status).toBe("open");
    expect(o.heard("answered question")).toBe(0);
  });

  it("every event the owner causes in Discord is one the relay tells (a new one fails here until it is)", () => {
    const dir = path.resolve("src/discord");
    const kinds = readdirSync(dir).flatMap((f) => [...readFileSync(path.join(dir, f), "utf8").matchAll(/logEvent\("([a-z_.]+)",.*(?:"owner"|DISCORD_OWNER_LABEL)\)/g)].map((m) => m[1]!));
    expect(new Set(kinds)).toEqual(new Set(["owner.action", "task.promoted", "task.merged", "task.dropped", "task.retry_requested", "stream.merge_approved"]));
    for (const k of kinds) expect(OWNER_DECISION_EVENTS).toContain(k);
  });

  it("each of the owner's other events wakes it with what to do", async () => {
    const t = alone();
    const s = t.make();
    await s.start();
    await idle(s);
    t.ledger.logEvent("stream.merge_approved", { stream: "web" }, "owner");
    t.ledger.logEvent("stream.not_now", { stream: "api", moved: ["T4"], branch: "api" }, "owner");
    t.ledger.logEvent("task.retry_requested", { task: "T5" }, "owner");
    t.ledger.addTask({ id: "T6", title: "From GitHub" });
    t.ledger.logEvent("task.promoted", { task: "T6", via: "github label" }, "github");
    s.relayDecisions();
    await idle(s);
    const told = t.runner.current!.received.at(-1)!;
    for (const w of ["approved merging stream web", "Not now on stream api", "retry T5", "promoted task T6"]) expect(told).toContain(w);
  });
});
