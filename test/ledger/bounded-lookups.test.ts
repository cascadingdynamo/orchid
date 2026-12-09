import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { Ledger } from "../../src/ledger/ledger.js";

/** The lookups that keep per-stream and per-call questions off full scans (#248). */
describe("bounded ledger lookups (#248)", () => {
  const fresh = () => new Ledger(":memory:");

  it("streamTasks and streamAgents return one stream's rows, oldest first", () => {
    const l = fresh();
    try {
      l.addStream({ id: "a", lane: "fix" });
      l.addStream({ id: "b", lane: "fix" });
      l.addTask({ id: "T1", title: "one", stream_id: "a" });
      l.addTask({ id: "T2", title: "two", stream_id: "b" });
      l.addTask({ id: "T3", title: "three", stream_id: "a", depends_on: ["T1"] });
      expect(l.streamTasks("a").map((t) => t.id)).toEqual(["T1", "T3"]);
      expect(l.streamTasks("a")[1]!.depends_on).toEqual(["T1"]);
      expect(l.streamTasks("none")).toEqual([]);
      l.registerAgent({ role: "worker", stream_id: "a", status: "running" });
      l.registerAgent({ role: "worker", stream_id: "b" });
      expect(l.streamAgents("a").map((x) => x.id)).toEqual(["worker-1"]);
    } finally {
      l.close();
    }
  });

  it("countTasksWithPrefix counts a case-sensitive id prefix, as startsWith did", () => {
    const l = fresh();
    try {
      for (const id of ["REV-s-1", "REV-s-2", "REV-s2-1", "rev-s-3", "REV-s-", "PRE-s-1"]) l.addTask({ id, title: id });
      expect(l.countTasksWithPrefix("REV-s-")).toBe(3);
      expect(l.countTasksWithPrefix("REV-s")).toBe(4);
      expect(l.countTasksWithPrefix("PRE-s-")).toBe(1);
      expect(l.countTasksWithPrefix("X")).toBe(0);
    } finally {
      l.close();
    }
  });

  it("runningEditor finds the stream's running implementer, skipping `except`, reviewers and others' agents", () => {
    const l = fresh();
    try {
      l.addStream({ id: "a", lane: "fix" });
      l.addStream({ id: "b", lane: "fix" });
      l.registerAgent({ role: "worker", id: "w-done", stream_id: "a", status: "done" });
      l.registerAgent({ role: "worker", id: "w-rev", stream_id: "a", status: "running", kind: "reviewer" });
      l.registerAgent({ role: "worker", id: "w-b", stream_id: "b", status: "running" });
      expect(l.runningEditor("a")).toBeUndefined();
      l.registerAgent({ role: "worker", id: "w-ed", stream_id: "a", status: "running" });
      expect(l.runningEditor("a")?.id).toBe("w-ed");
      expect(l.runningEditor("a", "w-ed")).toBeUndefined();
    } finally {
      l.close();
    }
  });

  it("a new agent's number follows the highest exact <role>-<n>, read in SQL", () => {
    const l = fresh();
    try {
      expect(l.registerAgent({ role: "worker" }).id).toBe("worker-1");
      l.registerAgent({ role: "worker", id: "worker-9" });
      l.registerAgent({ role: "worker", id: "worker-10x" });
      l.registerAgent({ role: "worker", id: "worker-h12" });
      expect(l.registerAgent({ role: "worker" }).id).toBe("worker-10");
      expect(l.registerAgent({ role: "worker" }).id).toBe("worker-11");
      expect(l.registerAgent({ role: "orchestrator" }).id).toBe("orch-1");
    } finally {
      l.close();
    }
  });

  it("ask reads only the open questions and the ones its text names", () => {
    const l = fresh();
    try {
      const old = l.askQuestion({ text: "Which module ships first?", kind: "text" });
      l.answerQuestion(old.id, "yes", OWNER);
      for (let i = 0; i < 5; i++) l.cancelQuestion(l.askQuestion({ text: `Old ${i}?`, subject: `s${i}`, kind: "text" }).id);
      const open = l.askQuestion({ text: "Which docs first?", subject: "docs", kind: "text" });
      // Same subject updates the open one; naming an answered one is refused, as before.
      expect(l.ask({ text: "Which docs come first?", subject: "docs", kind: "text" })).toMatchObject({ outcome: "updated", question: { id: open.id } });
      expect(() => l.ask({ text: `As in question #${old.id}, which module ships first?`, kind: "text" })).toThrow(/already answered/);
      // A restatement of an open question names it and updates it.
      expect(l.ask({ text: `#${open.id}: which docs go first?`, kind: "text" })).toMatchObject({ outcome: "updated", question: { id: open.id } });
    } finally {
      l.close();
    }
  });

  it("listEvents filters by task in SQL, newest last, and skips payloads that are not JSON", () => {
    const l = fresh();
    try {
      for (let i = 0; i < 6; i++) l.logEvent("task.reviewed", { task: i % 2 ? "T1" : "T2", n: i });
      l.db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-01-01', 'x', 'task.reviewed', 'not json')").run();
      expect(l.listEvents({ kind: "task.reviewed", task: "T1", limit: 2 }).map((e) => e.payload.n)).toEqual([3, 5]);
      expect(l.listEvents({ task: "T2", limit: 10 }).map((e) => e.payload.n)).toEqual([0, 2, 4]);
    } finally {
      l.close();
    }
  });
});
