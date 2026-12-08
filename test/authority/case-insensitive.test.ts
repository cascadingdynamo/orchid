import * as fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * #131: on a case-insensitive file system (macOS, Windows) `.ORCHID/backup.git/x` is the real
 * backup repo. CI's Linux file system is case-sensitive, so this file simulates one: every lookup
 * goes to the entry whose name matches ignoring case, and realpathSync.native returns the on-disk
 * case, as it does on macOS and Windows. The native call stays native: on Windows only it expands
 * an 8.3 short name (`RUNNER~1`) and gives the on-disk case where fold() cannot read a folder.
 */
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  /** `p` with each existing component replaced by the on-disk entry that matches it ignoring case. */
  const fold = (p: string): string => {
    if (typeof p !== "string" || !path.isAbsolute(p)) return p;
    let at = path.parse(p).root;
    const parts = p.slice(at.length).split(path.sep).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      let names: string[] = [];
      try {
        names = actual.readdirSync(at);
      } catch {
        return path.join(at, ...parts.slice(i));
      }
      const hit = names.includes(part) ? part : names.find((n) => n.toLowerCase() === part.toLowerCase());
      if (hit === undefined) return path.join(at, ...parts.slice(i));
      at = path.join(at, hit);
    }
    return at;
  };
  const realpathSync = Object.assign((p: string, o?: never) => actual.realpathSync(fold(p), o), { native: (p: string, o?: never) => actual.realpathSync.native(fold(p), o) });
  const mocked = {
    ...actual,
    lstatSync: ((p: string, o?: never) => actual.lstatSync(fold(p), o)) as typeof actual.lstatSync,
    statSync: ((p: string, o?: never) => actual.statSync(fold(p), o)) as typeof actual.statSync,
    readlinkSync: ((p: string, o?: never) => actual.readlinkSync(fold(p), o)) as typeof actual.readlinkSync,
    existsSync: (p: string) => actual.existsSync(fold(p)),
    realpathSync,
  };
  return { ...mocked, default: mocked };
});

// test/setup-env.ts has already loaded the resolver with the real node:fs; load it again under the mock.
vi.resetModules();
const { decidePermission } = await import("../../src/supervisor/permissions.js");
const { shellWriteProblem, real, runsIn } = await import("../../src/authority/index.js");
const { DEFAULT_CONFIG } = await import("../../src/config.js");
const { addWorktree, tempRepo } = await import("../helpers.js");

function project() {
  const repo = tempRepo();
  fs.mkdirSync(path.join(repo, ".orchid", "backup.git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".orchid", "orchid.db"), "");
  return repo;
}

const variants = [".ORCHID/backup.git/x", ".Orchid/Backup.Git/x", ".ORCHID/ORCHID.DB", ".orchid/Orchid.db", ".GIT/config", ".Git/HEAD"];

describe("protected paths keep their meaning on a case-insensitive file system (#131)", () => {
  it("the one resolver gives the on-disk case of the part that exists", () => {
    const repo = project();
    expect(real(path.join(repo, ".ORCHID/BACKUP.GIT/new/X"))).toBe(path.join(real(repo), ".orchid", "backup.git", "new", "X"));
    expect(real(path.join(repo, "readme.md"))).toBe(path.join(real(repo), "README.md"));
  });

  it("refuses the orchestrator's Write to letter-case variants of the backup repo, the ledger and .git", () => {
    const repo = project();
    for (const rel of variants) {
      expect(decidePermission("Write", { file_path: path.join(repo, rel), content: "x" }, { root: repo }, DEFAULT_CONFIG), rel).toMatchObject({ allow: false });
    }
    expect(decidePermission("Write", { file_path: path.join(repo, ".ORCHID/PLANS/T1.md"), content: "x" }, { root: repo }, DEFAULT_CONFIG)).toEqual({ allow: true });
  });

  it("refuses the same through the shell and for a worker", () => {
    const repo = project();
    const wt = addWorktree(repo, "wt-case");
    for (const rel of variants) {
      expect(shellWriteProblem(path.join(repo, rel), { kind: "orchestrator", root: repo }), rel).toBeDefined();
      expect(decidePermission("Write", { file_path: path.join(repo, rel), content: "x" }, { agentId: "sub-1", worktree: wt, root: repo }, DEFAULT_CONFIG), rel).toMatchObject({ allow: false });
    }
    expect(decidePermission("Bash", { command: "echo x > .ORCHID/backup.git/x" }, { root: repo, cwd: repo }, DEFAULT_CONFIG)).toMatchObject({ allow: false });
  });
});

describe("a reviewer's worktree on a case-insensitive file system", () => {
  it("runsIn matches the worktree recorded in another letter case, and still not a sibling", () => {
    const repo = project();
    const wt = addWorktree(repo, "wt-rev");
    const wt2 = addWorktree(repo, "wt-rev2");
    const upper = path.join(path.dirname(wt), "WT-REV");
    expect(runsIn(wt, upper)).toBe(true);
    expect(runsIn(wt, path.join(path.dirname(wt), "Wt-Rev"))).toBe(true);
    expect(runsIn(wt2, upper)).toBe(false);
    expect(runsIn(wt, path.join(path.dirname(wt), "WT-REV2"))).toBe(false);
  });
});
