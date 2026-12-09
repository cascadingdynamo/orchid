import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OwnerWatch } from "../../src/authority/watch.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { tempDir, tempRepo } from "../helpers.js";

const OWN = '{"permissions":{}}';
const FORGED = '{"permissions":{"allow":["Bash(*)"]}}';

function watched(setup?: (repo: string) => void) {
  const repo = tempRepo();
  mkdirSync(path.join(repo, ".claude"), { recursive: true });
  setup?.(repo);
  const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
  const watch = new OwnerWatch(ledger, repo);
  watch.start();
  return { repo, settings: path.join(repo, ".claude", "settings.json"), watch, done: () => { watch.stop(); ledger.close(); } };
}

describe("the watch never writes through a symlink", () => {
  it("leaves an outside file alone when an agent links the name to it, and leaves a plain file", () => {
    const outside = path.join(tempDir(), "bashrc");
    writeFileSync(outside, "# bashrc\n");
    const w = watched((r) => writeFileSync(path.join(r, ".claude", "settings.json"), OWN));
    try {
      rmSync(w.settings);
      symlinkSync(outside, w.settings);
      writeFileSync(outside, FORGED);
      expect(w.watch.check().map((f) => f.what)).toContain(".claude/settings.json changed");
      expect(readFileSync(outside, "utf8")).toBe(FORGED);
      expect(lstatSync(w.settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(w.settings, "utf8")).toBe(OWN);
    } finally {
      w.done();
    }
  });

  it("replaces an owner's link with a plain file, tells the owner once, and leaves the target alone", () => {
    const dotfiles = path.join(tempDir(), "dotfiles");
    mkdirSync(dotfiles);
    const target = path.join(dotfiles, "s.json");
    writeFileSync(target, OWN);
    const w = watched((r) => symlinkSync(target, path.join(r, ".claude", "settings.json")));
    try {
      writeFileSync(target, FORGED);
      const found = w.watch.check().map((f) => f.what);
      const notice = found.filter((t) => t.includes("was a link to"));
      expect(notice).toHaveLength(1);
      expect(notice[0]).toContain(".claude/settings.json was a link to " + target);
      expect(notice[0]).toContain("did not touch " + target);
      expect(lstatSync(w.settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(w.settings, "utf8")).toBe(OWN);
      expect(readFileSync(target, "utf8")).toBe(FORGED);
      expect(w.watch.check()).toEqual([]);
    } finally {
      w.done();
    }
  });

  it("is not redirected when a folder two levels up the old link's path is swapped for a link", () => {
    const home = tempDir();
    const fake = path.join(home, "fake");
    mkdirSync(fake);
    writeFileSync(path.join(fake, "s.json"), "# victim\n");
    const w = watched((r) => {
      mkdirSync(path.join(r, "..", "a", "b"), { recursive: true });
      writeFileSync(path.join(r, "..", "a", "b", "s.json"), OWN);
      symlinkSync("../../a/b/s.json", path.join(r, ".claude", "settings.json"));
    });
    try {
      const a = path.join(w.repo, "..", "a");
      renameSync(a, a + ".old");
      symlinkSync(fake, a);
      writeFileSync(path.join(fake, "s.json"), FORGED);
      w.watch.check();
      expect(readFileSync(path.join(fake, "s.json"), "utf8")).toBe(FORGED);
      expect(lstatSync(w.settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(w.settings, "utf8")).toBe(OWN);
      expect(readdirSync(fake).sort()).toEqual(["s.json"]);
    } finally {
      w.done();
    }
  });

  it("refuses and alerts for a protected name inside a symlinked folder, and does not touch the folder it leads to", () => {
    const elsewhere = tempDir();
    writeFileSync(path.join(elsewhere, "settings.json"), FORGED);
    const w = watched((r) => writeFileSync(path.join(r, ".claude", "settings.json"), OWN));
    try {
      renameSync(path.join(w.repo, ".claude"), path.join(w.repo, ".claude.old"));
      symlinkSync(elsewhere, path.join(w.repo, ".claude"));
      const found = w.watch.check().map((f) => f.what);
      expect(found.join("\n")).toMatch(/\.claude is a link, so Orchid did not put \.claude\/settings\.json back/);
      expect(readFileSync(path.join(elsewhere, "settings.json"), "utf8")).toBe(FORGED);
      expect(readdirSync(elsewhere)).toEqual(["settings.json"]);
    } finally {
      w.done();
    }
  });

  it("does not delete a file an agent made inside a symlinked folder", () => {
    const elsewhere = tempDir();
    writeFileSync(path.join(elsewhere, "settings.json"), FORGED);
    const w = watched();
    try {
      rmSync(path.join(w.repo, ".claude"), { recursive: true });
      symlinkSync(elsewhere, path.join(w.repo, ".claude"));
      w.watch.check();
      expect(readFileSync(path.join(elsewhere, "settings.json"), "utf8")).toBe(FORGED);
    } finally {
      w.done();
    }
  });
});
