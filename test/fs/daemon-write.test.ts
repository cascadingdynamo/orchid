import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { raceHook, replaceFile } from "../../src/fs/daemon-write.js";
import { removeProtected, writeProtected } from "../../src/authority/protected-write.js";
import { copyOwnerSessionFiles } from "../../src/git/admin.js";
import { tempDir } from "../helpers.js";

// Links need no rights on Linux and macOS; Windows needs developer mode for them.
const links = it.runIf(process.platform !== "win32");

afterEach(() => {
  raceHook.beforeRename = undefined;
  vi.restoreAllMocks();
});

describe("owner-started protected writes never follow a link (#333)", () => {
  links("replaces a link at the name, leaves its target as it was, and tells the owner once", () => {
    const root = tempDir();
    const outside = tempDir();
    const target = path.join(outside, "victim.json");
    writeFileSync(target, "owner's other file\n");
    mkdirSync(path.join(root, ".claude"));
    const file = path.join(root, ".claude", "settings.json");
    symlinkSync(target, file);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const replaced = writeProtected(file, "{}\n", root);
    expect(replaced).toEqual({ link: target });
    expect(lstatSync(file).isFile()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    expect(readFileSync(target, "utf8")).toBe("owner's other file\n");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain(`.claude/settings.json was a link to ${target}`);
  });

  links("refuses a linked folder on the way down from the root, and writes nothing through it", () => {
    const root = tempDir();
    const outside = tempDir();
    symlinkSync(outside, path.join(root, ".claude"));
    expect(() => writeProtected(path.join(root, ".claude", "settings.json"), "{}\n", root)).toThrow(/\.claude is a link, so Orchid did not write \.claude\/settings\.json through it/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("makes missing folders one level at a time, under the root only", () => {
    const root = tempDir();
    writeProtected(path.join(root, ".claude", "settings.local.json"), "{}\n", root);
    expect(readFileSync(path.join(root, ".claude", "settings.local.json"), "utf8")).toBe("{}\n");
    expect(() => writeProtected(path.join(tempDir(), "x.json"), "{}\n", root)).toThrow(/is not inside/);
  });

  links("a refused removal says it did not touch the file (#333 item 3)", () => {
    const root = tempDir();
    symlinkSync(tempDir(), path.join(root, ".claude"));
    expect(() => removeProtected(path.join(root, ".claude", "settings.json"), root)).toThrow(/\.claude is a link, so Orchid did not touch \.claude\/settings\.json; check that folder/);
  });
});

describe("the owner-file copy re-checks its folder right before the rename (#273)", () => {
  links("a folder swapped for a link between the check and the rename gets nothing written outside the place", () => {
    const root = tempDir();
    const place = tempDir();
    const outside = tempDir();
    mkdirSync(path.join(root, ".claude"));
    writeFileSync(path.join(root, ".claude", "settings.local.json"), '{"secret":"owner"}\n');
    execFileSync("git", ["init", "-q"], { cwd: place });
    let swapped = false;
    raceHook.beforeRename = (file) => {
      if (swapped || path.basename(path.dirname(file)) !== ".claude") return;
      swapped = true;
      // A process still running in the place swaps .claude for a link to a folder outside it.
      renameSync(path.join(place, ".claude"), path.join(place, ".claude-old"));
      symlinkSync(outside, path.join(place, ".claude"));
    };
    expect(() => copyOwnerSessionFiles(root, place)).toThrow(/\.claude is a link; remove it\./);
    expect(swapped).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  links("the same race on a deeper folder (.git/info) is refused too", () => {
    const place = tempDir();
    const outside = tempDir();
    mkdirSync(path.join(place, ".git", "info"), { recursive: true });
    raceHook.beforeRename = () => {
      renameSync(path.join(place, ".git", "info"), path.join(place, ".git", "info-old"));
      symlinkSync(outside, path.join(place, ".git", "info"));
    };
    expect(() => replaceFile(path.join(place, ".git", "info", "exclude"), "/x\n", place)).toThrow(/is a link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  links("the orchestrator place's empty files replace a link left at their names", () => {
    const place = tempDir();
    const outside = tempDir();
    writeFileSync(path.join(outside, "keep.md"), "kept\n");
    symlinkSync(path.join(outside, "keep.md"), path.join(place, "CLAUDE.md"));
    replaceFile(path.join(place, "CLAUDE.md"), "", place);
    expect(lstatSync(path.join(place, "CLAUDE.md")).isFile()).toBe(true);
    expect(readFileSync(path.join(outside, "keep.md"), "utf8")).toBe("kept\n");
  });
});
