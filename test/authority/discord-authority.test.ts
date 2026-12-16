import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER, supervision, writeSupervisorLock, type Supervision } from "../../src/authority/index.js";
import { withOwnerInteraction } from "../../src/authority/applied.js";
import { OwnerWatch } from "../../src/authority/watch.js";
import { runCli } from "../../src/cli/app.js";
import { runAsOwner, startDaemon } from "../../src/daemon.js";
import Database from "../../src/db/sqlite.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { NO_SUCH_PID, tempDir, tempRepo, testEnv } from "../helpers.js";

const RUNNING: Supervision = { running: true, pid: 1, token: null, discord: true, at: "" };
const NO_DISCORD: Supervision = { ...RUNNING, discord: false };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, sup?: Supervision) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), supervision: sup ? () => sup : () => ({ running: false }) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));
/** A write straight to the database file, as a program an agent runs could make. */
function rawWrite(repo: string, sql: string, ...args: (string | number | null)[]) {
  const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.prepare(sql).run(...args);
  db.close();
}

describe("A: owner authority comes from Discord while a supervisor runs", () => {
  it("reads the daemon's lock: this process is alive, a dead pid is not", () => {
    const dir = tempDir();
    expect(supervision(dir).running).toBe(false);
    writeSupervisorLock(dir, { discord: true });
    expect(supervision(dir)).toMatchObject({ running: true, pid: process.pid, discord: true });
    writeFileSync(path.join(dir, "supervisor.json"), JSON.stringify({ pid: NO_SUCH_PID, token: null, discord: true, at: "" }));
    expect(supervision(dir).running).toBe(false);
  });

  it("the review's repro: a shell that dropped the agent's variables asks in Discord instead of answering", async () => {
    const repo = tempRepo();
    const asked = await orchid(repo, ["question", "ask", "Ship it?", "--recommend", "approve", "--why", "green"], { ORCHID_ROLE: "worker" });
    const forged = await orchid(repo, ["question", "answer", asked.out, "approve"], {}, RUNNING);
    expect(forged.code).toBe(0);
    expect(forged.out).toMatch(/^Confirm in Discord: question #\d+ in #inbox/);
    const l = ledgerOf(repo);
    expect(l.getQuestion(Number(asked.out))).toMatchObject({ status: "open", answered_by: null });
    const confirm = l.listQuestions().find((q) => q.agent_id === "terminal:confirm")!;
    expect(confirm).toMatchObject({ kind: "action", action: ["question", "answer", asked.out, "approve"], recommended: "Declined" });
    expect(confirm.text).toBe(`You ran \`orchid question answer ${asked.out} approve\` in a terminal. Apply it?`);
    l.close();
    // Every owner-only command takes the same path.
    for (const argv of [["idle"], ["task", "promote", "T1"], ["release"]]) {
      expect((await orchid(repo, argv, {}, RUNNING)).out, argv.join(" ")).toMatch(/Confirm in Discord/);
    }
  });

  it("recommends Run only when the OS places the shell outside Orchid's agents", async () => {
    const repo = tempRepo();
    const out: string[] = [];
    await runCli(["idle"], { cwd: repo, env: {}, out: (t) => out.push(t), err: () => {}, supervision: () => RUNNING, processCheck: () => "outside" });
    const l = ledgerOf(repo);
    expect(l.listQuestions().find((q) => q.agent_id === "terminal:confirm")).toMatchObject({ recommended: "Run" });
    l.close();
  });

  it("refuses and says how to go on when the supervisor has no Discord", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["idle"], {}, NO_DISCORD);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Stop Orchid \(Ctrl-C in its window; its agents stop with it\), run `orchid idle` again, then start it again: orchid supervise --no-discord/);
    // The owner runs without Discord: the way on names only what works in the terminal (#495).
    expect(r.err).not.toContain("Discord");
    const l = ledgerOf(repo);
    expect(l.getSetting("idle")).toBeUndefined();
    l.close();
  });

  it("acts directly with no supervisor (no agents exist), and through the daemon's grant", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, ["idle"])).out).toMatch(/^Idle:/);
    expect((await orchid(repo, ["idle", "off"])).out).toMatch(/Idle is off/);
    // The daemon runs the confirmed command in its own process; the grant is no environment variable.
    writeSupervisorLock(path.join(repo, ".orchid"), { discord: true });
    expect((await runCli(["idle"], { cwd: repo, env: { ORCHID_UNCONFIRMED: "1" }, out: () => {}, err: () => {}, ownerGrant: { interaction: "i-1" } }))).toBe(0);
    // A shell cannot claim it: with the daemon's lock live, the same command only asks.
    const out: string[] = [];
    await runCli(["idle", "off"], { cwd: repo, env: { ORCHID_GRANT: "i-1", ORCHID_ACTOR: "owner (Discord)" }, out: (t) => out.push(t), err: () => {} });
    expect(out.join("\n")).toMatch(/Confirm in Discord/);
    const l = ledgerOf(repo);
    expect(l.getSetting("idle")).toBeDefined();
    l.close();
  });

  it("pressing Run in Discord applies the terminal command as the owner", async () => {
    const repo = tempRepo();
    const asked = await orchid(repo, ["question", "ask", "Ship it?", "--recommend", "approve", "--why", "green"], { ORCHID_ROLE: "worker" });
    writeSupervisorLock(path.join(repo, ".orchid"), { discord: true });
    const r = await withOwnerInteraction({ id: "i-9", via: "button" }, () => runAsOwner(repo, ["question", "answer", asked.out, "approve"]));
    expect(r.code).toBe(0);
    const l = ledgerOf(repo);
    expect(l.getQuestion(Number(asked.out))).toMatchObject({ status: "answered", answered_by: "owner" });
    l.close();
  });
});

