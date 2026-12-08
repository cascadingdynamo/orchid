import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { real, shellWriteProblem, UnresolvablePath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { isEditable } from "../../src/hooks/handlers.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { addWorktree, tempRepo } from "../helpers.js";

// #117: the daemon's own state under .orchid/ (backup.git, run/, staging/, mirrors, the ledger,
// the lock) is written by no agent through the Edit tools, not only through the shell.
describe("Orchid's daemon-owned state is protected from every agent's edits", () => {
  const daemonOwned = [".orchid/backup.git/x", ".orchid/backup.git/refs/tips/a", ".orchid/run/x", ".orchid/staging/x", ".orchid/mirrors/m.git/config", ".orchid/supervisor.json", ".orchid/orchid.db", ".orchid/STATE.md", ".orchid/x.lock"];

  it("refuses the orchestrator's Write, Edit and NotebookEdit there, also through .. and symlinks", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, ".orchid", "backup.git"), { recursive: true });
    const asOrchestrator = (tool: string, file: string) =>
      decidePermission(tool, { file_path: file, notebook_path: file, content: "x", old_string: "a", new_string: "b" }, { root: repo }, DEFAULT_CONFIG);
    for (const rel of daemonOwned) {
      for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) expect(asOrchestrator(tool, path.join(repo, rel)), `${tool} ${rel}`).toMatchObject({ allow: false });
    }
    expect(asOrchestrator("Write", path.join(repo, ".orchid/plans/../backup.git/x"))).toMatchObject({ allow: false });
    expect(asOrchestrator("Write", ".orchid/plans/../run/x")).toMatchObject({ allow: false });
    symlinkSync(path.join(repo, ".orchid", "backup.git"), path.join(repo, ".orchid", "plans", "evil"));
    expect(asOrchestrator("Write", path.join(repo, ".orchid/plans/evil/x"))).toMatchObject({ allow: false });
    expect(asOrchestrator("Write", path.join(repo, ".orchid/plans/evil/new/deeper/x"))).toMatchObject({ allow: false });
  });

  it("keeps the orchestrator's own .orchid/ files editable: plans, stream notes, drafts", () => {
    const repo = tempRepo();
    const asOrchestrator = (file: string) => decidePermission("Write", { file_path: path.join(repo, file), content: "x" }, { root: repo }, DEFAULT_CONFIG);
    for (const rel of [".orchid/plans/T1.md", ".orchid/streams/web/NOTES.md", ".orchid/skills/drafts/orchid-x/SKILL.md", ".orchid/decisions/drafts/x.md", "ROADMAP.md", "docs/a.md"]) {
      expect(asOrchestrator(rel), rel).toEqual({ allow: true });
    }
  });

  it("refuses a worker's edits there too, from its worktree or by path into the main checkout", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const asWorker = (file: string) => decidePermission("Write", { file_path: file, content: "x" }, { agentId: "sub-1", worktree: wt, root: repo }, DEFAULT_CONFIG);
    for (const rel of daemonOwned) {
      expect(asWorker(path.join(repo, rel)), rel).toMatchObject({ allow: false });
      expect(asWorker(path.join(wt, rel)), rel).toMatchObject({ allow: false });
    }
    expect(asWorker(path.join(wt, "../repo/.orchid/backup.git/x"))).toMatchObject({ allow: false });
    expect(asWorker(path.join(wt, "src/a.ts"))).toEqual({ allow: true });
  });

  it("refuses shell writes there for the orchestrator", () => {
    const repo = tempRepo();
    expect(shellWriteProblem(path.join(repo, ".orchid/backup.git/x"), { kind: "orchestrator", root: repo })).toBeDefined();
    expect(shellWriteProblem(path.join(repo, ".orchid/run/x"), { kind: "orchestrator", root: repo })).toBeDefined();
  });

  it("the default and template orchestratorEditable no longer name all of .orchid/", () => {
    expect(DEFAULT_CONFIG.orchestratorEditable).not.toContain(".orchid/");
    expect(DEFAULT_CONFIG.orchestratorEditable).toContain(".orchid/plans/");
  });
});

