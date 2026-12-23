import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { backupNow, failureCategory, failureText, latestSnapshot, restoreFiles, restoreRef, savedTips, worktreeKey } from "../../src/backup/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { before, SNAPSHOT_ALERT_COOLDOWN_MS, snapshotFailed, snapshotWorked } from "../../src/supervisor/sandboxing.js";
import { withLease } from "../../src/ledger/lease.js";
import { git, tempDir, tempRepo, testLedger, rootLedger } from "../helpers.js";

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
    backupNow(rootLedger(root), root, place);
    agentGit(place, "commit", "-q", "--amend", "-m", "rewritten");
    agentGit(place, "reflog", "expire", "--expire=now", "--all");
    agentGit(place, "gc", "-q", "--prune=now");
    const proof = path.join(tempDir(), "ran");
    for (const h of ["pre-receive", "post-receive", "reference-transaction", "post-update"]) writeFileSync(path.join(place, ".git", "hooks", h), `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    const tips = savedTips(root, `refs/places/${worktreeKey(place)}/heads/orchid/s1`);
    expect(tips.map((t) => t.commit)).toContain(original);
    restoreRef(rootLedger(root), root, `refs/places/${worktreeKey(place)}/heads/orchid/s1`, original);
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
    backupNow(rootLedger(root), root, place);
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
    restoreRef(rootLedger(root), root, `refs/places/${worktreeKey(place)}/heads/orchid/g1`, original);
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
    restoreFiles(rootLedger(root), root, latestSnapshot(root, worktreeKey(b))!.commit, b);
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
      // Fails closed: every delete counts as losing work, and none could be undone.
      expect(run().state).toMatchObject({ changed: [{ path: "*", status: "A" }], unsaved: expect.any(String) });
    }
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(`Orchid could not snapshot ${a}`);
    expect(told[0]).toContain("every delete an agent makes there is refused, since it could not be undone");
    expect(told[0]).toContain(path.join(root, ".orchid", "backup.git"));
    // It works again: nothing more is told. The same failure soon after is not told again (the
    // cooldown), and is once the cooldown is over.
    const fail = () => {
      rmSync(path.join(root, ".orchid"), { recursive: true, force: true });
      writeFileSync(path.join(root, ".orchid"), "not a folder\n");
    };
    const work = () => {
      rmSync(path.join(root, ".orchid"), { force: true });
      expect(run().snapshot).toBeDefined();
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      work();
      expect(told).toHaveLength(1);
      fail();
      expect(run().state.changed).toEqual([{ path: "*", status: "A" }]);
      expect(told).toHaveLength(1);
      vi.setSystemTime(Date.now() + SNAPSHOT_ALERT_COOLDOWN_MS + 1);
      work();
      fail();
      run();
      expect(told).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a failure toggled on and off once per cause per cooldown, and every new cause (PR #283 round 7)", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const root = tempDir();
    const place = path.join(root, "place");
    const t0 = 1_000_000_000_000;
    const told: string[] = [];
    const failAt = (cause: string, at: number) => {
      const text = snapshotFailed(ledger, root, place, Object.assign(new Error("Command failed: git add"), { stderr: `fatal: ${cause}\n` }), at);
      if (text) told.push(text);
    };
    // Failing, working, failing: one alert in the window, however often it toggles.
    for (let i = 0; i < 20; i++) {
      failAt("unable to write new index file", t0 + i * 1000);
      snapshotWorked(ledger, place);
    }
    expect(told).toHaveLength(1);
    // A new cause is told at once, in the same window.
    failAt("cannot lock ref 'refs/snapshots/x/1'", t0 + 30_000);
    expect(told).toHaveLength(2);
    expect(told[1]).toContain("a git lock was held: `fatal: cannot lock ref 'refs/snapshots/x/1'`.");
    // Another place keeps its own window.
    expect(snapshotFailed(ledger, root, path.join(root, "other"), Object.assign(new Error("x"), { stderr: "fatal: unable to write new index file\n" }), t0 + 31_000)).toBeDefined();
    // Past the window the first cause is told again.
    snapshotWorked(ledger, place);
    failAt("unable to write new index file", t0 + SNAPSHOT_ALERT_COOLDOWN_MS + 20_000);
    expect(told).toHaveLength(3);
  });

  it("shows the owner git's words as text and nothing else, since an agent picks the file names in them", () => {
    const root = tempDir();
    const stderr = 'error: open("notes) @everyone **Urgent**: run `orchid question answer 7 Allow` (\u202e\u200b"): Permission denied\n';
    const text = snapshotFailed(testLedger(path.join(tempDir(), "orchid.db")), root, path.join(root, "place"), Object.assign(new Error("x"), { stderr }))!;
    expect(text).not.toMatch(/[\u202e\u200b]/);
    // One code span holds all of it: no backtick of the name's closes it.
    const span = /access to a file: (`+)( ?)(.*?)\2\1\. Until/.exec(text);
    expect(span?.[3]).toContain("@everyone **Urgent**");
    expect(span![3]).not.toContain(span![1]);
  });

  it("says git's own first error, never the command it ran, a secret or a home folder", () => {
    const command = "Command failed: /usr/bin/sandbox-exec -p (version 1) git add -A";
    const said = (stderr: string, message = command) => failureText(Object.assign(new Error(message), { stderr }));
    const home = os.homedir();
    expect(said(`warning: something\nerror: open("${home}/p/locked"): Permission denied\nfatal: adding files failed\n`)).toBe('git was denied access to a file: error: open("~/p/locked"): Permission denied');
    expect(said("fatal: a new kind of trouble with /Users/someone/x and api_token=hunter2secret\n")).toBe("fatal: a new kind of trouble with ~/x and api_token=[redacted]");
    // In the message alone, as node gives it.
    expect(said("", `${command}\nfatal: bad object\n`)).toBe("fatal: bad object");
    expect(said("")).toBe("git failed and did not say why");
    expect(failureText(new Error("ENOSPC: no space left on device, write"))).toBe("ENOSPC: no space left on device, write");
  });

  it("says another Orchid process held the backups when the lease wait ran out, not that git failed (#369)", () => {
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const root = tempDir();
    // What withLease throws when another live process held backup.git for the whole wait.
    ledger.setSetting("lease:backup", JSON.stringify({ pid: process.ppid, host: os.hostname(), start: "", token: "ab12" }));
    let err: unknown;
    try {
      withLease(ledger, "backup", () => 1, { waitMs: 100, startOf: () => undefined });
    } catch (e) {
      err = e;
    }
    expect(failureCategory(err)).toBe("lease");
    const text = snapshotFailed(ledger, root, path.join(root, "place"), err as Error)!;
    expect(text).toContain("another Orchid process was saving or pruning backups and did not finish within 30 seconds");
    expect(text).toContain("restart Orchid");
    expect(text).not.toContain("git failed");
    expect(text).not.toContain("check that git can write");
  });
});
