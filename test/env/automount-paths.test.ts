import { lstatSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { automounted, FICTIONAL_HOME, guardLookup, LOOKUP_LIMIT, realFolders, takeAutomountLookups, type Lookups } from "../automount-paths.js";

/**
 * Guard (#482): a test looks up only a few made-up paths under an automounted folder. On macOS CI,
 * test/authority/socket-reach.test.ts planned sandboxes for a project under /home/u; its thousands of
 * lookups per test each asked the automounter, and the job hit its 20-minute timeout with no output.
 * The tripwire (test/automount-paths.ts, installed by test/setup-env.ts) counts such lookups on every
 * platform, answers those past LOOKUP_LIMIT at once as missing, and fails the test that made them.
 */
describe("made-up paths under automounted folders (#482)", () => {
  it("names the folders macOS automounts, outside the real ones", () => {
    const there = (folder: string) => folder === "/home/runner";
    for (const p of ["/home/u", "/home/u/p/proj/.orchid/run", "/net/host/x", "/Network/Servers/x"]) expect(automounted(p, there), p).toBe(true);
    for (const p of ["/home", "/home/runner/work/x", "/Users/u/p", "/var/tmp/x", FICTIONAL_HOME, "C:\\home\\u", "home/u"]) expect(automounted(p, there), p).toBe(false);
  });

  it("counts the machine's own folders under /home as real: the home, the temp folder, the PATH's", () => {
    const real = realFolders("/home/runner", { PATH: "/home/node_modules/.bin:/usr/bin:relative/bin" });
    expect(real).toEqual(expect.arrayContaining(["/home/runner", "/home/node_modules/.bin", "/usr/bin"]));
    expect(real).not.toContain("relative/bin");
  });

  it("lets a few lookups through, then answers at once as missing without reaching the disk", () => {
    let reached = 0;
    const disk = Object.assign(
      (p: unknown) => {
        reached++;
        return `stat of ${String(p)}`;
      },
      { native: () => "native" },
    );
    const seen: Lookups = { count: 0 };
    const madeUp = (p: string) => p.startsWith("/home/u/");
    const lstat = guardLookup("lstatSync", disk, madeUp, seen, 3);
    const exists = guardLookup("existsSync", disk, madeUp, seen, 3);
    expect(lstat("/elsewhere")).toBe("stat of /elsewhere");
    for (let i = 0; i < 3; i++) expect(lstat(`/home/u/${i}`)).toBe(`stat of /home/u/${i}`);
    expect(reached).toBe(4);
    expect(() => lstat("/home/u/x")).toThrow(expect.objectContaining({ code: "ENOENT", path: "/home/u/x" }));
    expect(exists("/home/u/y")).toBe(false);
    expect(() => lstat.native!("/home/u/z")).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(reached).toBe(4);
    // Asked for undefined on a missing path, it gets undefined; the count still fails the test.
    expect(lstat("/home/u/w", { throwIfNoEntry: false })).toBeUndefined();
    expect(reached).toBe(4);
    expect(seen).toEqual({ count: 7, first: "lstatSync(/home/u/0)" });
  });

  it("watches the real fs functions, named imports included", () => {
    expect(LOOKUP_LIMIT).toBeLessThan(1000);
    expect(lstatSync("/home/u/p/proj", { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(`${FICTIONAL_HOME}/p`, { throwIfNoEntry: false })).toBeUndefined();
    // Only the /home/u lookup counts; taken here, so this test itself does not fail in setup-env.ts.
    expect(takeAutomountLookups()).toEqual({ count: 1, first: "lstatSync(/home/u/p/proj)" });
  });

  it("installs once per process, so a module loaded again (--no-isolate) stacks no wrappers", async () => {
    const before = lstatSync;
    vi.resetModules();
    const again = await import("../automount-paths.js");
    expect(again.takeAutomountLookups).not.toBe(takeAutomountLookups);
    again.installAutomountTripwire([]);
    const fs = await import("node:fs");
    expect(fs.lstatSync).toBe(before);
    // The reloaded module counts in the same counter the wrappers write.
    fs.lstatSync("/home/u/q", { throwIfNoEntry: false });
    expect(again.takeAutomountLookups()).toEqual({ count: 1, first: "lstatSync(/home/u/q)" });
    expect(takeAutomountLookups()).toEqual({ count: 0 });
  });
});
