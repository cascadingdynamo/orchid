import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { holderGone, ownHolder, parseHolder, processStart, PS_ENV } from "../../src/fs/process-holder.js";
import { NO_SUCH_PID } from "../helpers.js";

const MODULE = path.resolve("src/fs/process-holder.ts");
const holder = (pid: number, extra: Partial<{ host: string; start: string; token: string }> = {}) => ({ pid, host: os.hostname(), start: processStart(pid) ?? "", token: "ab12", ...extra });

describe("who holds something between Orchid's processes, and whether it is provably gone (#324, #369)", () => {
  it("is gone only when its process is not running, or its pid now names a process with another start", () => {
    expect(holderGone(holder(NO_SUCH_PID))).toBe(true);
    // This process's pid with another start: a reused pid, where the start can be read.
    expect(holderGone(holder(process.pid, { start: "linux:other:1" }), () => "linux:this:2")).toBe(true);
    expect(holderGone(holder(process.pid, { start: "linux:same:1" }), () => "linux:same:1")).toBe(false);
    // The start cannot be read now: not provably gone.
    expect(holderGone(holder(process.pid, { start: "linux:same:1" }), () => undefined)).toBe(false);
  });

  it("judges a holder Windows records no start for by its pid alone: a live one is never gone, however old", () => {
    const live = { pid: process.pid, host: os.hostname(), start: "", token: "ab12" };
    expect(holderGone(live, () => undefined)).toBe(false);
    expect(holderGone(live, () => "")).toBe(false);
    expect(holderGone({ ...live, pid: NO_SUCH_PID }, () => undefined)).toBe(true);
    // Another host's holder is never judged here.
    expect(holderGone({ ...live, pid: NO_SUCH_PID, host: "elsewhere" }, () => undefined)).toBe(false);
  });

  it.runIf(process.platform === "linux")("reads a start the same way for every process: boot id and start ticks", () => {
    expect(processStart(process.pid)).toMatch(/^linux:[0-9a-f-]+:\d+$/);
    expect(holderGone(ownHolder())).toBe(false);
  });

  it("reads holder records strictly: a start in a form it does not give is not one it checks", () => {
    expect(parseHolder(JSON.stringify(holder(1, { start: "ms:1" })))).toMatchObject({ pid: 1, start: "" });
    expect(parseHolder(JSON.stringify(holder(1, { token: "not hex" })))).toBeUndefined();
    expect(parseHolder("other")).toBeUndefined();
    expect(parseHolder(undefined)).toBeUndefined();
    expect(ownHolder().token).not.toBe(ownHolder().token);
  });

  it("judges holders with no clock: who holds something is never told by the time", () => {
    const text = readFileSync(MODULE, "utf8");
    expect(text).not.toMatch(/uptime\(|Date\.|mtime|statSync/);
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
});
