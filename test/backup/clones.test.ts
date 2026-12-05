import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backupNow, latestSnapshot, restoreFiles, restoreRef, savedTips, worktreeKey } from "../../src/backup/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { before } from "../../src/supervisor/sandboxing.js";
import { git, tempDir, tempRepo } from "../helpers.js";

const agentGit = (place: string, ...args: string[]) => git(place, "-c", "user.name=a", "-c", "user.email=a@x", ...args);

describe("snapshots of agents' clones", () => {
  it("keeps an amended commit of a clone after its reflog is expired, and puts its branch back without running the clone's hooks", () => {
    const root = tempRepo();
    const place = path.join(worktreesRoot(root), "s1");
    addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
    writeFileSync(path.join(place, "a.txt"), "one\n");
    agentGit(place, "add", "a.txt");
    agentGit(place, "commit", "-qm", "original");
    const original = agentGit(place, "rev-parse", "HEAD").trim();
    backupNow(root, place);
    agentGit(place, "commit", "-q", "--amend", "-m", "rewritten");
    agentGit(place, "reflog", "expire", "--expire=now", "--all");
    agentGit(place, "gc", "-q", "--prune=now");
    const proof = path.join(tempDir(), "ran");
    for (const h of ["pre-receive", "post-receive", "reference-transaction", "post-update"]) writeFileSync(path.join(place, ".git", "hooks", h), `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    const tips = savedTips(root, `refs/places/${worktreeKey(place)}/heads/orchid/s1`);
    expect(tips.map((t) => t.commit)).toContain(original);
    restoreRef(root, `refs/places/${worktreeKey(place)}/heads/orchid/s1`, original);
    expect(git(place, "-c", "core.hooksPath=/dev/null", "rev-parse", "refs/heads/orchid/s1").trim()).toBe(original);
    expect(existsSync(proof)).toBe(false);
  });

  it("one agent deleting another's place loses nothing: every place is snapshotted before each command", () => {
    const root = tempRepo();
    const a = path.join(worktreesRoot(root), "a");
    const b = path.join(worktreesRoot(root), "b");
    addStreamWorktree(root, "a", "orchid/a", "HEAD");
    addStreamWorktree(root, "b", "orchid/b", "HEAD");
    writeFileSync(path.join(b, "draft.md"), "b's only copy\n");
    // Agent a is about to run a command (say node -e that removes b's folder).
    before(root, a, DEFAULT_CONFIG, (err) => {
      throw err;
    });
    rmSync(b, { recursive: true, force: true });
    restoreFiles(root, latestSnapshot(root, worktreeKey(b))!.commit, b);
    expect(readFileSync(path.join(b, "draft.md"), "utf8")).toBe("b's only copy\n");
  });
});
