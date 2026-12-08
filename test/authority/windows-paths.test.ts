import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * #180: Windows' other spellings of a path. CI's Linux runs this file as Windows would read the
 * paths: node:path is path.win32 and process.platform is "win32" for the modules under test (the
 * folders do not exist here, so each path is resolved as written, as for a file not made yet).
 * A long path (`\\?\C:\...`), a device path (`\\.\C:\...`, `\??\C:\...`), `\\?\UNC\server\share`
 * and the local admin share (`\\localhost\C$\...`) all name the same file as `C:\...`, so the
 * protected-path rules must see them as that.
 */
vi.mock("node:path", async (load) => {
  const actual = await load<typeof import("node:path")>();
  return { ...actual.win32, default: actual.win32 };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
afterAll(() => Object.defineProperty(process, "platform", platform));

vi.resetModules();
const { real, editProblem, shellWriteProblem, UnresolvablePath } = await import("../../src/authority/paths.js");
const { destructiveCommand } = await import("../../src/authority/destructive.js");
const { driveRelative, expandPath, UNKNOWN } = await import("../../src/shell/walk.js");

const root = "C:\\proj";
const wt = "C:\\proj-worktrees\\w1";
const orchestratorWrite = (file: string) => editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: file, content: "x" }, root });
const workerWrite = (file: string) => editProblem({ kind: "worker", tool: "Write", input: { file_path: file, content: "x" }, root, worktree: wt });

describe("one spelling for a Windows path (#180)", () => {
  it("strips the long-path and device prefixes and folds the drive letter", () => {
    expect(real("\\\\?\\C:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\?\\c:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("//?/c:/proj/a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\.\\C:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\??\\C:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\?\\C:")).toBe("C:\\");
    expect(real("c:\\proj")).toBe("C:\\proj");
  });
  it("reads \\\\?\\UNC\\ as the UNC path, and the local admin share as the drive", () => {
    expect(real("\\\\?\\UNC\\server\\share\\x")).toBe("\\\\server\\share\\x");
    expect(real("\\\\?\\unc\\Server\\Share\\x")).toBe("\\\\server\\share\\x");
    expect(real("\\\\localhost\\C$\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\127.0.0.1\\c$\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\?\\UNC\\localhost\\c$\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\.\\UNC\\LOCALHOST\\C$\\proj")).toBe("C:\\proj");
  });
  it("refuses a device path it cannot map to a drive (a volume GUID, a device)", () => {
    expect(() => real("\\\\?\\Volume{0b1c2d3e-0000-0000-0000-000000000000}\\proj\\a.txt")).toThrow(UnresolvablePath);
    expect(() => real("\\\\.\\PhysicalDrive0")).toThrow(UnresolvablePath);
    expect(() => real("\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\proj")).toThrow(UnresolvablePath);
  });
});

describe("the protected paths hold for every spelling (#180)", () => {
  const spellings = (rel: string, base = root) => {
    const tail = base.slice(2) + "\\" + rel.replace(/\//g, "\\");
    return [`\\\\?\\C:${tail}`, `\\\\?\\c:${tail}`, `//?/C:${tail.replace(/\\/g, "/")}`, `\\\\.\\C:${tail}`, `\\??\\C:${tail}`, `\\\\localhost\\C$${tail}`, `\\\\?\\UNC\\127.0.0.1\\c$${tail}`];
  };
  it("refuses the orchestrator's edits of the ledger, the backup repo and .git", () => {
    for (const rel of [".orchid/orchid.db", ".orchid/backup.git/HEAD", ".orchid/supervisor.json", ".git/config", ".claude/settings.json"]) {
      for (const file of spellings(rel)) expect(orchestratorWrite(file), file).toBeDefined();
    }
    for (const file of spellings(".orchid/plans/t1.md")) expect(orchestratorWrite(file), file).toBeUndefined();
  });
  it("refuses a worker's edits of Orchid's state in its worktree, and lets it edit its own files", () => {
    for (const file of spellings(".orchid/orchid.db", wt)) expect(workerWrite(file), file).toBeDefined();
    for (const file of spellings("src/a.ts", wt)) expect(workerWrite(file), file).toBeUndefined();
  });
  it("refuses the same through the shell", () => {
    for (const file of spellings(".orchid/orchid.db")) expect(shellWriteProblem(file, { kind: "orchestrator", root }), file).toBeDefined();
  });
  it("refuses an edit through a path it cannot map, rather than judging it as written", () => {
    expect(orchestratorWrite("\\\\?\\Volume{0b1c2d3e-0000-0000-0000-000000000000}\\proj\\.orchid\\orchid.db")).toBeDefined();
  });
  it("the destructive guard judges a device path where it leads", () => {
    const state = { changed: [{ path: "src/new.ts", status: "A" as const }], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1" };
    const rm = (c: string) => destructiveCommand(c, { root, worktree: wt, cwd: wt, base: "main", state, tmp: "C:\\tmp" });
    expect(rm("rm '\\\\.\\C:\\proj-worktrees\\w1\\src\\new.ts'")).toMatchObject({ class: "ask", lost: ["src/new.ts (never committed)"] });
    expect(rm("rm -rf '\\\\.\\c:\\proj-worktrees\\w1\\.git'")).toMatchObject({ class: "never" });
    // `?` reads as a glob, so a \\?\ path is asked about before it can be resolved.
    expect(rm("rm '\\\\?\\C:\\proj-worktrees\\w1\\src\\new.ts'")).toMatchObject({ class: "ask" });
  });
});

describe("a drive-relative path cannot be judged ahead (#180)", () => {
  it("knows C:foo from C:\\foo and C:/foo", () => {
    expect(driveRelative("C:foo")).toBe(true);
    expect(driveRelative("c:..\\x")).toBe(true);
    expect(driveRelative("C:")).toBe(true);
    expect(driveRelative("C:\\foo")).toBe(false);
    expect(driveRelative("C:/foo")).toBe(false);
    expect(driveRelative("foo")).toBe(false);
  });
  it("is a place the walker cannot know, and a delete there is never judged as safe", () => {
    expect(expandPath(wt, "C:foo")).toBe(UNKNOWN);
    const state = { changed: [], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1" };
    const v = destructiveCommand("rm -rf C:foo", { root, worktree: wt, cwd: wt, base: "main", state, tmp: "C:\\tmp" });
    expect(v).toBeDefined();
    expect(v).not.toMatchObject({ class: "archive" });
  });
});
