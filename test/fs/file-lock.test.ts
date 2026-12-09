import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { holderGone, processStart, withFileLock } from "../../src/fs/file-lock.js";
import { NO_SUCH_PID, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";

const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const LOCK_MODULE = path.resolve("src/fs/file-lock.ts");

const boot = () => Math.round(Date.now() - os.uptime() * 1000);
/** A lock file's text for a holder. */
const holder = (pid: number, extra: Partial<{ host: string; boot: number; start: string; token: string }> = {}) =>
  JSON.stringify({ pid, host: os.hostname(), boot: boot(), start: processStart(pid) ?? "", token: "ab12", ...extra });

describe("a lock between Orchid's processes on one file's read-modify-write (#324)", () => {
  it("runs the work, gives back its answer and removes the lock and every file it made", () => {
    const dir = tempDir();
    const lock = path.join(dir, "x.lock");
    expect(withFileLock(lock, () => (existsSync(lock) ? "held" : "not held"))).toBe("held");
    expect(() =>
      withFileLock(lock, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never takes a live holder's lock, however old, and gives up after waitMs", () => {
    const lock = path.join(tempDir(), "x.lock");
    // This process holds it under another token: alive, the same start.
    const held = holder(process.pid);
    writeFileSync(lock, held);
    const old = new Date(Date.now() - 24 * 3_600_000);
    utimesSync(lock, old, old);
    const started = Date.now();
    expect(() => withFileLock(lock, () => 1, { waitMs: 150 })).toThrow(/waited .* another Orchid process holds/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(readFileSync(lock, "utf8")).toBe(held);
    // Another host's lock, or one that does not say who holds it: never taken either.
    writeFileSync(lock, holder(NO_SUCH_PID, { host: "another-host" }));
    expect(() => withFileLock(lock, () => 1, { waitMs: 50 })).toThrow(/waited/);
    writeFileSync(lock, "");
    expect(() => withFileLock(lock, () => 1, { waitMs: 50 })).toThrow(/waited/);
  });

  it("takes over a lock whose holder is gone: not running, from an earlier boot, or its pid reused", () => {
    const lock = path.join(tempDir(), "x.lock");
    writeFileSync(lock, holder(NO_SUCH_PID));
    expect(withFileLock(lock, () => 2, { waitMs: 100 })).toBe(2);
    // This process's pid, recorded in an earlier boot.
    writeFileSync(lock, holder(process.pid, { boot: boot() - 3_600_000 }));
    expect(withFileLock(lock, () => 3, { waitMs: 100 })).toBe(3);
    expect(existsSync(lock)).toBe(false);
  });

  it.runIf(process.platform === "linux")("knows a reused pid by its start (Linux: boot id and start ticks)", () => {
    const start = processStart(process.pid)!;
    expect(start).toMatch(/^linux:[0-9a-f-]+:\d+$/);
    expect(holderGone(JSON.parse(holder(process.pid)))).toBe(false);
    expect(holderGone(JSON.parse(holder(process.pid, { start: start.replace(/\d+$/, "1") })))).toBe(true);
  });

  /**
   * `n` processes each take the lock `rounds` times. Inside it, each makes a marker with an
   * exclusive create (failing if another holder is inside at once), adds one to a counter, and
   * removes the marker. One round in five it "dies" holding the lock: it leaves the lock naming a
   * process that is gone, so the others race to take it over.
   */
  async function contend(n: number, rounds: number): Promise<{ codes: number[]; count: number; files: string[] }> {
    const dir = tempDir();
    const counter = path.join(dir, "n");
    writeFileSync(counter, "0");
    const script = path.join(tempDir(), "contend.ts");
    writeFileSync(
      script,
      `import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";\n` +
        `import os from "node:os";\n` +
        `import { withFileLock } from ${JSON.stringify(LOCK_MODULE)};\n` +
        `const [dir, rounds, id] = process.argv.slice(2);\n` +
        `const lock = dir + "/n.lock", inside = dir + "/inside", counter = dir + "/n";\n` +
        `for (let i = 0; i < Number(rounds); i++) withFileLock(lock, () => {\n` +
        `  closeSync(openSync(inside, "wx"));\n` +
        `  writeFileSync(counter, String(Number(readFileSync(counter, "utf8")) + 1));\n` +
        `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);\n` +
        `  rmSync(inside);\n` +
        `  if (i % 5 === 4) writeFileSync(lock, JSON.stringify({ pid: ${NO_SUCH_PID}, host: os.hostname(), boot: 0, start: "", token: (Number(id) * 1000 + i).toString(16) }));\n` +
        `}, { waitMs: 20_000 });\n`,
    );
    const run = (id: number) =>
      new Promise<number>((resolve) => {
        const child = spawn(process.execPath, [TSX, script, dir, String(rounds), String(id)], { stdio: "ignore" });
        child.on("exit", (code) => resolve(code ?? -1));
      });
    const codes = await Promise.all(Array.from({ length: n }, (_, i) => run(i + 1)));
    return { codes, count: Number(readFileSync(counter, "utf8")), files: readdirSync(dir).filter((f) => f !== "n" && f !== "n.lock") };
  }

  it(
    "lets at most one of two, or of three, processes hold it at once, through gone holders' takeovers",
    async () => {
      for (const n of [2, 3]) {
        const r = await contend(n, 25);
        // A child that found another inside fails its exclusive create and exits non-zero.
        expect(r.codes).toEqual(Array(n).fill(0));
        expect(r.count).toBe(n * 25);
        // No takeover marker or temporary file is left behind.
        expect(r.files).toEqual([]);
      }
    },
    budget(60_000, "five child processes start tsx and take the lock 25 times each, with takeovers"),
  );
});
