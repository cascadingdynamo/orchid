import { spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { LEASE_WAIT, withLease } from "../../src/ledger/lease.js";
import { NO_SUCH_PID, tempDir, testLedger } from "../helpers.js";
import { budget } from "../time-budget.js";

const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const LEDGER_MODULE = path.resolve("src/ledger/ledger.ts");
const LEASE_MODULE = path.resolve("src/ledger/lease.ts");
const KEY = "lease:backup";

const row = (pid: number, extra: Partial<{ host: string; start: string; token: string }> = {}) => JSON.stringify({ pid, host: os.hostname(), start: "", token: "ab12", ...extra });
const fresh = () => testLedger(path.join(tempDir(), "orchid.db"));

/** A child that takes `name` on the ledger at `file` and holds it for `ms`; resolves once it holds it, with its exit. */
function holdInChild(file: string, ms: number): Promise<{ exited: Promise<number> }> {
  const script = path.join(tempDir(), "hold.ts");
  writeFileSync(
    script,
    `import { Ledger } from ${JSON.stringify(LEDGER_MODULE)};\nimport { withLease } from ${JSON.stringify(LEASE_MODULE)};\n` +
      `const ledger = new Ledger(process.argv[2]!);\nwithLease(ledger, "backup", () => { console.log("held"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3])); });\nledger.close();\n`,
  );
  const child = spawn(process.execPath, [TSX, script, file, String(ms)], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));
  return new Promise((resolve) => child.stdout!.on("data", () => resolve({ exited })));
}

