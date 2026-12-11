import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { copyOwnerSessionFiles } from "../../src/git/admin.js";
import { excludeLines } from "../../src/git/owner-files.js";
import { tempDir, writeGitFile } from "../helpers.js";

/** The owner's local Claude Code files copied into a place Orchid made (#265), with temp fixtures only. */
describe("copying the owner's local Claude Code files into a place (#265)", () => {
  function layout() {
    const root = tempDir();
    const place = tempDir();
    const outside = tempDir();
    mkdirSync(path.join(root, ".claude"), { recursive: true });
    writeFileSync(path.join(root, ".claude", "settings.local.json"), '{"skillOverrides":{"probe":"off"}}\n');
    writeFileSync(path.join(root, "CLAUDE.local.md"), "Owner notes.\n");
    execFileSync("git", ["init", "-q"], { cwd: place });
    return { root, place, outside, settings: path.join(place, ".claude", "settings.local.json"), local: path.join(place, "CLAUDE.local.md") };
  }

  it("copies both files, and the place's git ignores them", () => {
    const t = layout();
    copyOwnerSessionFiles(t.root, t.place);
    expect(readFileSync(t.settings, "utf8")).toBe(readFileSync(path.join(t.root, ".claude", "settings.local.json"), "utf8"));
    expect(readFileSync(t.local, "utf8")).toBe("Owner notes.\n");
    expect(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: t.place, encoding: "utf8" })).toBe("");
    // Again: the exclude lines are not added twice.
    copyOwnerSessionFiles(t.root, t.place);
    const exclude = readFileSync(path.join(t.place, ".git", "info", "exclude"), "utf8").split("\n");
    expect(exclude.filter((l) => l === "/CLAUDE.local.md")).toHaveLength(1);
  });

  it("ignores the sandbox's placeholders only for a sandboxed session, whatever `.claude` is (#601)", () => {
    const t = layout();
    const status = () => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: t.place, encoding: "utf8" });
    copyOwnerSessionFiles(t.root, t.place, true);
    writeFileSync(path.join(t.place, ".bashrc"), "");
    expect(status()).toBe("");
    copyOwnerSessionFiles(t.root, t.place);
    expect(status()).toBe("?? .bashrc\n");
    rmSync(path.join(t.place, ".claude"), { recursive: true });
    writeFileSync(path.join(t.place, ".claude"), "");
    expect(excludeLines(t.place)).toContain("/.claude/agents");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("hides nothing it can't look at (#601)", () => {
    const t = layout();
    copyOwnerSessionFiles(t.root, t.place, true);
    const claude = path.join(t.place, ".claude");
    chmodSync(claude, 0o444);
    try {
      expect(excludeLines(t.place)).not.toContain("/.claude/skills");
    } finally {
      chmodSync(claude, 0o755);
    }
  });

  it("leaves no stale copy when the owner removes a file, and both files exist so the sandbox can keep them read-only", () => {
    const t = layout();
    copyOwnerSessionFiles(t.root, t.place);
    rmSync(path.join(t.root, ".claude", "settings.local.json"));
    rmSync(path.join(t.root, "CLAUDE.local.md"));
    copyOwnerSessionFiles(t.root, t.place);
    expect(JSON.parse(readFileSync(t.settings, "utf8"))).toEqual({});
    expect(readFileSync(t.local, "utf8")).toBe("");
  });

  // Windows makes symbolic links only with Developer Mode or as an administrator.
  const links = it.skipIf(process.platform === "win32");

  links("never writes through a link an agent left in the place", () => {
    const t = layout();
    const target = path.join(t.outside, "owner-file");
    writeFileSync(target, "untouched\n");
    mkdirSync(path.join(t.place, ".claude"), { recursive: true });
    symlinkSync(target, t.settings);
    linkSync(target, t.local);
    copyOwnerSessionFiles(t.root, t.place);
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    expect(lstatSync(t.settings).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(t.settings, "utf8"))).toEqual({ skillOverrides: { probe: "off" } });
    expect(readFileSync(t.local, "utf8")).toBe("Owner notes.\n");
  });

  links("never writes through or reads a linked git exclude file", () => {
    const t = layout();
    const target = path.join(t.outside, "rc");
    writeFileSync(target, "untouched\n");
    rmSync(path.join(t.place, ".git", "info", "exclude"), { force: true });
    mkdirSync(path.join(t.place, ".git", "info"), { recursive: true });
    symlinkSync(target, path.join(t.place, ".git", "info", "exclude"));
    copyOwnerSessionFiles(t.root, t.place);
    expect(readFileSync(target, "utf8")).toBe("untouched\n");
    const exclude = readFileSync(path.join(t.place, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/CLAUDE.local.md");
    // The link's target is not read into the place, where an agent could read it.
    expect(exclude).not.toContain("untouched");
  });

  links("refuses a place whose .claude or .git/info folder is a link", () => {
    const t = layout();
    symlinkSync(t.outside, path.join(t.place, ".claude"));
    expect(() => copyOwnerSessionFiles(t.root, t.place)).toThrow(/is a link/);
    rmSync(path.join(t.place, ".claude"));
    rmSync(path.join(t.place, ".git", "info"), { recursive: true, force: true });
    symlinkSync(t.outside, path.join(t.place, ".git", "info"));
    expect(() => copyOwnerSessionFiles(t.root, t.place)).toThrow(/is a link/);
    expect(execFileSync("ls", ["-A", t.outside], { encoding: "utf8" })).toBe("");
  });

  it("says in one message what to remove when a file's place is a folder", () => {
    const t = layout();
    mkdirSync(t.local);
    writeFileSync(path.join(t.local, "keep.txt"), "x");
    expect(() => copyOwnerSessionFiles(t.root, t.place)).toThrow(`Orchid could not copy the owner's local Claude Code files into ${t.place}: ${t.local} is a folder; remove it.`);
    expect(readFileSync(path.join(t.local, "keep.txt"), "utf8")).toBe("x");
  });

  links("names the link to remove when a folder on the way is a link", () => {
    const t = layout();
    const claude = path.join(t.place, ".claude");
    symlinkSync(t.outside, claude);
    expect(() => copyOwnerSessionFiles(t.root, t.place)).toThrow(`Orchid could not copy the owner's local Claude Code files into ${t.place}: ${claude} is a link; remove it.`);
  });

  it("says why it adds no git exclude lines where .git is a file pointing elsewhere", () => {
    const t = layout();
    const gitdir = path.join(t.outside, "gitdir");
    mkdirSync(path.join(gitdir, "info"), { recursive: true });
    rmSync(path.join(t.place, ".git"), { recursive: true, force: true });
    writeGitFile(path.join(t.place, ".git"), `gitdir: ${gitdir}\n`);
    const r = copyOwnerSessionFiles(t.root, t.place);
    expect(r.excludeSkipped).toContain(`${path.join(t.place, ".git")} is a file pointing at another git folder`);
    // Nothing is written outside the place.
    expect(execFileSync("ls", ["-A", path.join(gitdir, "info")], { encoding: "utf8" })).toBe("");
    expect(readFileSync(t.local, "utf8")).toBe("Owner notes.\n");
  });
});
