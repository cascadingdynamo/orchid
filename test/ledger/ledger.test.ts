import path from "node:path";
import { OWNER } from "../../src/authority/index.js";
import Database from "../../src/db/sqlite.js";
import { describe, expect, it } from "vitest";
import { branchKey, Ledger } from "../../src/ledger/ledger.js";
import { afterMerged } from "../../src/streams/merge.js";
import { migrate, SCHEMA_VERSION } from "../../src/ledger/schema.js";
import { tempDir, testLedger } from "../helpers.js";

function clock(start = "2026-12-04T10:00:00.000Z") {
  let t = new Date(start).getTime();
  return () => new Date((t += 1000));
}

const memory = () => new Ledger(":memory:", { now: clock() });

describe("Ledger schema", () => {
  it("creates all tables and records the schema version", () => {
    const ledger = memory();
    const tables = (ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
      .map((r) => r.name)
      .filter((n) => !n.startsWith("sqlite_"));
    expect(tables.sort()).toEqual(["agents", "bug_hits", "bugs", "checkpoints", "events", "kv", "questions", "runs", "sessions", "streams", "tasks"]);
    expect(ledger.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  });

  it("upgrades a version 2 ledger: todo tasks become ready and keep their order", () => {
    const file = path.join(tempDir(), "old.db");
    const old = new Database(file, { busyTimeoutMs: 5000 });
    migrate(old, 2);
    const ins = old.prepare("INSERT INTO tasks (id, title, status, created_at, updated_at) VALUES (?, ?, ?, 't', 't')");
    ins.run("T1", "first", "todo");
    ins.run("T2", "second", "done");
    old.close();
    const ledger = testLedger(file);
    expect(ledger.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    const rows = ledger.db.prepare("SELECT id, status, lane, severity, seq FROM tasks ORDER BY seq").all();
    expect(rows).toEqual([
      { id: "T1", status: "ready", lane: "feature", severity: "normal", seq: 1 },
      { id: "T2", status: "done", lane: "feature", severity: "normal", seq: 2 },
    ]);
    ledger.close();
  });

  it("reopens an existing file without re-running migrations", () => {
    const file = path.join(tempDir(), ".orchid", "orchid.db");
    const a = testLedger(file);
    a.registerAgent({ role: "worker" });
    a.close();
    const b = testLedger(file);
    expect(b.listAgents()).toHaveLength(1);
    b.close();
  });

  it("refuses a ledger written by a newer Orchid", () => {
    const file = path.join(tempDir(), "orchid.db");
    const raw = new Database(file, { busyTimeoutMs: 5000 });
    raw.pragma("user_version = 999");
    raw.close();
    expect(() => testLedger(file)).toThrow(/newer/);
  });
});

describe("agents", () => {
  it("takes only names as ids: an id becomes a folder and a socket name (#106)", () => {
    const ledger = memory();
    for (const id of ["worker-1", "w.1_x", "A9", "x".repeat(64)]) expect(ledger.registerAgent({ role: "worker", id }).id).toBe(id);
    for (const id of ["../../..", "..", "a/b", "a\\b", ".hidden", "-x", "a..b", "", "x".repeat(65), "w 1", "w\n1"]) {
      expect(() => ledger.registerAgent({ role: "worker", id })).toThrow(/is not a name/);
    }
  });

  it("registers with generated ids per role", () => {
    const ledger = memory();
    expect(ledger.registerAgent({ role: "orchestrator" }).id).toBe("orch-1");
    expect(ledger.registerAgent({ role: "worker" }).id).toBe("worker-1");
    expect(ledger.registerAgent({ role: "worker" }).id).toBe("worker-2");
    ledger.registerAgent({ role: "worker", id: "worker-10" });
    expect(ledger.registerAgent({ role: "worker" }).id).toBe("worker-11");
  });

  it("rejects duplicate ids, bad roles, and bad statuses", () => {
    const ledger = memory();
    ledger.registerAgent({ role: "worker", id: "w" });
    expect(() => ledger.registerAgent({ role: "worker", id: "w" })).toThrow(/exists/);
    expect(() => ledger.registerAgent({ role: "boss" as never })).toThrow(/role/);
    expect(() => ledger.updateAgent("w", { status: "sleeping" as never })).toThrow(/status/);
    expect(() => ledger.updateAgent("nope", { status: "done" })).toThrow(/No agent/);
  });

  it("updates only changed fields and logs each change as an event", () => {
    const ledger = memory();
    const a = ledger.registerAgent({ role: "worker", task_id: "T1" });
    const b = ledger.updateAgent(a.id, { status: "running", task_id: "T1", last_summary: "started" });
    expect(b.status).toBe("running");
    expect(b.updated_at > a.updated_at).toBe(true);

    const same = ledger.updateAgent(a.id, { status: "running" });
    expect(same.updated_at).toBe(b.updated_at);

    const events = ledger.listEvents();
    expect(events.map((e) => e.kind)).toEqual(["agent.registered", "agent.updated"]);
    expect(events[1]!.payload).toEqual({
      id: a.id,
      from: { status: "queued", last_summary: null },
      to: { status: "running", last_summary: "started" },
    });
  });
});

describe("tasks and questions", () => {
  it("stores depends_on as a list and round-trips it", () => {
    const ledger = memory();
    ledger.addTask({ id: "T1", title: "Ledger" });
    ledger.addTask({ id: "T2", title: "CLI", depends_on: ["T1"], roadmap_ref: "Phase 2" });
    expect(ledger.getTask("T2")!.depends_on).toEqual(["T1"]);
    ledger.updateTask("T2", { status: "running", depends_on: ["T1", "T0"] });
    expect(ledger.getTask("T2")).toMatchObject({ status: "running", depends_on: ["T1", "T0"] });
  });

  it("answers an open question once", () => {
    const ledger = memory();
    const q = ledger.askQuestion({ text: "Merge?", options: ["yes", "no"], agent_id: "orch-1", recommend: "yes", why: "Test reason." });
    expect(ledger.listQuestions("open")).toHaveLength(1);
    ledger.answerQuestion(q.id, "yes", OWNER);
    expect(ledger.listQuestions("open")).toHaveLength(0);
    expect(ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: "yes", options: ["yes", "no"] });
    expect(() => ledger.answerQuestion(q.id, "no", OWNER)).toThrow(/already/);
  });
});

describe("transactions", () => {
  it("rolls back the row and its event together when a write fails", () => {
    const ledger = memory();
    expect(() =>
      ledger.transaction(() => {
        ledger.registerAgent({ role: "worker", id: "w1" });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(ledger.listAgents()).toHaveLength(0);
    expect(ledger.listEvents()).toHaveLength(0);
  });
});

describe("streams", () => {
  it("gives one branch to one live stream; a merged or dropped stream's branch is free again (#317)", () => {
    const ledger = memory();
    ledger.addStream({ id: "s1", branch: "orchid/s1" });
    expect(() => ledger.addStream({ id: "s1b", branch: "orchid/s1" })).toThrow("Branch orchid/s1 is stream s1's; one branch belongs to one stream.");
    expect(ledger.getStream("s1b")).toBeUndefined();
    // Moving a stream onto another's branch is refused the same way; streams without a branch never clash.
    ledger.addStream({ id: "s2", branch: "orchid/s2" });
    expect(() => ledger.updateStream("s2", { branch: "orchid/s1" })).toThrow("is stream s1's");
    ledger.addStream({ id: "n1" });
    ledger.addStream({ id: "n2" });
    // Once s1 is merged, its branch name may be used again, but s1 cannot come back to life on it.
    ledger.updateStream("s1", { status: "merged" });
    ledger.addStream({ id: "s3", branch: "orchid/s1" });
    expect(() => ledger.updateStream("s1", { status: "open" })).toThrow("Branch orchid/s1 is stream s3's");
    expect(ledger.getStream("s1")!.status).toBe("merged");
  });

  it("compares branches without refs/heads/ and case-insensitively (#317)", () => {
    const ledger = memory();
    ledger.addStream({ id: "s1", branch: "orchid/s1" });
    expect(() => ledger.addStream({ id: "s2", branch: "refs/heads/orchid/s1" })).toThrow("is stream s1's");
    expect(() => ledger.addStream({ id: "s3", branch: "Orchid/S1" })).toThrow("is stream s1's");
    expect(ledger.branchHolder("s4", "REFS/HEADS/orchid/s1")).toBe("s1");
    expect(ledger.branchHolder("s1", "orchid/s1")).toBeUndefined();
    expect(branchKey("refs/heads/Feat/X")).toBe("feat/x");
    for (const alias of ["orchid//s1", "./orchid/s1", "orchid/s1/", "/refs/heads//orchid/s1"]) expect(ledger.branchHolder("s5", alias), alias).toBe("s1");
  });

  it("a live stream changing state keeps its branch, even on a ledger where streams already share one (#317)", () => {
    const ledger = memory();
    ledger.addStream({ id: "s0" });
    ledger.addStream({ id: "a", branch: "orchid/x" });
    ledger.addStream({ id: "b", branch: "orchid/y", status: "waiting", depends_on: ["s0"] });
    // From before #317: b shares a's branch.
    ledger.db.prepare("UPDATE streams SET branch = 'Orchid/X' WHERE id = 'b'").run();
    expect(ledger.sharedBranches()).toEqual([{ branch: "orchid/x", streams: ["a", "b"] }]);
    ledger.updateStream("s0", { status: "merged" });
    expect(() => afterMerged(ledger, "s0")).not.toThrow();
    expect(ledger.getStream("b")!.status).toBe("open");
    // Coming back from dropped is a new claim, and is refused.
    ledger.updateStream("b", { status: "dropped" });
    expect(ledger.sharedBranches()).toEqual([]);
    expect(() => ledger.updateStream("b", { status: "open" })).toThrow("is stream a's");
  });

  it("looks up runs on a commit through an index, not a scan of every run (#317)", () => {
    const ledger = memory();
    const plan = ledger.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM runs WHERE commit_sha = ? ORDER BY id").all("a".repeat(40)) as { detail: string }[];
    expect(plan.map((r) => r.detail).join(" ")).toMatch(/USING INDEX runs_commit/);
  });
});

describe("listEvents filters", () => {
  it("an empty kind means no filter, as before #248", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    ledger.logEvent("note.a", { task: "T1" });
    ledger.logEvent("note.b", { task: "T2" });
    expect(ledger.listEvents({ kind: "" }).map((e) => e.kind)).toEqual(["note.a", "note.b"]);
    expect(ledger.listEvents({ kind: "note.b" }).map((e) => e.kind)).toEqual(["note.b"]);
    expect(ledger.listEvents({ kind: "", task: "T1" }).map((e) => e.kind)).toEqual(["note.a"]);
  });
});