describe("a lease in the project's ledger between Orchid's processes (#324, #369)", () => {
  it("runs the work, gives back its answer and leaves no row", () => {
    const ledger = fresh();
    expect(withLease(ledger, "backup", () => ledger.getSetting(KEY))).toMatch(/"pid":/);
    expect(ledger.getSetting(KEY)).toBeUndefined();
    expect(() => withLease(ledger, "backup", () => {
      throw new Error("the work failed");
    })).toThrow("the work failed");
    expect(ledger.getSetting(KEY)).toBeUndefined();
  });

  it("never takes a live holder's lease, however old, nor another host's; gives up after waitMs", () => {
    const ledger = fresh();
    // A live holder with no start recorded (Windows): judged by its pid alone.
    for (const text of [row(process.ppid), row(NO_SUCH_PID, { host: "elsewhere" })]) {
      ledger.setSetting(KEY, text);
      let ran = false;
      expect(() => withLease(ledger, "backup", () => (ran = true), { waitMs: 150, startOf: () => undefined })).toThrow(/waited 150 ms for the backup lease/);
      expect(ran).toBe(false);
      expect(ledger.getSetting(KEY)).toBe(text);
    }
  });

  it("takes over a crashed holder's lease (its process is gone, or its pid now another process)", () => {
    const ledger = fresh();
    ledger.setSetting(KEY, row(NO_SUCH_PID));
    expect(withLease(ledger, "backup", () => 2, { waitMs: 150 })).toBe(2);
    ledger.setSetting(KEY, row(process.pid, { start: "linux:other:1" }));
    expect(withLease(ledger, "backup", () => 3, { waitMs: 150, startOf: () => "linux:this:2" })).toBe(3);
    // A row that names no holder (only a damaged ledger holds one) is taken too.
    ledger.setSetting(KEY, "other");
    expect(withLease(ledger, "backup", () => 4, { waitMs: 150 })).toBe(4);
    expect(ledger.getSetting(KEY)).toBeUndefined();
  });

  it("treats a ledger reset like a holder that crashed: the next claim takes the lease", () => {
    const dir = tempDir();
    const file = path.join(dir, "orchid.db");
    const first = new Ledger(file);
    first.setSetting(KEY, row(process.ppid));
    first.close();
    for (const f of readdirSync(dir)) rmSync(path.join(dir, f));
    const ledger = testLedger(file);
    expect(withLease(ledger, "backup", () => 5, { waitMs: 150 })).toBe(5);
  });

  it("fails closed with the reason when the ledger cannot be used", () => {
    const ledger = new Ledger(path.join(tempDir(), "orchid.db"));
    ledger.close();
    let ran = false;
    expect(() => withLease(ledger, "backup", () => (ran = true), { waitMs: 150 })).toThrow(/could not use the ledger for the backup lease \(.*not open.*\); the work it guards did not run/);
    expect(ran).toBe(false);
  });

  it("refuses to be claimed inside a ledger write transaction: the work under it runs git", () => {
    const ledger = fresh();
    let ran = false;
    expect(() => ledger.transaction(() => withLease(ledger, "backup", () => (ran = true)))).toThrow(/inside a ledger write transaction/);
    expect(ran).toBe(false);
    expect(ledger.getSetting(KEY)).toBeUndefined();
  });

  it("releases only its own row, and says so when it cannot release", () => {
    const ledger = fresh();
    // Another claim replaced the row meanwhile (a reset, then another process): left alone.
    withLease(ledger, "backup", () => ledger.setSetting(KEY, row(process.ppid, { token: "cd34" })));
    expect(ledger.getSetting(KEY)).toBe(row(process.ppid, { token: "cd34" }));
    ledger.setSetting(KEY, undefined);
    const spy = vi.spyOn(ledger.db, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("DELETE FROM kv WHERE key = ? AND value = ?")) throw new Error("disk I/O error");
      return Object.getPrototypeOf(ledger.db).prepare.call(ledger.db, sql);
    });
    try {
      expect(() => withLease(ledger, "backup", () => 1)).toThrow(/could not release the backup lease \(disk I\/O error\)/);
    } finally {
      spy.mockRestore();
    }
    // The row it could not delete still names this live process. This process holds nothing now, so
    // it is not shut out by it: its next claim takes it at once (and releases it), with no wait.
    const left = ledger.getSetting(KEY)!;
    expect(JSON.parse(left).pid).toBe(process.pid);
    const t0 = performance.now();
    expect(withLease(ledger, "backup", () => ledger.getSetting(KEY), { waitMs: 5_000 })).not.toBe(left);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(ledger.getSetting(KEY)).toBeUndefined();
  });

  it("refuses at once a claim of a lease this process already holds (it would wait on itself)", () => {
    const ledger = fresh();
    const t0 = performance.now();
    expect(() => withLease(ledger, "backup", () => withLease(ledger, "backup", () => 1, { waitMs: 5_000 }))).toThrow(/already holds the backup lease in this process/);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(ledger.getSetting(KEY)).toBeUndefined();
    // Another lease is its own.
    expect(withLease(ledger, "backup", () => withLease(ledger, "other", () => 6))).toBe(6);
  });

  it("times its wait on the monotonic clock: a wall-clock step during the wait neither ends it early nor makes it endless", () => {
    const ledger = fresh();
    // A live holder that keeps the lease for the whole wait.
    ledger.setSetting(KEY, row(process.ppid));
    for (const step of [3_600_000, -3_600_000]) {
      const real = Date.now.bind(Date);
      let calls = 0;
      // The wall clock is right for the first reads, then jumps an hour, mid-wait.
      const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + (++calls > 2 ? step : 0));
      const t0 = performance.now();
      let err: unknown;
      try {
        withLease(ledger, "backup", () => 1, { waitMs: 400, startOf: () => undefined });
      } catch (e) {
        err = e;
      } finally {
        spy.mockRestore();
      }
      const took = performance.now() - t0;
      expect((err as { code?: string }).code).toBe(LEASE_WAIT);
      expect((err as Error).message).toMatch(/waited 400 ms for the backup lease/);
      expect(took).toBeGreaterThanOrEqual(390);
      expect(took).toBeLessThan(3_000);
    }
  });

  it(
    "keeps a live holder's lease through a wall-clock step of an hour either way",
    async () => {
      for (const step of [3_600_000, -3_600_000]) {
        const file = path.join(tempDir(), "orchid.db");
        testLedger(file).close();
        const { exited } = await holdInChild(file, 1500);
        const real = Date.now.bind(Date);
        vi.spyOn(Date, "now").mockImplementation(() => real() + step);
        const ledger = testLedger(file);
        expect(() => withLease(ledger, "backup", () => 1, { waitMs: 200 })).toThrow(/waited/);
        vi.restoreAllMocks();
        expect(await exited).toBe(0);
      }
    },
    budget(20_000, "two child processes start tsx and hold the lease a moment each"),
  );

  /**
   * `n` processes each take the lease `rounds` times. Inside it, each makes a marker with an
   * exclusive create (failing if another holder is inside at once), adds one to a counter, and
   * removes the marker. One round in five it "dies" holding the lease: it leaves the row naming a
   * process that is gone, so the others race to take it over.
   */
  async function contend(n: number, rounds: number): Promise<{ codes: number[]; count: number; files: string[]; row: string | undefined }> {
    const dir = tempDir();
    const file = path.join(dir, "orchid.db");
    testLedger(file).close();
    const counter = path.join(dir, "n");
    writeFileSync(counter, "0");
    const script = path.join(tempDir(), "contend.ts");
    writeFileSync(
      script,
      `import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";\n` +
        `import os from "node:os";\n` +
        `import { Ledger } from ${JSON.stringify(LEDGER_MODULE)};\n` +
        `import { withLease } from ${JSON.stringify(LEASE_MODULE)};\n` +
        `const [dir, rounds, id] = process.argv.slice(2);\n` +
        `const ledger = new Ledger(dir + "/orchid.db");\n` +
        `const inside = dir + "/inside", counter = dir + "/n";\n` +
        `for (let i = 0; i < Number(rounds); i++) withLease(ledger, "backup", () => {\n` +
        `  closeSync(openSync(inside, "wx"));\n` +
        `  writeFileSync(counter, String(Number(readFileSync(counter, "utf8")) + 1));\n` +
        `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);\n` +
        `  rmSync(inside);\n` +
        `  if (i % 5 === 4) ledger.setSetting("${KEY}", JSON.stringify({ pid: ${NO_SUCH_PID}, host: os.hostname(), start: "", token: (Number(id) * 1000 + i).toString(16) }));\n` +
        `}, { waitMs: 20_000 });\n` +
        `ledger.close();\n`,
    );
    const run = (id: number) =>
      new Promise<number>((resolve) => {
        const child = spawn(process.execPath, [TSX, script, dir, String(rounds), String(id)], { stdio: "ignore" });
        child.on("exit", (code) => resolve(code ?? -1));
      });
    const codes = await Promise.all(Array.from({ length: n }, (_, i) => run(i + 1)));
    const ledger = testLedger(file);
    return { codes, count: Number(readFileSync(counter, "utf8")), files: readdirSync(dir).filter((f) => f !== "n" && !f.startsWith("orchid.db")), row: ledger.getSetting(KEY) };
  }

  it(
    "lets at most one of two, or of three, processes hold it at once, through crashed holders' takeovers",
    async () => {
      for (const n of [2, 3]) {
        const r = await contend(n, 25);
        // A child that found another inside fails its exclusive create and exits non-zero.
        expect(r.codes).toEqual(Array(n).fill(0));
        // No update lost.
        expect(r.count).toBe(n * 25);
        expect(r.files).toEqual([]);
        // The last round (i = 24) "died" holding it; any other leaves no row.
        expect(r.row === undefined || JSON.parse(r.row).pid === NO_SUCH_PID).toBe(true);
      }
    },
    budget(60_000, "five child processes start tsx and take the lease 25 times each, with takeovers"),
  );
  it(
    "ends its wait at waitMs even while another process keeps the ledger's write lock busy (#438)",
    async () => {
      const file = path.join(tempDir(), "orchid.db");
      const ledger = testLedger(file);
      // Another process commits an event every 20 ms and takes the lock again at once, for longer
      // than the lease wait and the ledger's own lock wait (LOCK_WAIT_WINDOWS busy timeouts) together.
      const script = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
const sleep = (n) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);
db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
process.stdout.write("holding\\n");
for (;;) {
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES ('', 'test', 'test', '{}')").run();
  sleep(20);
  db.exec("COMMIT; BEGIN IMMEDIATE");
}
`;
      const child = spawn(process.execPath, ["-e", script, file], { stdio: ["ignore", "pipe", "ignore"] });
      const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
      try {
        await new Promise<void>((resolve) => child.stdout!.on("data", (d) => String(d).includes("holding") && resolve()));
        // A try that lands in the instant between the other's COMMIT and BEGIN rightly takes the
        // lease: then try again.
        let err: (Error & { code?: string }) | undefined;
        for (let i = 0; i < 3 && !err; i++) {
          const start = performance.now();
          try {
            withLease(ledger, "backup", () => undefined, { waitMs: 300 });
          } catch (e) {
            err = e as Error & { code?: string };
            // Past waitMs by at most about one of the ledger's 5 s busy timeouts, not ten of them.
            expect(performance.now() - start).toBeLessThan(12_000);
          }
        }
        expect(err?.code).toBe(LEASE_WAIT);
      } finally {
        child.kill();
        await exited;
        ledger.close();
      }
    },
    budget(60_000, "a child process keeps the ledger's write lock busy past one 5 s busy timeout"),
  );
});
