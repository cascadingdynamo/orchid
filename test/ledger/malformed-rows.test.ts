import { describe, expect, it } from "vitest";
import { contextTasks } from "../../src/ledger/context.js";
import { Ledger } from "../../src/ledger/ledger.js";

/** A hand-written bad row must not take down every view that lists tasks (#299). */
describe("malformed JSON lists in a row (#299)", () => {
  it("a task whose depends_on is not JSON reads as no dependencies, and one event names it", () => {
    const l = new Ledger(":memory:");
    try {
      l.addTask({ id: "T1", title: "fine" });
      l.addTask({ id: "T2", title: "bad deps", depends_on: ["T1"] });
      l.db.prepare("UPDATE tasks SET depends_on = ? WHERE id = ?").run("[T1", "T2");
      expect(l.getTask("T2")!.depends_on).toEqual([]);
      expect(l.listTasks().find((t) => t.id === "T2")!.depends_on).toEqual([]);
      expect(contextTasks(l).tasks.map((t) => t.id)).toContain("T2");
      // Read many times, logged once, naming the task and what was there.
      l.getTask("T2");
      l.listTasks();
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
        expect(l.getTask("T1")!.depends_on, value).toEqual([]);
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
      expect(l.getStream("s1")).toMatchObject({ owned_paths: [], depends_on: [] });
      expect(l.listStreams().map((s) => s.id)).toEqual(["s1"]);
      expect(l.listEvents({ kind: "stream.malformed" }).map((e) => e.payload.field).sort()).toEqual(["depends_on", "owned_paths"]);
    } finally {
      l.close();
    }
  });
});
