import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backupNow, latestSnapshot, restoreFiles, restoreRef, savedTips, worktreeKey } from "../../src/backup/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { before } from "../../src/supervisor/sandboxing.js";
import { git, tempDir, tempRepo, testLedger } from "../helpers.js";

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

  it("a restore push runs no gc or maintenance program the clone's config names (PR #283 review)", () => {
    const root = tempRepo();
    const place = path.join(worktreesRoot(root), "g1");
    addStreamWorktree(root, "g1", "orchid/g1", "HEAD");
    writeFileSync(path.join(place, "a.txt"), "one\n");
    agentGit(place, "add", "a.txt");
    agentGit(place, "commit", "-qm", "original");
    const original = agentGit(place, "rev-parse", "HEAD").trim();
    backupNow(root, place);
    agentGit(place, "reset", "-q", "--hard", "HEAD~1");
    agentGit(place, "reflog", "expire", "--expire=now", "--all");
    agentGit(place, "gc", "-q", "--prune=now");
    const proof = path.join(tempDir(), "ran");
    const hook = path.join(tempDir(), "hook");
    writeFileSync(hook, `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    // As an agent could write it: every auto gc and maintenance on, each with a program to run.
    for (const [k, v] of [["gc.auto", "1"], ["gc.autoPackLimit", "1"], ["gc.autoDetach", "false"], ["gc.recentObjectsHook", hook], ["gc.pruneExpire", "now"], ["maintenance.auto", "true"], ["maintenance.autoDetach", "false"], ["maintenance.strategy", "gc"], ["maintenance.gc.enabled", "true"], ["maintenance.gc.auto", "1"], ["receive.autogc", "true"], ["receive.unpackLimit", "1"], ["transfer.unpackLimit", "1"], ["fetch.writeCommitGraph", "true"]]) git(place, "config", k!, v!);
    // An unreachable object, which a gc's recent-objects hook is asked about.
    const junk = path.join(tempDir(), "junk");
    writeFileSync(junk, "junk\n");
    git(place, "hash-object", "-w", junk);
    restoreRef(root, `refs/places/${worktreeKey(place)}/heads/orchid/g1`, original);
    expect(git(place, "-c", "core.hooksPath=/dev/null", "rev-parse", "refs/heads/orchid/g1").trim()).toBe(original);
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
    before(root, a, DEFAULT_CONFIG, testLedger(path.join(tempDir(), "orchid.db")), (text) => {
      throw new Error(text);
    });
    rmSync(b, { recursive: true, force: true });
    restoreFiles(root, latestSnapshot(root, worktreeKey(b))!.commit, b);
    expect(readFileSync(path.join(b, "draft.md"), "utf8")).toBe("b's only copy\n");
  });

  it("tells a failed snapshot once per place and cause, and again after one worked (PR #283 round 5)", () => {
    const root = tempRepo();
    const a = path.join(worktreesRoot(root), "a");
    addStreamWorktree(root, "a", "orchid/a", "HEAD");
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const told: string[] = [];
    const run = () => before(root, a, DEFAULT_CONFIG, ledger, (text) => told.push(text));
    // backup.git cannot be made: a file stands where its folder goes.
    rmSync(path.join(root, ".orchid"), { recursive: true, force: true });
    writeFileSync(path.join(root, ".orchid"), "not a folder\n");
    for (let i = 0; i < 3; i++) {
      // Fails closed: every delete asks.
      expect(run().state.changed).toEqual([{ path: "*", status: "A" }]);
    }
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(`Orchid could not snapshot ${a}`);
    expect(told[0]).toContain("every delete an agent makes there asks you first");
    expect(told[0]).toContain(path.join(root, ".orchid", "backup.git"));
    // It works again: nothing more is told, and a later failure is told again.
    rmSync(path.join(root, ".orchid"), { force: true });
    expect(run().snapshot).toBeDefined();
    expect(told).toHaveLength(1);
    rmSync(path.join(root, ".orchid"), { recursive: true, force: true });
    writeFileSync(path.join(root, ".orchid"), "not a folder\n");
    run();
    expect(told).toHaveLength(2);
  });
});
