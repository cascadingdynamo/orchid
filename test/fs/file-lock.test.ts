import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withFileLock } from "../../src/fs/file-lock.js";
import { tempDir } from "../helpers.js";

const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const LOCK_MODULE = path.resolve("src/fs/file-lock.ts");

/** A process id that is not running: a child that has exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid!;
}

describe("a lock between Orchid's processes on one file's read-modify-write (#324)", () => {
  it("runs the work, gives back its answer and removes the lock", () => {
    const lock = path.join(tempDir(), "x.lock");
    expect(withFileLock(lock, () => (existsSync(lock) ? "held" : "not held"))).toBe("held");
    expect(existsSync(lock)).toBe(false);
    expect(() => withFileLock(lock, () => { throw new Error("boom"); })).toThrow("boom");
    expect(existsSync(lock)).toBe(false);
  });

  it("waits for a live holder, and gives up after waitMs", () => {
    const lock = path.join(tempDir(), "x.lock");
    // This process holds it under another token: alive, so not left behind.
    writeFileSync(lock, `${process.pid} ${hostname()} someoneelse`);
    const started = Date.now();
    expect(() => withFileLock(lock, () => 1, { waitMs: 150 })).toThrow(/waited .* another Orchid process holds/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    // Not its lock: left as it was.
    expect(readFileSync(lock, "utf8")).toContain("someoneelse");
  });

  it("takes over a lock left by a process that is gone, or one older than staleMs", () => {
    const lock = path.join(tempDir(), "x.lock");
    writeFileSync(lock, `${deadPid()} ${hostname()} gone`);
    expect(withFileLock(lock, () => 2, { waitMs: 100 })).toBe(2);
    writeFileSync(lock, `${process.pid} another-host old`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(withFileLock(lock, () => 3, { waitMs: 100, staleMs: 30_000 })).toBe(3);
    expect(existsSync(lock)).toBe(false);
  });

  it("loses no update when two processes read, add one and write the same file", async () => {
    const dir = tempDir();
    const counter = path.join(dir, "n");
    writeFileSync(counter, "0");
    const script = path.join(dir, "bump.ts");
    writeFileSync(
      script,
      `import { readFileSync, writeFileSync } from "node:fs";\n` +
        `import { withFileLock } from ${JSON.stringify(LOCK_MODULE)};\n` +
        `const [counter, lock] = process.argv.slice(2);\n` +
        `for (let i = 0; i < 40; i++) withFileLock(lock!, () => { const n = Number(readFileSync(counter!, "utf8")); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); writeFileSync(counter!, String(n + 1)); });\n`,
    );
    const run = () =>
      new Promise<number>((resolve) => {
        const child = spawn(process.execPath, [TSX, script, counter, path.join(dir, "n.lock")], { stdio: "ignore" });
        child.on("exit", (code) => resolve(code ?? -1));
      });
    expect(await Promise.all([run(), run()])).toEqual([0, 0]);
    expect(readFileSync(counter, "utf8")).toBe("80");
  }, 30_000);
});
