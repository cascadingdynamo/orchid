import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holderGone, processStart, PS_ENV, sweep, withFileLock } from "../../src/fs/file-lock.js";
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
      const other = path.join(tempDir(), "x.lock");
      plant(other, text);
      expect(() => withFileLock(other, () => 1, { waitMs: 50 })).toThrow(/waited/);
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

  it("judges holders with no clock: who holds a lock is never told by the time", () => {
    const text = readFileSync(LOCK_MODULE, "utf8");
    expect(text).not.toMatch(/uptime\(/);
    const body = (name: string) => {
      const at = text.indexOf(`export function ${name}`);
      return text.slice(at, text.indexOf("\n}\n", at));
    };
    for (const name of ["processStart", "holderGone"]) expect(body(name)).not.toMatch(/Date|uptime|mtime|stat/);
    // The time is read only for the wait's limit, the release's retries, the sweep, and how old a
    // lock that names no holder is: judge() looks at the clock only when parse() found no holder.
    const judge = text.slice(text.indexOf("function judge("), text.indexOf("\n}\n", text.indexOf("function judge(")));
    expect(judge).toMatch(/if \(h\) return holderGone\(h\);\n\s+return Date\.now\(\) - seen\.mtimeMs/);
  });

  // #369 re-review: ps prints lstart in its caller's locale and time zone.
  it("reads a macOS start in one fixed environment, whatever the caller's locale or time zone", () => {
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    // A ps that prints in the environment it is given, as the real one does.
    const ps = (args: string[], options: { env: NodeJS.ProcessEnv }) => {
      calls.push({ args, env: options.env });
      return `Mon Dec  9 01:02:03 2026 ${options.env.TZ ?? process.env.TZ} ${options.env.LC_ALL ?? process.env.LANG}\n`;
    };
    const saved = { TZ: process.env.TZ, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
    try {
      Object.assign(process.env, { TZ: "Asia/Tokyo", LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8" });
      const a = processStart(4242, "darwin", ps);
      Object.assign(process.env, { TZ: "America/New_York", LANG: "fr_FR.UTF-8", LC_ALL: "fr_FR.UTF-8" });
      const b = processStart(4242, "darwin", ps);
      expect(a).toBe(b);
      expect(a).toBe("darwin:Mon Dec  9 01:02:03 2026 UTC0 C");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(calls.map((c) => [c.args, c.env])).toEqual([
      [["-o", "lstart=", "-p", "4242"], PS_ENV],
      [["-o", "lstart=", "-p", "4242"], PS_ENV],
    ]);
    expect(PS_ENV).toMatchObject({ LC_ALL: "C", TZ: "UTC0" });
  });

  // #369 re-review: Windows refuses to rename a folder while a file in it is open.
  it("retries a release the OS refuses for a moment, and says so when it keeps refusing", async () => {
    const busy = (times: number) => {
      let left = times;
      return (from: string, to: string) => {
        if (to.endsWith(".gone") && left-- > 0) throw Object.assign(new Error("EPERM: busy"), { code: "EPERM" });
        renameSync(from, to);
      };
    };
    const lock = path.join(tempDir(), "x.lock");
    expect(withFileLock(lock, () => 1, { rename: busy(3) })).toBe(1);
    expect(existsSync(lock)).toBe(false);
    const started = Date.now();
    expect(() => withFileLock(lock, () => 1, { rename: busy(Infinity), releaseMs: 200 })).toThrow(/could not remove the lock .*EPERM/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    // The work's own error wins; the lock's is told as a warning, never dropped.
    const warned: string[] = [];
    const onWarning = (w: Error) => warned.push(w.message);
    process.on("warning", onWarning);
    const other = path.join(tempDir(), "y.lock");
    expect(() =>
      withFileLock(
        other,
        () => {
          throw new Error("the work failed");
        },
        { rename: busy(Infinity), releaseMs: 50 },
      ),
    ).toThrow("the work failed");
    // Warnings are emitted on the next tick.
    await new Promise((resolve) => setImmediate(resolve));
    process.off("warning", onWarning);
    expect(warned.join("\n")).toMatch(/could not remove the lock/);
  });

  /** A rename that refuses to replace anything at its target, as Windows does. */
  const windowsRename = (from: string, to: string) => {
    if (existsSync(to)) throw Object.assign(new Error("EPERM: exists"), { code: "EPERM" });
    renameSync(from, to);
  };
  /**
   * Windows' rename (replace if it exists) as it treats a file at the target: the file is
   * replaced, where POSIX refuses a folder renamed onto a file (ENOTDIR). The first Windows CI run
   * took a live holder's file lock this way.
   */
  const replacingRename = (from: string, to: string) => {
    if (existsSync(to) && !statSync(to).isDirectory()) rmSync(to);
    renameSync(from, to);
  };
  const aged = (p: string) => {
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(p, old, old);
  };

  it("takes a lock that names no holder once it is older than the grace: an empty folder, an unreadable holder", () => {
    for (const text of [undefined, "not a holder"]) {
      const lock = path.join(tempDir(), "x.lock");
      mkdirSync(lock);
      if (text !== undefined) writeFileSync(path.join(lock, "holder"), text);
      // Within the grace: waited for.
      expect(() => withFileLock(lock, () => 1, { waitMs: 80, rename: windowsRename })).toThrow(/waited/);
      aged(lock);
      expect(withFileLock(lock, () => 2, { waitMs: 2000, rename: windowsRename })).toBe(2);
      expect(existsSync(lock)).toBe(false);
    }
  });

  it("handles a file at the lock's name (an earlier form): judged by its holder, or by its age when it names none", () => {
    // With POSIX's rename and with one that replaces a file at its target, as Windows' does.
    for (const rename of [renameSync, replacingRename]) {
      const dir = tempDir();
      const lock = path.join(dir, "x.lock");
      // An earlier form's record of a live holder: waited for, however old.
      writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), boot: 0, start: processStart(process.pid) ?? "", token: "cd34" }));
      aged(lock);
      expect(() => withFileLock(lock, () => 1, { waitMs: 80, rename })).toThrow(/waited/);
      // A gone one, or text that names none once old: taken.
      writeFileSync(lock, JSON.stringify({ pid: NO_SUCH_PID, host: os.hostname(), start: "ms:1", token: "ef56" }));
      expect(withFileLock(lock, () => 2, { waitMs: 2000, rename })).toBe(2);
      writeFileSync(lock, `${process.pid} ${os.hostname()} other`);
      expect(() => withFileLock(lock, () => 1, { waitMs: 80, rename })).toThrow(/waited/);
      aged(lock);
      expect(withFileLock(lock, () => 3, { waitMs: 2000, rename })).toBe(3);
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  it("judges a holder Windows records no start for by its pid alone: a live one is never gone, however old", () => {
    const live = { pid: process.pid, host: os.hostname(), start: "", token: "ab12" };
    // No start can be read for it (Windows), so none is compared; the process is running.
    expect(holderGone(live, () => undefined)).toBe(false);
    expect(holderGone(live, () => "")).toBe(false);
    expect(holderGone({ ...live, pid: NO_SUCH_PID }, () => undefined)).toBe(true);
    // Another host's holder is never judged here.
    expect(holderGone({ ...live, pid: NO_SUCH_PID, host: "elsewhere" }, () => undefined)).toBe(false);
  });

  it("sweeps temporary and moved-aside folders a crash left, once they are a minute old", () => {
    const dir = tempDir();
    const lock = path.join(dir, "x.lock");
    for (const n of ["x.lock.aa.tmp", "x.lock.bb.gone", "x.lock.cc.tmp"]) mkdirSync(path.join(dir, n));
    aged(path.join(dir, "x.lock.aa.tmp"));
    aged(path.join(dir, "x.lock.bb.gone"));
    withFileLock(lock, () => 1);
    expect(readdirSync(dir)).toEqual(["x.lock.cc.tmp"]);
  });

  /** What is at the lock's name: nothing, an empty folder, or the holder text inside it. */
  const at = (lock: string): string => (!existsSync(lock) ? "none" : statSync(lock).isDirectory() && readdirSync(lock).length === 0 ? "empty" : readFileSync(path.join(lock, "holder"), "utf8"));

  it("never lets a sweep empty a builder's old temporary folder into the lock's place", () => {
    const lock = path.join(tempDir(), "x.lock");
    const seen: string[] = [];
    let raced = false;
    // The builder's temporary folder is over a minute old (it paused, or the clock stepped) when
    // another process sweeps, just before the builder renames it into place.
    const rename = (from: string, to: string): void => {
      if (to === lock && !raced) {
        raced = true;
        aged(from);
        sweep(lock);
      }
      try {
        renameSync(from, to);
      } finally {
        seen.push(at(lock));
      }
    };
    let inside = "";
    withFileLock(lock, () => (inside = at(lock)), { rename });
    expect(raced).toBe(true);
    // The first rename failed (the folder had been moved aside), and the retry held a whole lock.
    expect(seen[0]).toBe("none");
    expect(seen).not.toContain("empty");
    expect(JSON.parse(inside).pid).toBe(process.pid);
    expect(readdirSync(path.dirname(lock))).toEqual([]);
  });

  it("treats a lock it renamed into place as not its own unless its holder is there, and never shares one", () => {
    const lock = path.join(tempDir(), "x.lock");
    const other = holder(process.ppid, { token: "cd34" });
    let step = 0;
    // As an older sweep would: the holder is taken out of the temporary folder before the rename,
    // so an empty folder lands; on POSIX another builder's rename then replaces it.
    const rename = (from: string, to: string): void => {
      if (to === lock && step === 0) {
        step = 1;
        rmSync(path.join(from, "holder"));
        renameSync(from, to);
        plant(lock, other);
        return;
      }
      renameSync(from, to);
    };
    let ran = false;
    expect(() => withFileLock(lock, () => (ran = true), { rename, waitMs: 300 })).toThrow(/waited/);
    // It found the other holder's lock, not its own, so it waited instead of running alongside it.
    expect(ran).toBe(false);
    expect(at(lock)).toBe(other);
    // An empty folder that lands with no one to replace it is removed, and the lock taken whole.
    rmSync(lock, { recursive: true });
    step = 0;
    const lone = (from: string, to: string): void => {
      if (to === lock && step === 0) {
        step = 1;
        rmSync(path.join(from, "holder"));
      }
      renameSync(from, to);
    };
    let inside = "";
    withFileLock(lock, () => (inside = at(lock)), { rename: lone });
    expect(JSON.parse(inside).pid).toBe(process.pid);
    expect(existsSync(lock)).toBe(false);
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
