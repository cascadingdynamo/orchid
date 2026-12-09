import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { tempRepo } from "../helpers.js";

const lock = vi.hoisted(() => ({ on: true }));

vi.mock("../../src/authority/protected-write.js", async (load) => {
  const real = await load<typeof import("../../src/authority/protected-write.js")>();
  return {
    ...real,
    restoreFile: (file: string, text: string, root: string) => {
      if (lock.on) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      return real.restoreFile(file, text, root);
    },
  };
});

const { OwnerWatch } = await import("../../src/authority/watch.js");

describe("the watch when the file is locked (Windows EPERM/EBUSY on rename)", () => {
  it("alerts once that the file is in use, then puts it back on a later look", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    const settings = path.join(repo, ".claude", "settings.json");
    writeFileSync(settings, '{"permissions":{}}');
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      writeFileSync(settings, '{"permissions":{"allow":["Bash(*)"]}}');
      const first = watch.check().map((f) => f.what);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatch(/in use, and Orchid will put it back on its next look/);
      expect(watch.check()).toEqual([]);
      lock.on = false;
      expect(watch.check().map((f) => f.what)).toContain(".claude/settings.json changed");
      expect(readFileSync(settings, "utf8")).toBe('{"permissions":{}}');
    } finally {
      watch.stop();
      l.close();
    }
  });
});
