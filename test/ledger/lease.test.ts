import { spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { LEASE_WAIT, withLease } from "../../src/ledger/lease.js";
import { contend as contendLock } from "../db/contend.js";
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
   *
   * A child exits with a code that names why it stopped (#549): 2 the marker was there (EEXIST:
   * another holder was inside, the only code that means exclusion failed), 3 it waited out waitMs
   * (LEASE_WAIT), 4 the ledger stayed busy or locked, 5 another file error on the marker or counter
   * (EPERM, EBUSY ...: on Windows a scanner can hold a handle a moment), 1 anything else. It writes
   * the error's code and message to stderr. Removing the marker retries through such a hold, and
   * creating it retries through EPERM, EBUSY and EACCES, never through EEXIST.
   */
  async function contend(n: number, rounds: number): Promise<{ codes: number[]; report: string; count: number; files: string[]; row: string | undefined }> {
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
        `import { LEASE_WAIT, withLease } from ${JSON.stringify(LEASE_MODULE)};\n` +
        `const [dir, rounds, id] = process.argv.slice(2);\n` +
        `const inside = dir + "/inside", counter = dir + "/n";\n` +
        `const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);\n` +
        `const enter = () => {\n` +
        `  for (let tries = 0; ; tries++) {\n` +
        `    try { return closeSync(openSync(inside, "wx")); }\n` +
        `    catch (e) { if (tries >= 50 || !["EPERM", "EBUSY", "EACCES"].includes((e as { code?: string }).code ?? "")) throw e; pause(10); }\n` +
        `  }\n` +
        `};\n` +
        `const exitCode = (e: { code?: string; message?: string }) =>\n` +
        `  e.code === "EEXIST" ? 2 : e.code === LEASE_WAIT ? 3 : /database is (locked|busy)/i.test(e.message ?? "") ? 4 : /^E[A-Z]+$/.test(e.code ?? "") ? 5 : 1;\n` +
        `try {\n` +
        `  const ledger = new Ledger(dir + "/orchid.db");\n` +
        `  for (let i = 0; i < Number(rounds); i++) withLease(ledger, "backup", () => {\n` +
        `    enter();\n` +
        `    writeFileSync(counter, String(Number(readFileSync(counter, "utf8")) + 1));\n` +
        `    pause(1);\n` +
        `    rmSync(inside, { maxRetries: 10, retryDelay: 10 });\n` +
        `    if (i % 5 === 4) ledger.setSetting("${KEY}", JSON.stringify({ pid: ${NO_SUCH_PID}, host: os.hostname(), start: "", token: (Number(id) * 1000 + i).toString(16) }));\n` +
        `  }, { waitMs: 20_000 });\n` +
        `  ledger.close();\n` +
        `} catch (err) {\n` +
        `  const e = err as { code?: string; message?: string; stack?: string };\n` +
        `  process.stderr.write(\`code=\${e.code ?? "none"} \${e.stack ?? e.message ?? String(err)}\\n\`);\n` +
        `  process.exit(exitCode(e));\n` +
        `}\n`,
    );
    const run = (id: number) =>
      new Promise<{ id: number; code: number; ms: number; stderr: string }>((resolve) => {
        const t0 = performance.now();
        const child = spawn(process.execPath, [TSX, script, dir, String(rounds), String(id)], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
        child.on("close", (code) => resolve({ id, code: code ?? -1, ms: Math.round(performance.now() - t0), stderr: stderr.trim() }));
      });
    const children = await Promise.all(Array.from({ length: n }, (_, i) => run(i + 1)));
    const report = children.map((c) => `child ${c.id} of ${n}: exit ${c.code} after ${c.ms} ms${c.stderr ? `\n  ${c.stderr.replace(/\n/g, "\n  ")}` : ""}`).join("\n");
    const ledger = testLedger(file);
    return { codes: children.map((c) => c.code), report, count: Number(readFileSync(counter, "utf8")), files: readdirSync(dir).filter((f) => f !== "n" && !f.startsWith("orchid.db")), row: ledger.getSetting(KEY) };
  }

  it(
    "lets at most one of two, or of three, processes hold it at once, through crashed holders' takeovers",
    async () => {
      for (const n of [2, 3]) {
        const r = await contend(n, 25);
        // A child that found another inside fails its exclusive create and exits 2; the other codes
        // name a different failure (see contend). The report gives each child's code, stderr and time.
        expect(r.codes, r.report).toEqual(Array(n).fill(0));
        // No update lost.
        expect(r.count, r.report).toBe(n * 25);
        expect(r.files, r.report).toEqual([]);
        // The last round (i = 24) "died" holding it; any other leaves no row.
        expect(r.row === undefined || JSON.parse(r.row).pid === NO_SUCH_PID, r.report).toBe(true);
      }
    },
    budget(60_000, "five child processes start tsx and take the lease 25 times each, with takeovers"),
  );
  it("ends its wait at waitMs even while another writer keeps the ledger's write lock busy (#438)", () => {
    const file = path.join(tempDir(), "orchid.db");
    const ledger = testLedger(file);
    try {
      // Another writer keeps committing and never lets the lock go; each busy attempt takes 100 ms
      // on the clock contend drives. Without the lease's deadline, one try alone would wait
      // LOCK_WAIT_WINDOWS of them; with it, the third ends at the 300 ms deadline and the wait stops.
      const other = contendLock(file, {
        match: /^BEGIN IMMEDIATE$/,
        times: Number.POSITIVE_INFINITY,
        progress: true,
        advanceMs: 100,
        commit: "INSERT INTO events (ts, actor, kind, payload) VALUES ('', 'test', 'test', '{}')",
      });
      let err: (Error & { code?: string }) | undefined;
      try {
        withLease(ledger, "backup", () => undefined, { waitMs: 300 });
      } catch (e) {
        err = e as Error & { code?: string };
      }
      expect(err?.code).toBe(LEASE_WAIT);
      expect(other.busy).toBe(3);
    } finally {
      ledger.close();
    }
  });
});