describe("symlinks are followed before a path is judged (#117 review)", () => {
  it("a dangling symlink in plans/ that points at the ledger is refused", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    symlinkSync("../orchid.db", path.join(repo, ".orchid", "plans", "db"));
    symlinkSync("../backup.git/new", path.join(repo, ".orchid", "plans", "gone"));
    const asOrchestrator = (file: string) => decidePermission("Write", { file_path: path.join(repo, file), content: "x" }, { root: repo }, DEFAULT_CONFIG);
    expect(asOrchestrator(".orchid/plans/db")).toMatchObject({ allow: false });
    expect(asOrchestrator(".orchid/plans/gone/x")).toMatchObject({ allow: false });
  });

  it("a symlink loop is refused, not judged as written", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    symlinkSync("b", path.join(repo, ".orchid", "plans", "a"));
    symlinkSync("a", path.join(repo, ".orchid", "plans", "b"));
    expect(decidePermission("Write", { file_path: path.join(repo, ".orchid/plans/a/x"), content: "x" }, { root: repo }, DEFAULT_CONFIG)).toMatchObject({ allow: false, reason: expect.stringMatching(/symlinks/) });
    expect(shellWriteProblem(path.join(repo, ".orchid/plans/a/x"), { kind: "orchestrator", root: repo })).toMatch(/symlinks/);
    expect(isEditable(".orchid/plans/a/x", repo, DEFAULT_CONFIG.orchestratorEditable)).toBe(false);
    expect(() => real(path.join(repo, ".orchid/plans/a"))).toThrow(UnresolvablePath);
  });

  // Raw strings on purpose: path.join would fold `l/..` as text, which is the bug being tested.
  it("`..` after a link climbs from the link's target, as the OS does", () => {
    const repo = tempRepo();
    const elsewhere = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, "src", "sub"), { recursive: true });
    mkdirSync(path.join(elsewhere, "dir"), { recursive: true });
    symlinkSync("../../src/sub", path.join(repo, ".orchid", "plans", "l"));
    symlinkSync(path.join(elsewhere, "dir"), path.join(repo, ".orchid", "plans", "abs"));
    symlinkSync("l/..", path.join(repo, ".orchid", "plans", "viaL"));
    const asOrchestrator = (raw: string) => decidePermission("Write", { file_path: raw, content: "x" }, { root: repo }, DEFAULT_CONFIG);
    const R = repo;
    expect(real(R + "/.orchid/plans/l/../a.ts")).toBe(path.join(real(R), "src", "a.ts"));
    expect(real(R + "/.orchid/plans/abs/../x")).toBe(path.join(real(elsewhere), "x"));
    expect(real(R + "/.orchid/plans/viaL/a.ts")).toBe(path.join(real(R), "src", "a.ts"));
    // The Edit tools: src/a.ts is not the orchestrator's (hook), and outside the project is refused.
    const editable = DEFAULT_CONFIG.orchestratorEditable;
    expect(isEditable(R + "/.orchid/plans/l/../a.ts", R, editable)).toBe(false);
    expect(isEditable(R + "/.orchid/plans/viaL/a.ts", R, editable)).toBe(false);
    expect(asOrchestrator(R + "/.orchid/plans/abs/../x")).toMatchObject({ allow: false });
    // Into the daemon's state the same way: refused by the protected list itself.
    symlinkSync("../backup.git/refs", path.join(repo, ".orchid", "plans", "refs"));
    mkdirSync(path.join(repo, ".orchid", "backup.git", "refs"), { recursive: true });
    expect(asOrchestrator(R + "/.orchid/plans/refs/../x")).toMatchObject({ allow: false });
    expect(asOrchestrator(R + "/.orchid/plans/T1.md")).toEqual({ allow: true });
  });

  it("isEditable judges the resolved path: a plans/ symlink into src/ is not editable", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, "src"), { recursive: true });
    symlinkSync(path.join(repo, "src"), path.join(repo, ".orchid", "plans", "tosrc"));
    const allowed = DEFAULT_CONFIG.orchestratorEditable;
    expect(isEditable(path.join(repo, ".orchid/plans/tosrc/a.ts"), repo, allowed)).toBe(false);
    expect(isEditable(".orchid/plans/tosrc/new/a.ts", repo, allowed)).toBe(false);
    expect(isEditable(path.join(repo, ".orchid/plans/T1.md"), repo, allowed)).toBe(true);
    expect(isEditable("docs/a.md", repo, allowed)).toBe(true);
    expect(isEditable(path.join(repo, "src/a.ts"), repo, allowed)).toBe(false);
  });
});
