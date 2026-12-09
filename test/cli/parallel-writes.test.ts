import { spawn } from "node:child_process";
import { budget } from "../time-budget.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { tempDir } from "../helpers.js";

/**
 * A writer in its own process, as each orchid command is: it opens the ledger, says it is ready,
 * waits for the start file so every writer starts at once, then adds `count` tasks (addTask reads
 * whether the task exists, then writes). It prints each error it meets.
 */
const WRITER = `
import { existsSync } from "node:fs";
import { Ledger } from ${JSON.stringify(path.resolve("src/ledger/ledger.ts"))};
const [db, go, prefix, count] = process.argv.slice(2);
const l = new Ledger(db);
process.stdout.write("ready\\n");
while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
for (let i = 0; i < Number(count); i++) {
  try {
    l.addTask({ id: prefix + i, title: "task " + prefix + i });
  } catch (err) {
    process.stderr.write(String(err.message) + "\\n");
  }
}
l.close();
`;

function writer(script: string, db: string, go: string, prefix: string, count: number) {
  const p = spawn(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), script, db, go, prefix, String(count)]);
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const ready = new Promise<void>((resolve) => p.stdout.on("data", (d) => String(d).includes("ready") && resolve()));
  const done = new Promise<{ code: number | null; err: string }>((resolve) => p.on("close", (code) => resolve({ code, err })));
  return { ready, done };
}

describe("several processes writing one ledger at once (#317)", () => {
  it("never fails a read-then-write with 'database is locked': each write transaction takes the lock as it begins", async () => {
    const dir = tempDir();
    const db = path.join(dir, "orchid.db");
    const go = path.join(dir, "go");
    const script = path.join(dir, "writer.ts");
    writeFileSync(script, WRITER);
    new Ledger(db).close();
    const writers = ["a", "b", "c", "d"].map((prefix) => writer(script, db, go, prefix, 25));
    await Promise.all(writers.map((w) => w.ready));
    writeFileSync(go, "");
    const results = await Promise.all(writers.map((w) => w.done));
    for (const r of results) {
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
    }
    const l = new Ledger(db);
    expect(l.listTasks()).toHaveLength(100);
    l.close();
  }, budget(120_000, "starts many orchid processes writing one ledger at once"));
});
