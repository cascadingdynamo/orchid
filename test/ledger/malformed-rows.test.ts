import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { contextTasks } from "../../src/ledger/context.js";
import { Ledger, UNREADABLE_DEPENDENCY } from "../../src/ledger/ledger.js";
import { tempDir, tempRepo } from "../helpers.js";

/** A hand-written bad row must not take down every view that lists tasks (#299). */
describe("malformed JSON lists in a row (#299)", () => {
  it("a task whose depends_on is not JSON waits on an unreadable dependency, and one event names it", () => {
    const l = new Ledger(":memory:");
    try {
      l.addTask({ id: "T1", title: "fine" });
      l.addTask({ id: "T2", title: "bad deps", depends_on: ["T1"] });
      l.db.prepare("UPDATE tasks SET depends_on = ? WHERE id = ?").run("[T1", "T2");
      // Not "no dependencies": that would open the deps gate for a row nobody can read.
      expect(l.getTask("T2")!.depends_on).toEqual([UNREADABLE_DEPENDENCY]);
      expect(l.listTasks().find((t) => t.id === "T2")!.depends_on).toEqual([UNREADABLE_DEPENDENCY]);
      expect(contextTasks(l).tasks.map((t) => t.id)).toContain("T2");
      // Reads write nothing; a flush logs once, naming the task and what was there.
      expect(l.listEvents({ kind: "task.malformed" })).toHaveLength(0);
      l.getTask("T2");
      l.listTasks();
      l.flushMalformed();
      l.flushMalformed();
      const events = l.listEvents({ kind: "task.malformed" });
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toMatchObject({ task: "T2", field: "depends_on", value: "[T1" });
    } finally {
      l.close();
    }
  });

  it("valid JSON that is not a list of strings counts as malformed too", () => {
    const l = new Ledger(":memory:");
    try {
      l.addTask({ id: "T1", title: "x" });
      for (const value of ['{"a":1}', "[1, 2]", "null"]) {
        l.db.prepare("UPDATE tasks SET depends_on = ? WHERE id = ?").run(value, "T1");
        expect(l.getTask("T1")!.depends_on, value).toEqual([UNREADABLE_DEPENDENCY]);
      }
    } finally {
      l.close();
    }
  });

  it("a stream's owned_paths and depends_on are read the same careful way", () => {
    const l = new Ledger(":memory:");
    try {
      l.addStream({ id: "s1", lane: "fix", owned_paths: ["src/a"] });
      l.db.prepare("UPDATE streams SET owned_paths = 'src/a', depends_on = '[' WHERE id = 's1'").run();
      expect(l.getStream("s1")).toMatchObject({ owned_paths: [], depends_on: [UNREADABLE_DEPENDENCY] });
      expect(l.listStreams().map((s) => s.id)).toEqual(["s1"]);
      l.flushMalformed();
      expect(l.listEvents({ kind: "stream.malformed" }).map((e) => e.payload.field).sort()).toEqual(["depends_on", "owned_paths"]);
    } finally {
      l.close();
    }
  });

  it("a read inside a transaction that rolls back is not marked seen: the next flush still logs it", () => {
    const l = new Ledger(":memory:");
    try {
      l.addTask({ id: "T1", title: "x" });
      l.db.prepare("UPDATE tasks SET depends_on = '[' WHERE id = 'T1'").run();
      expect(() =>
        l.transaction(() => {
          l.getTask("T1");
          l.flushMalformed(); // inside a transaction: skipped, not marked
          throw new Error("rolled back");
        }),
      ).toThrow("rolled back");
      expect(l.listEvents({ kind: "task.malformed" })).toHaveLength(0);
      l.getTask("T1");
      l.flushMalformed();
      expect(l.listEvents({ kind: "task.malformed" })).toHaveLength(1);
    } finally {
      l.close();
    }
  });

  it("a stream's unreadable depends_on note names the commands that work", () => {
    const l = new Ledger(":memory:");
    try {
      l.addStream({ id: "s1", lane: "fix" });
      l.db.prepare("UPDATE streams SET depends_on = '[' WHERE id = 's1'").run();
      l.getStream("s1");
      const [note] = l.takeMalformedNotes();
      expect(note).toContain("orchid stream update s1 --depends <streams>");
      expect(note).toContain("orchid stream update s1 --status open");
    } finally {
      l.close();
    }
  });

  it("the deps gate fires for a task whose depends_on is unreadable, naming the row", async () => {
    const repo = tempRepo();
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T1", title: "done dep", status: "done" });
    l.addTask({ id: "T2", title: "bad deps", status: "ready", depends_on: ["T1"] });
    l.db.prepare("UPDATE tasks SET depends_on = '{bad' WHERE id = 'T2'").run();
    l.close();
    const err: string[] = [];
    const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
    await runCli(["task", "update", "T2", "--status", "running"], { cwd: repo, env: { PATH: process.env.PATH }, out: () => {}, err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
    jobs.close();
    // The deps gate fires as for any unfinished dependency (its mode decides warn or refuse), naming the row.
    expect(err.join("\n")).toMatch(/\[deps\] T2's depends_on in the ledger can't be read/);
    expect(err.join("\n")).toMatch(/orchid task update T2 --depends/);
    expect(err.join("\n")).not.toMatch(/finish the tasks it depends on first/);
    expect(err.join("\n")).toMatch(/set depends_on again/);
  });

  it("orchid status tells the owner about each unreadable row once", async () => {
    const repo = tempRepo();
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    l.addTask({ id: "T2", title: "bad deps" });
    l.addStream({ id: "lexer", lane: "fix" });
    l.db.prepare("UPDATE tasks SET depends_on = '{bad' WHERE id = 'T2'").run();
    l.db.prepare("UPDATE streams SET owned_paths = '[1,2]' WHERE id = 'lexer'").run();
    l.close();
    const status = async (env: NodeJS.ProcessEnv = {}) => {
      const out: string[] = [];
      const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
      await runCli(["status"], { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => out.push(t), jobs, jobPollMs: 10, echoRuns: false });
      jobs.close();
      return out.join("\n");
    };
    // An agent's status leaves the notice for the owner.
    expect(await status({ ORCHID_ROLE: "orchestrator" })).not.toMatch(/can't be read/);
    const first = await status();
    expect(first).toMatch(/Task T2: its depends_on in the ledger can't be read \("\{bad"\)/);
    expect(first).toMatch(/Stream lexer: its owned_paths in the ledger can't be read \("\[1,2\]"\)/);
    expect(await status()).not.toMatch(/can't be read/);
  });
});
