import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backupNow, latestSnapshot, pruneBackups, restoreFiles, restoreRef, savedTips, snapshotWorktree, worktreeKey } from "../../src/backup/index.js";
import { addWorktree, bashPath, git, tempRepo } from "../helpers.js";

describe("worktree snapshots (the layer that does not depend on reading the command)", () => {
  it("brings back an uncommitted file deleted by node -e, which no command check can see", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w1");
    writeFileSync(path.join(wt, "work.ts"), "uncommitted work\n");
    const before = backupNow(repo, wt)!;
    expect(before.stored).toBe(true);
    // The agent deletes it in a way only running it would show.
    execFileSync(process.execPath, ["-e", `require("fs").rmSync(${JSON.stringify(path.join(wt, "work.ts"))})`]);
    expect(existsSync(path.join(wt, "work.ts"))).toBe(false);
    restoreFiles(repo, latestSnapshot(repo, worktreeKey(wt))!.commit, wt);
    expect(readFileSync(path.join(wt, "work.ts"), "utf8")).toBe("uncommitted work\n");
  });

  it("keeps an amended commit after the reflog is expired, and puts the branch back", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w2");
    writeFileSync(path.join(wt, "a.txt"), "one\n");
    git(wt, "add", "a.txt");
    git(wt, "commit", "-qm", "original");
    const original = git(wt, "rev-parse", "HEAD");
    backupNow(repo, wt);
    git(wt, "commit", "-q", "--amend", "-m", "rewritten");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    expect(() => git(repo, "cat-file", "-e", original)).toThrow();
    const tips = savedTips(repo, "refs/heads/feat/w2");
    expect(tips.map((t) => t.commit)).toContain(original);
    restoreRef(repo, "refs/heads/feat/w2-restored", original);
    expect(git(repo, "log", "-1", "--format=%s", "feat/w2-restored")).toBe("original");
  });

  it("brings files back into a worktree folder that was deleted whole", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w3");
    writeFileSync(path.join(wt, "keep.md"), "keep\n");
    backupNow(repo, wt);
    rmSync(wt, { recursive: true, force: true });
    restoreFiles(repo, latestSnapshot(repo, "w3")!.commit, wt);
    expect(readFileSync(path.join(wt, "keep.md"), "utf8")).toBe("keep\n");
  });

  it("skips a snapshot whose tree did not change, leaves ignored and oversized files out, and names them", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w4");
    writeFileSync(path.join(wt, ".gitignore"), "dist/\n");
    mkdirSync(path.join(wt, "dist"));
    writeFileSync(path.join(wt, "dist", "out.js"), "built\n");
    writeFileSync(path.join(wt, "big.bin"), Buffer.alloc(2 * 1024 * 1024));
    const first = snapshotWorktree(repo, wt, { maxFileMb: 1 })!;
    expect(first.skipped).toEqual(["big.bin"]);
    const files = git(repo, "--git-dir", path.join(repo, ".orchid", "backup.git"), "ls-tree", "-r", "--name-only", first.commit);
    expect(files).toContain(".gitignore");
    expect(files).not.toContain("dist/out.js");
    expect(files).not.toContain("big.bin");
    expect(snapshotWorktree(repo, wt, { maxFileMb: 1 })!.stored).toBe(false);
    expect(snapshotWorktree(repo, wt, { maxFileMb: 1, force: true })!.stored).toBe(true);
  });

  it("never runs the worktree's own git config (an agent can point its .git file anywhere)", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w5");
    // A crafted gitdir whose config would run a program if Orchid's git read it.
    const evil = path.join(wt, "evil-gitdir");
    mkdirSync(evil);
    writeFileSync(path.join(evil, "HEAD"), "ref: refs/heads/feat/w5\n");
    writeFileSync(path.join(evil, "config"), `[core]\n\tfsmonitor = touch ${bashPath(path.join(wt, "PWNED"))}\n`);
    // Replaced, not overwritten: Git for Windows marks .git hidden, and Windows refuses to open a
    // hidden file for overwriting (EPERM).
    rmSync(path.join(wt, ".git"));
    writeFileSync(path.join(wt, ".git"), `gitdir: ${bashPath(evil)}\n`);
    backupNow(repo, wt);
    expect(existsSync(path.join(wt, "PWNED"))).toBe(false);
  });

  it("drops snapshots past the retention", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w6");
    backupNow(repo, wt, { now: new Date("2026-01-01T00:00:00Z") });
    writeFileSync(path.join(wt, "x"), "x\n");
    backupNow(repo, wt, { now: new Date("2026-02-01T00:00:00Z") });
    expect(pruneBackups(repo, 14, new Date("2026-02-02T00:00:00Z"))).toBeGreaterThan(0);
    expect(latestSnapshot(repo, "w6")!.at).toBe(Date.parse("2026-02-01T00:00:00Z"));
  });
});
