import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holderGone, processStart, withFileLock } from "../../src/fs/file-lock.js";
import { NO_SUCH_PID, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";

const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const LOCK_MODULE = path.resolve("src/fs/file-lock.ts");

/** A holder record, as withFileLock writes one. */
const holder = (pid: number, extra: Partial<{ host: string; start: string; token: string }> = {}) => JSON.stringify({ pid, host: os.hostname(), start: processStart(pid) ?? "", token: "ab12", ...extra });

/** Put a lock folder in place holding `text`, as another process would have. */
function plant(lock: string, text: string): void {
  mkdirSync(lock, { recursive: true });
  writeFileSync(path.join(lock, "holder"), text);
}

/**
 * Step the wall clock by `ms`, as a time sync or a VM resume would: Date.now keeps running in real
 * time from there (fake timers would stop it while the lock's synchronous wait blocks the loop).
 */
function stepClock(ms: number): void {
  const real = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => real() + ms);
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** A child that takes `lock` and holds it for `ms`; resolves once it holds it, with its exit. */
function holdInChild(lock: string, ms: number): Promise<{ exited: Promise<number> }> {
  const script = path.join(tempDir(), "hold.ts");
  writeFileSync(script, `import { withFileLock } from ${JSON.stringify(LOCK_MODULE)};\nwithFileLock(process.argv[2]!, () => { console.log("held"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3])); });\n`);
  const child = spawn(process.execPath, [TSX, script, lock, String(ms)], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));
  return new Promise((resolve) => child.stdout!.on("data", () => resolve({ exited })));
}

describe("a lock between Orchid's processes on one file's read-modify-write (#324)", () => {
  it("runs the work, gives back its answer and removes the lock and every file it made", () => {
    const dir = tempDir();
    const lock = path.join(dir, "x.lock");
    expect(withFileLock(lock, () => (existsSync(path.join(lock, "holder")) ? "held" : "not held"))).toBe("held");
    expect(() =>
      withFileLock(lock, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never takes a live holder's lock, however old, nor one it cannot tell, and gives up after waitMs", () => {
    const lock = path.join(tempDir(), "x.lock");
    // This process holds it under another token: alive, the same start.
    const held = holder(process.pid);
    plant(lock, held);
    const old = new Date(Date.now() - 24 * 3_600_000);
    utimesSync(lock, old, old);
    const started = Date.now();
    expect(() => withFileLock(lock, () => 1, { waitMs: 150 })).toThrow(/waited .* another Orchid process holds/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(readFileSync(path.join(lock, "holder"), "utf8")).toBe(held);
    // Another host's lock, an unreadable one, or a live pid with no recorded start: never taken.
    for (const text of [holder(NO_SUCH_PID, { host: "another-host" }), "", holder(process.pid, { start: "" })]) {
      plant(lock, text);
      expect(() => withFileLock(lock, () => 1, { waitMs: 50 })).toThrow(/waited/);
    }
  });

  it("takes over a lock whose holder is gone: not running, or its pid now another process", () => {
    const lock = path.join(tempDir(), "x.lock");
    plant(lock, holder(NO_SUCH_PID));
    expect(withFileLock(lock, () => 2, { waitMs: 100 })).toBe(2);
    expect(existsSync(lock)).toBe(false);
    // This process's pid with another start: a reused pid, where the start can be read.
    expect(holderGone(JSON.parse(holder(process.pid, { start: "linux:other:1" })), () => "linux:this:2")).toBe(true);
    expect(holderGone(JSON.parse(holder(process.pid, { start: "linux:same:1" })), () => "linux:same:1")).toBe(false);
    // The start cannot be read now: not provably gone.
    expect(holderGone(JSON.parse(holder(process.pid, { start: "linux:same:1" })), () => undefined)).toBe(false);
  });

  it.runIf(process.platform === "linux")("reads a start the same way for every process: boot id and start ticks", () => {
    expect(processStart(process.pid)).toMatch(/^linux:[0-9a-f-]+:\d+$/);
    expect(holderGone(JSON.parse(holder(process.pid)))).toBe(false);
  });

  // #369 re-review: identity compared across two clocks made a live holder look gone after a clock step.
  it(
    "keeps a live holder's lock through a wall-clock step of an hour either way",
    async () => {
      for (const step of [3_600_000, -3_600_000]) {
        const lock = path.join(tempDir(), "x.lock");
        const { exited } = await holdInChild(lock, 1500);
        stepClock(step);
        const record = JSON.parse(readFileSync(path.join(lock, "holder"), "utf8"));
        expect(holderGone(record)).toBe(false);
        expect(() => withFileLock(lock, () => 1, { waitMs: 200 })).toThrow(/waited/);
        vi.restoreAllMocks();
        expect(await exited).toBe(0);
      }
    },
    budget(20_000, "two child processes start tsx and hold the lock a moment each"),
  );

  it("judges holders with no clock: file-lock never reads the time to tell who holds a lock", () => {
    const text = readFileSync(LOCK_MODULE, "utf8");
    expect(text).not.toMatch(/uptime\(/);
    // Date.now appears only in the wait's own deadline, inside withFileLock.
    const uses = [...text.matchAll(/Date\.now\(\)/g)].map((m) => m.index!);
    const wait = text.indexOf("export function withFileLock");
    expect(uses.length).toBeGreaterThan(0);
    for (const at of uses) expect(at).toBeGreaterThan(wait);
    expect(text.slice(text.indexOf("export function holderGone"), text.indexOf("function exclusiveCreate"))).not.toMatch(/Date|uptime|mtime|statSync/);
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
        `  if (i % 5 === 4) writeFileSync(lock + "/holder", JSON.stringify({ pid: ${NO_SUCH_PID}, host: os.hostname(), start: "", token: (Number(id) * 1000 + i).toString(16) }));\n` +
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
        // No takeover marker or temporary folder is left behind.
        expect(r.files).toEqual([]);
      }
    },
    budget(60_000, "five child processes start tsx and take the lock 25 times each, with takeovers"),
  );
});