describe("B: forged owner writes are detected, put back and reported", () => {
  it("puts back a direct ledger write of an owner answer, and lets the daemon's own through", () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    const q1 = l.askQuestion({ text: "Ship it?", recommend: "approve", why: "green" });
    const q2 = l.askQuestion({ text: "Merge it?", recommend: "approve", why: "green" });
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      rawWrite(repo, "UPDATE questions SET status = 'answered', answer = 'Approved', answered_by = 'owner', answered_at = '2026-12-05T01:00:00.000Z' WHERE id = ?", q1.id);
      withOwnerInteraction({ id: "i-1", via: "button" }, () => l.answerQuestion(q2.id, "Approved", OWNER));
      const found = watch.check();
      expect(found).toEqual([{ what: `question #${q1.id} answered "Approved" as the owner`, plain: `your answer to question #${q1.id}`, at: "2026-12-05T01:00:00.000Z" }]);
      expect(l.getQuestion(q1.id)).toMatchObject({ status: "open", answer: null, answered_by: null });
      expect(l.getQuestion(q2.id)).toMatchObject({ status: "answered", answered_by: "owner" });
      // The daemon's decision is recorded with the Discord interaction that made it.
      expect(l.listEvents({ kind: "authority.owner_applied" }).map((e) => e.payload)).toContainEqual({ what: `question:${q2.id}`, interaction: "i-1", via: "button" });
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  it("puts back owner settings, owner-labelled events and the config's owner keys", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ gates: { selfcheck: "block" }, stallMinutes: 20 }));
    const l = ledgerOf(repo);
    l.setSetting("purpose", '{"sentence":"A"}');
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      rawWrite(repo, "INSERT INTO kv (key, value) VALUES ('idle', '{}')");
      rawWrite(repo, "UPDATE kv SET value = '{\"sentence\":\"B\"}' WHERE key = 'purpose'");
      rawWrite(repo, "INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-12-05T01:00:00.000Z', 'owner (Discord)', 'owner.action', '{}')");
      writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ gates: { selfcheck: "off" }, stallMinutes: 30 }));
      const found = watch.check();
      expect(found.map((f) => f.what).sort()).toEqual(['event owner.action by "owner (Discord)"', "orchid.config.json gates", "setting idle", "setting purpose"]);
      expect(l.getSetting("idle")).toBeUndefined();
      expect(l.getSetting("purpose")).toBe('{"sentence":"A"}');
      expect(l.listEvents({ kind: "owner.action" })).toEqual([]);
      // Only the owner's keys go back; the rest of the edit stays.
      expect(JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8"))).toEqual({ gates: { selfcheck: "block" }, stallMinutes: 30 });
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  it.each([true, false])("one notice names every restored owner key and the actual editing route (Discord %s, #563)", async (discord) => {
    const repo = tempRepo();
    const file = path.join(repo, "orchid.config.json");
    const save = (data: object) => writeFileSync(file, JSON.stringify(data));
    save({ stallMinutes: 20 });
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const lines: string[] = [];
    const daemon = await startDaemon({
      projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(),
      chat: discord ? { client, ownerId: "owner-1" } : undefined, pollMs: 0, watchMs: 0, log: (line) => lines.push(line),
    });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      const notices = () => (discord ? client.inChannel("alerts").map((m) => m.content) : lines).filter((line) => line.includes("orchid.config.json"));
      save({ stallMinutes: 30 });
      daemon.checkOwners();
      expect(notices()).toEqual([]);
      expect(ledger.getSetting("idle")).toBeUndefined();

      save({ stallMinutes: 40, idle: { after: "v2.0.0" }, merge: { base: "other" }, roadmap: "other.md" });
      daemon.checkOwners();
      daemon.checkOwners();
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ stallMinutes: 40, merge: {} });
      expect(ledger.getSetting("idle")).toBeDefined();
      expect(notices()).toHaveLength(1);
      const notice = notices()[0]!;
      for (const key of ["idle", "merge.base", "roadmap"]) expect(notice).toContain(key);
      expect(notice).toMatch(/stop Orchid before editing .?orchid.config.json/i);
      expect(notice).toContain(discord ? "/orchid resume" : "orchid idle off");
      expect(notice).not.toContain("do it again from Discord");
      expect(notice).not.toContain("other.md");
    } finally {
      await daemon.stop();
    }
  });

  it("the daemon alerts once in #alerts, logs authority.forgery_detected and turns Idle on", async () => {
    const repo = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner-1" }, pollMs: 0, watchMs: 0, log: () => {} });
    try {
      const r = daemon.projects[0]!;
      expect(supervision(r.project.paths.dir)).toMatchObject({ running: true, discord: true });
      const q = r.project.ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "green" });
      rawWrite(repo, "UPDATE questions SET status = 'answered', answer = 'Approved', answered_by = 'owner' WHERE id = ?", q.id);
      // The daemon's own timer path, run once by hand.
      daemon.checkOwners();
      await new Promise((res) => setTimeout(res, 10));
      const alerts = client.inChannel("alerts").filter((m) => m.content.includes("outside Orchid's own process"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.content).toContain(`question #${q.id} answered "Approved" as the owner`);
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
      expect(r.project.ledger.getSetting("idle")).toBeDefined();
      expect(r.project.ledger.getQuestion(q.id)).toMatchObject({ status: "open" });
      // Idle, turned on by the daemon itself, is not taken for forged.
      expect(r.watch!.check()).toEqual([]);
    } finally {
      await daemon.stop();
    }
    expect(supervision(path.join(repo, ".orchid")).running).toBe(false);
  });
});
