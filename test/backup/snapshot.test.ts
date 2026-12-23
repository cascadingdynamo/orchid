import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { backupDir, backupNow, failureCategory, forgetGitCaches, refuseEmptySnapshot, WRITE_TREE_RETRIES, currentTips, latestSnapshot, latestSnapshots, pruneBackups, restoreFiles, restoreRef, savedTips, saveTips, snapshotChanges, snapshotWorktree, worktreeKey } from "../../src/backup/index.js";
import { addStreamWorktree } from "../../src/git/admin.js";
import { knownIdentityOf } from "../same-file.js";
import { addWorktree, bashPath, git, repoWithoutGitignore, tempDir, tempRepo, writeGitFile, rootLedger } from "../helpers.js";

describe("worktree snapshots (the layer that does not depend on reading the command)", () => {
  it("brings back an uncommitted file deleted by node -e, which no command check can see", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w1");
    writeFileSync(path.join(wt, "work.ts"), "uncommitted work\n");
    const before = backupNow(rootLedger(repo), repo, wt)!;
    expect(before.stored).toBe(true);
    // The agent deletes it in a way only running it would show.
    execFileSync(process.execPath, ["-e", `require("fs").rmSync(${JSON.stringify(path.join(wt, "work.ts"))})`]);
    expect(existsSync(path.join(wt, "work.ts"))).toBe(false);
    restoreFiles(rootLedger(repo), repo, latestSnapshot(repo, worktreeKey(wt))!.commit, wt);
    expect(readFileSync(path.join(wt, "work.ts"), "utf8")).toBe("uncommitted work\n");
  });

  it("in an agent's clone, a commit no branch holds is the one its files are read against", () => {
    const repo = tempRepo();
    const clone = addStreamWorktree(repo, "s1", "feat/s1", "refs/heads/main");
    git(clone, "checkout", "-q", "--detach");
    writeFileSync(path.join(clone, "a.txt"), "one\n");
    git(clone, "add", "a.txt");
    git(clone, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "detached");
    writeFileSync(path.join(clone, "b.txt"), "unsaved\n");
    const taken = backupNow(rootLedger(repo), repo, clone)!;
    expect(latestSnapshots(repo).get(worktreeKey(clone))!.parent).toBe(git(clone, "rev-parse", "HEAD"));
    expect(snapshotChanges(repo, taken.commit)).toMatchObject([{ path: "b.txt", status: "A" }]);
    // Looked at again, nothing is stored.
    expect(backupNow(rootLedger(repo), repo, clone)!.stored).toBe(false);
  });

  it("no git maintenance runs behind a fetch into backup.git, where it would take away the folder a snapshot writes to", () => {
    const repo = tempRepo();
    const home = tempDir();
    const trace = path.join(home, "trace");
    writeFileSync(trace, "");
    writeFileSync(path.join(home, ".gitconfig"), `[trace2]\n\teventTarget = ${trace.replaceAll("\\", "/")}\n[maintenance]\n\tauto = true\n`);
    vi.stubEnv("HOME", home);
    try {
      saveTips(rootLedger(repo), repo);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readFileSync(trace, "utf8")).toContain('"fetch"');
    expect(readFileSync(trace, "utf8")).not.toContain('"maintenance"');
  });

  it("a HEAD that names a file's content, not a commit, still gets its snapshot", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    writeFileSync(path.join(repo, ".git", "HEAD"), `${git(repo, "hash-object", "-w", "a.txt")}\n`);
    expect(snapshotChanges(repo, backupNow(rootLedger(repo), repo, repo)!.commit)).toContainEqual(expect.objectContaining({ path: "a.txt", status: "A" }));
  });

  it("keeps an amended commit after the reflog is expired, and puts the branch back", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w2");
    writeFileSync(path.join(wt, "a.txt"), "one\n");
    git(wt, "add", "a.txt");
    git(wt, "commit", "-qm", "original");
    const original = git(wt, "rev-parse", "HEAD");
    backupNow(rootLedger(repo), repo, wt);
    git(wt, "commit", "-q", "--amend", "-m", "rewritten");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    expect(() => git(repo, "cat-file", "-e", original)).toThrow();
    const tips = savedTips(repo, "refs/heads/feat/w2");
    expect(tips.map((t) => t.commit)).toContain(original);
    restoreRef(rootLedger(repo), repo, "refs/heads/feat/w2-restored", original);
    expect(git(repo, "log", "-1", "--format=%s", "feat/w2-restored")).toBe("original");
  });

  it("brings files back into a worktree folder that was deleted whole", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w3");
    writeFileSync(path.join(wt, "keep.md"), "keep\n");
    backupNow(rootLedger(repo), repo, wt);
    rmSync(wt, { recursive: true, force: true });
    restoreFiles(rootLedger(repo), repo, latestSnapshot(repo, "w3")!.commit, wt);
    expect(readFileSync(path.join(wt, "keep.md"), "utf8")).toBe("keep\n");
  });

  it("never stores Orchid's own folder, even when the project's .gitignore does not name it, and settles (#457)", () => {
    // The main checkout, as restricted mode snapshots it: backup.git and the live ledger sit inside it.
    const repo = repoWithoutGitignore();
    const ledger = rootLedger(repo);
    writeFileSync(path.join(repo, "work.md"), "uncommitted work\n");
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    writeFileSync(path.join(repo, ".orchid", "plans", "t1.md"), "a plan\n");
    const bg = ["--git-dir", backupDir(repo)];
    const first = backupNow(ledger, repo, repo, { now: new Date("2026-12-09T10:00:00Z") })!;
    expect(first.stored).toBe(true);
    const files = git(repo, ...bg, "ls-tree", "-r", "--name-only", first.commit).split("\n");
    expect(files.sort()).toEqual(["README.md", "work.md"]);
    // The first pass wrote objects, an index and ledger pages under .orchid/: none of them is new work.
    expect(existsSync(path.join(repo, ".orchid", "orchid.db"))).toBe(true);
    const objects = git(repo, ...bg, "count-objects", "-v");
    const second = backupNow(ledger, repo, repo, { now: new Date("2026-12-09T10:00:05Z") })!;
    expect(second.stored).toBe(false);
    expect(second.tree).toBe(first.tree);
    expect(git(repo, ...bg, "count-objects", "-v")).toBe(objects);
  });

  it("mends a backup.git and an index from before #457 that hold Orchid's own folder", () => {
    const repo = repoWithoutGitignore();
    const ledger = rootLedger(repo);
    backupNow(ledger, repo, repo, { now: new Date("2026-12-09T10:00:00Z") });
    // backup.git as an older Orchid made it: git's template info/exclude, with no line for .orchid/.
    const exclude = path.join(backupDir(repo), "info", "exclude");
    writeFileSync(exclude, "# git ls-files --others --exclude-from=.git/info/exclude\n# Lines that start with '#' are comments.\n");
    // The index as an older Orchid left it: the ledger and a plan in it, as tracked entries.
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    writeFileSync(path.join(repo, ".orchid", "plans", "t1.md"), "a plan\n");
    const index = path.join(backupDir(repo), "orchid-index", worktreeKey(repo));
    execFileSync("git", ["--git-dir", backupDir(repo), "--work-tree", repo, "add", "-f", "--", ".orchid/plans/t1.md", ".orchid/orchid.db"], { env: { ...process.env, GIT_INDEX_FILE: index } });
    forgetGitCaches();
    writeFileSync(path.join(repo, "work.md"), "uncommitted work\n");
    const snap = backupNow(ledger, repo, repo, { now: new Date("2026-12-09T10:00:05Z") })!;
    expect(git(repo, "--git-dir", backupDir(repo), "ls-tree", "-r", "--name-only", snap.commit).split("\n").sort()).toEqual(["README.md", "work.md"]);
    expect(readFileSync(exclude, "utf8")).toBe("/.orchid/\n");
  });

  it("leaves Orchid's own folder out even when the project's .gitignore re-includes it (#457)", () => {
    const repo = repoWithoutGitignore();
    writeFileSync(path.join(repo, ".gitignore"), "!.orchid/\n");
    const snap = backupNow(rootLedger(repo), repo, repo, { now: new Date("2026-12-09T10:00:00Z") })!;
    expect(git(repo, "--git-dir", backupDir(repo), "ls-tree", "-r", "--name-only", snap.commit).split("\n").sort()).toEqual([".gitignore", "README.md"]);
  });

  it("never writes Orchid's own folder back from a snapshot made before #457", () => {
    const repo = repoWithoutGitignore();
    const ledger = rootLedger(repo);
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    writeFileSync(path.join(repo, ".orchid", "plans", "x.md"), "the live plan\n");
    backupNow(ledger, repo, repo, { now: new Date("2026-12-09T10:00:00Z") });
    // A snapshot an older Orchid stored: the project's file, a stale ledger and a stale plan.
    const old = path.join(tempDir(), "old");
    mkdirSync(path.join(old, ".orchid", "plans"), { recursive: true });
    writeFileSync(path.join(old, "README.md"), "old readme\n");
    writeFileSync(path.join(old, ".orchid", "orchid.db"), "a torn ledger\n");
    writeFileSync(path.join(old, ".orchid", "plans", "x.md"), "an old plan\n");
    const bg = ["--git-dir", backupDir(repo)];
    const env = { ...process.env, GIT_INDEX_FILE: path.join(old, "..", "old-index") };
    execFileSync("git", [...bg, "--work-tree", old, "add", "-f", "-A"], { env });
    const tree = execFileSync("git", [...bg, "write-tree"], { env, encoding: "utf8" }).trim();
    const commit = git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", ...bg, "commit-tree", tree, "-m", "before #457");
    expect(git(repo, ...bg, "ls-tree", "-r", "--name-only", commit).split("\n")).toContain(".orchid/orchid.db");
    const db = readFileSync(path.join(repo, ".orchid", "orchid.db"));
    expect(restoreFiles(ledger, repo, commit, repo)).toBe(1);
    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe("old readme\n");
    expect(readFileSync(path.join(repo, ".orchid", "orchid.db")).equals(db)).toBe(true);
    expect(readFileSync(path.join(repo, ".orchid", "plans", "x.md"), "utf8")).toBe("the live plan\n");
  });

  it("skips a snapshot whose tree did not change, leaves ignored and oversized files out, and names them", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w4");
    writeFileSync(path.join(wt, ".gitignore"), "dist/\n");
    mkdirSync(path.join(wt, "dist"));
    writeFileSync(path.join(wt, "dist", "out.js"), "built\n");
    writeFileSync(path.join(wt, "big.bin"), Buffer.alloc(2 * 1024 * 1024));
    const first = snapshotWorktree(rootLedger(repo), repo, wt, { maxFileMb: 1 })!;
    expect(first.skipped).toEqual(["big.bin"]);
    const files = git(repo, "--git-dir", path.join(repo, ".orchid", "backup.git"), "ls-tree", "-r", "--name-only", first.commit);
    expect(files).toContain(".gitignore");
    expect(files).not.toContain("dist/out.js");
    expect(files).not.toContain("big.bin");
    expect(snapshotWorktree(rootLedger(repo), repo, wt, { maxFileMb: 1 })!.stored).toBe(false);
    expect(snapshotWorktree(rootLedger(repo), repo, wt, { maxFileMb: 1, force: true })!.stored).toBe(true);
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
    writeGitFile(path.join(wt, ".git"), `gitdir: ${bashPath(evil)}\n`);
    backupNow(rootLedger(repo), repo, wt);
    expect(existsSync(path.join(wt, "PWNED"))).toBe(false);
  });

  it("drops snapshots past the retention", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w6");
    backupNow(rootLedger(repo), repo, wt, { now: new Date("2026-01-01T00:00:00Z") });
    writeFileSync(path.join(wt, "x"), "x\n");
    backupNow(rootLedger(repo), repo, wt, { now: new Date("2026-02-01T00:00:00Z") });
    expect(pruneBackups(rootLedger(repo), repo, 14, new Date("2026-02-02T00:00:00Z"))).toBeGreaterThan(0);
    expect(latestSnapshot(repo, "w6")!.at).toBe(Date.parse("2026-02-01T00:00:00Z"));
  });

  // The caches that spare git (#284, #193) must never hide a change.
  it("sees every change through its caches: a moved branch, a new tag, an edited file, a touch-only rewrite", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w7");
    writeFileSync(path.join(wt, "a.txt"), "one\n");
    const first = backupNow(rootLedger(repo), repo, wt)!;
    expect(first.stored).toBe(true);
    // Unchanged: nothing stored, the same snapshot named.
    expect(backupNow(rootLedger(repo), repo, wt)!).toMatchObject({ stored: false, ref: first.ref });
    // A commit moves the branch: its new tip is saved, and the next snapshot has it as parent.
    git(wt, "add", "a.txt");
    git(wt, "commit", "-qm", "a");
    const moved = git(wt, "rev-parse", "HEAD");
    backupNow(rootLedger(repo), repo, wt, { now: new Date(Date.now() + 2000) });
    expect(savedTips(repo, "refs/heads/feat/w7").map((t) => t.commit)).toContain(moved);
    git(repo, "tag", "v1", moved);
    backupNow(rootLedger(repo), repo, wt, { now: new Date(Date.now() + 4000) });
    expect(savedTips(repo, "refs/tags/v1").map((t) => t.commit)).toEqual([moved]);
    // An edit of the same size is a new tree.
    writeFileSync(path.join(wt, "a.txt"), "two\n");
    const edited = backupNow(rootLedger(repo), repo, wt, { now: new Date(Date.now() + 6000) })!;
    expect(edited.stored).toBe(true);
    // Only a.txt: a tracked file core.autocrlf converted on checkout (Windows) is not a change (#320).
    expect(snapshotChanges(repo, edited.commit)).toMatchObject([{ path: "a.txt", status: "M" }]);
    // Rewritten with the same bytes: the same tree, nothing stored.
    writeFileSync(path.join(wt, "a.txt"), "two\n");
    expect(backupNow(rootLedger(repo), repo, wt, { now: new Date(Date.now() + 8000) })!.stored).toBe(false);
  });

  // Git trusts an index entry whose stat matches the file, except a racily clean one: an entry whose
  // mtime is not older than the index file's own is checked by content. A copy of the snapshot index
  // made later (the scratch git folder of #537) must keep that, or a same-size edit made in the second
  // the index was written is never seen and never backed up.
  it("sees a same-size edit made in the second the snapshot index was written (racy git)", () => {
    const sec = (ms: number) => Math.floor(ms / 1000);
    const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    for (let attempt = 0; ; attempt++) {
      const repo = tempRepo();
      const wt = addWorktree(repo, `racy${attempt}`);
      const file = path.join(wt, "a.txt");
      const index = path.join(backupDir(repo), "orchid-index", `racy${attempt}`);
      backupNow(rootLedger(repo), repo, wt);
      // Just past the top of a second (the file system's clock runs a tick behind Date.now()), so the
      // write, the snapshot and the edit share it.
      pause(1050 - (Date.now() % 1000));
      writeFileSync(file, "one\n");
      const one = statSync(file);
      const first = backupNow(rootLedger(repo), repo, wt)!;
      writeFileSync(file, "two\n");
      const s = statSync(file);
      const stamps = [one.ctimeMs, one.mtimeMs, s.ctimeMs, s.mtimeMs, statSync(index).mtimeMs].map(sec);
      const sameSecond = new Set(stamps).size === 1 && first.stored;
      if (!sameSecond) {
        // A slow machine took more than a second: try again (the edit was not racy, so proves nothing).
        if (attempt < 8) continue;
        throw new Error("could not make a write, a snapshot and an edit in one second");
      }
      // The next snapshot runs a second later: the index's entry for a.txt matches the edited file's stat.
      pause(1100 - (Date.now() % 1000));
      const edited = backupNow(rootLedger(repo), repo, wt)!;
      expect(edited.stored).toBe(true);
      expect(git(repo, "--git-dir", backupDir(repo), "show", `${edited.commit}:a.txt`)).toBe("two");
      return;
    }
  });

  it("takes the next name for a second snapshot in the same second, and finds it as the latest", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w8");
    const now = new Date("2026-03-01T00:00:00Z");
    const one = snapshotWorktree(rootLedger(repo), repo, wt, { now, force: true })!;
    const two = snapshotWorktree(rootLedger(repo), repo, wt, { now, force: true })!;
    expect(one.ref).toBe("refs/snapshots/w8/20260301T000000Z");
    expect(two.ref).toBe("refs/snapshots/w8/20260301T000000Z-2");
    expect(latestSnapshot(repo, "w8")!.ref).toBe(two.ref);
    expect(latestSnapshots(repo).get("w8")!.ref).toBe(two.ref);
  });

  it("lists what a snapshot holds against its HEAD, and everything as new when it has none", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w9");
    writeFileSync(path.join(wt, "new.md"), "n\n");
    rmSync(path.join(wt, "README.md"));
    const snap = backupNow(rootLedger(repo), repo, wt)!;
    expect(snapshotChanges(repo, snap.commit).sort((a, b) => (a.path < b.path ? -1 : 1))).toMatchObject([
      { path: "README.md", status: "D" },
      { path: "new.md", status: "A" },
    ]);
    const orphan = git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "--git-dir", path.join(repo, ".orchid", "backup.git"), "commit-tree", snap.tree, "-m", "no parent");
    expect(snapshotChanges(repo, orphan).sort((a, b) => (a.path < b.path ? -1 : 1))).toMatchObject([
      { path: ".gitignore", status: "A" },
      { path: "new.md", status: "A" },
    ]);
  });

  it("counts a change of line ends alone as no change, and a binary file's or a mode's as one (#320)", () => {
    const repo = tempRepo();
    const w = addWorktree(repo, "w13");
    writeFileSync(path.join(w, "bin.dat"), Buffer.from([0, 1, 10, 122, 10]));
    writeFileSync(path.join(w, "edit.txt"), "x\n");
    writeFileSync(path.join(w, "mixed.txt"), "m\nn\n");
    git(w, "add", ".");
    git(w, "-c", "core.autocrlf=false", "commit", "-qm", "files");
    writeFileSync(path.join(w, "README.md"), "test\r\n");
    writeFileSync(path.join(w, "bin.dat"), Buffer.from([0, 1, 13, 10, 122, 13, 10]));
    writeFileSync(path.join(w, "edit.txt"), "y\r\n");
    writeFileSync(path.join(w, "mixed.txt"), "m\r\nn2\r\n");
    const snap = backupNow(rootLedger(repo), repo, w)!;
    // What is stored is the bytes on disk, CRs and all.
    expect(execFileSync("git", ["--git-dir", backupDir(repo), "cat-file", "-p", `${snap.commit}:README.md`], { encoding: "utf8" })).toBe("test\r\n");
    expect(snapshotChanges(repo, snap.commit).sort((a, b) => (a.path < b.path ? -1 : 1))).toMatchObject([
      { path: "bin.dat", status: "M" },
      { path: "edit.txt", status: "M" },
      { path: "mixed.txt", status: "M" },
    ]);
    // A mode change with line ends changed too is still a change (no executable bit on Windows).
    if (process.platform === "win32") return;
    chmodSync(path.join(w, "README.md"), 0o755);
    const moded = backupNow(rootLedger(repo), repo, w, { now: new Date(Date.now() + 2000) })!;
    expect(snapshotChanges(repo, moded.commit).filter((c) => c.path === "README.md")).toMatchObject([{ path: "README.md", status: "M" }]);
  });

  it("snapshots again after a prune deleted every object the worktree's snapshot index named", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w10");
    writeFileSync(path.join(wt, "x"), "x\n");
    backupNow(rootLedger(repo), repo, wt, { now: new Date("2026-01-01T00:00:00Z") });
    expect(pruneBackups(rootLedger(repo), repo, 14, new Date("2026-02-01T00:00:00Z"))).toBeGreaterThan(0);
    const again = backupNow(rootLedger(repo), repo, wt, { now: new Date("2026-02-01T00:00:00Z") })!;
    expect(again.stored).toBe(true);
    restoreFiles(rootLedger(repo), repo, again.commit, path.join(path.dirname(repo), "w10-restored"));
    expect(readFileSync(path.join(path.dirname(repo), "w10-restored", "x"), "utf8")).toBe("x\n");
  });

  // Racily clean entries (a file's mtime in the index's own second, or later) make `add` rewrite
  // the index on every run (seen on git 2.56); an unchanged worktree must leave it alone, so the
  // cached tree holds.
  it("leaves an unchanged worktree's snapshot index alone, even with racily clean files", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w11");
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    const future = new Date(Date.now() + 60_000);
    utimesSync(path.join(wt, "a.txt"), future, future);
    snapshotWorktree(rootLedger(repo), repo, wt);
    snapshotWorktree(rootLedger(repo), repo, wt);
    const index = path.join(backupDir(repo), "orchid-index", "w11");
    const before = statSync(index, { bigint: true });
    expect(snapshotWorktree(rootLedger(repo), repo, wt)!.stored).toBe(false);
    const after = statSync(index, { bigint: true });
    expect([knownIdentityOf(after, index), after.mtimeNs, after.size]).toEqual([knownIdentityOf(before, index), before.mtimeNs, before.size]);
    // A change is still seen.
    writeFileSync(path.join(wt, "a.txt"), "b\n");
    utimesSync(path.join(wt, "a.txt"), future, future);
    expect(snapshotWorktree(rootLedger(repo), repo, wt)!.stored).toBe(true);
  });

  // Another process's `add` between write-tree and the cache's stamp must not tie the new index to
  // the old tree (#312 review): the next snapshot would then hide the change.
  it.skipIf(process.platform === "win32")("stores a change written into the index while write-tree ran", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w12");
    // Files older than the index, so no racily clean entry makes `add` rewrite it by chance.
    const backdate = (s: number) => ["README.md", "work.txt"].forEach((f) => utimesSync(path.join(wt, f), new Date(Date.now() - s * 1000), new Date(Date.now() - s * 1000)));
    writeFileSync(path.join(wt, "work.txt"), "original\n");
    backdate(120);
    snapshotWorktree(rootLedger(repo), repo, wt);
    writeFileSync(path.join(wt, "work.txt"), "edit one\n");
    backdate(90);
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = tempDir();
    const trigger = path.join(bin, "trigger");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
case " $* " in *" write-tree"*) if [ -f "${trigger}" ]; then rm -f "${trigger}"; "${realGit}" "$@"; rc=$?; echo "changed by agent" > "${wt}/work.txt"; touch -d "@$(( $(date +%s) - 30 ))" "${wt}/work.txt"; "${realGit}" --work-tree="${wt}" -C "${wt}" add -A -- . ':(exclude).git'; exit $rc; fi;; esac
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(trigger, "");
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved}`;
    try {
      snapshotWorktree(rootLedger(repo), repo, wt);
    } finally {
      process.env.PATH = saved;
    }
    expect(existsSync(trigger)).toBe(false);
    snapshotWorktree(rootLedger(repo), repo, wt);
    const latest = latestSnapshot(repo, "w12")!;
    expect(git(repo, "--git-dir", backupDir(repo), "show", `${latest.commit}:work.txt`)).toBe("changed by agent");
  });

  // The tips listing is cached against the ref files; for a repository whose .git is a file (a
  // separate git dir, a linked worktree) those are found through it, or nothing is cached.
  it("sees new tips of a repository whose .git is a file: a separate git dir and a linked worktree", () => {
    const base = tempDir();
    const sep = path.join(base, "proj");
    git(base, "init", "-q", "-b", "main", "--separate-git-dir", path.join(base, "sep.git"), sep);
    const commit = (dir: string, m: string) => git(dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", m);
    commit(sep, "one");
    expect(Object.keys(currentTips(sep))).toEqual(["refs/heads/main"]);
    commit(sep, "two");
    git(sep, "branch", "newbranch");
    expect(currentTips(sep)).toEqual({ "refs/heads/main": git(sep, "rev-parse", "HEAD"), "refs/heads/newbranch": git(sep, "rev-parse", "HEAD") });
    // A linked worktree as the root: its refs live in the main repository's git folder.
    const repo = tempRepo();
    const linked = addWorktree(repo, "w13");
    const first = currentTips(linked);
    expect(first["refs/heads/feat/w13"]).toBeDefined();
    git(repo, "branch", "made-in-main");
    commit(linked, "moved");
    expect(currentTips(linked)).toMatchObject({ "refs/heads/made-in-main": git(repo, "rev-parse", "main"), "refs/heads/feat/w13": git(linked, "rev-parse", "HEAD") });
  });

  // orchid-tips.json says which tips backup.git holds; a prune that drops them must drop that too.
  it("saves a tip again after a prune dropped its old save, so a branch deleted later can be restored", () => {
    const repo = tempRepo();
    const tip = git(repo, "rev-parse", "main");
    expect(saveTips(rootLedger(repo), repo, new Date("2026-11-01T00:00:00Z"))).toBeGreaterThan(0);
    expect(pruneBackups(rootLedger(repo), repo, 14, new Date("2026-12-08T00:00:00Z"))).toBeGreaterThan(0);
    expect(savedTips(repo, "refs/heads/main")).toEqual([]);
    expect(saveTips(rootLedger(repo), repo, new Date("2026-12-08T00:00:00Z"))).toBeGreaterThan(0);
    expect(savedTips(repo, "refs/heads/main").map((t) => t.commit)).toEqual([tip]);
    // Unchanged since: nothing saved again.
    expect(saveTips(rootLedger(repo), repo, new Date("2026-12-08T00:01:00Z"))).toBe(0);
  });

  // #324, #369: saveTips (the daemon, each hook process, orchid undo) and pruneBackups (the
  // daemon) each read, change and write orchid-tips.json; interleaved, a pruned tip's record came
  // back. Both run under backup.git's lease in the project's ledger, held here by another process
  // for a moment.
  it("saves tips, prunes, snapshots and restores only under backup.git's lease, waiting for another process that holds it", () => {
    const repo = tempRepo();
    const ledger = rootLedger(repo);
    saveTips(ledger, repo, new Date("2026-11-01T00:00:00Z"));
    const db = path.join(repo, ".orchid", "orchid.db");
    const holdFor = (ms: number) => {
      // Another process takes the lease row, naming itself (live), and gives it back after `ms`.
      const script = `const { DatabaseSync } = require("node:sqlite"); const os = require("node:os"); const db = new DatabaseSync(${JSON.stringify(db)}); db.exec("PRAGMA busy_timeout = 5000"); db.prepare("INSERT INTO kv (key, value) VALUES ('lease:backup', ?)").run(JSON.stringify({ pid: process.pid, host: os.hostname(), start: "", token: "ab12" })); setTimeout(() => { db.prepare("DELETE FROM kv WHERE key = 'lease:backup'").run(); db.close(); }, ${ms});`;
      spawn(process.execPath, ["-e", script], { stdio: "ignore" });
      const until = Date.now() + 10_000;
      while (ledger.getSetting("lease:backup") === undefined && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      expect(ledger.getSetting("lease:backup")).toBeDefined();
      return Date.now();
    };
    git(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "moved");
    let held = holdFor(400);
    expect(saveTips(ledger, repo, new Date("2026-12-08T00:00:00Z"))).toBeGreaterThan(0);
    expect(Date.now() - held).toBeGreaterThanOrEqual(300);
    held = holdFor(400);
    expect(pruneBackups(ledger, repo, 14, new Date("2026-12-08T00:00:00Z"))).toBeGreaterThan(0);
    expect(Date.now() - held).toBeGreaterThanOrEqual(300);
    // #368: a snapshot and a restore are under it too (the prune's gc must never run inside either).
    const wt = addWorktree(repo, "w-lease");
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    held = holdFor(400);
    const snap = snapshotWorktree(ledger, repo, wt)!;
    expect(Date.now() - held).toBeGreaterThanOrEqual(300);
    held = holdFor(400);
    expect(restoreFiles(ledger, repo, snap.commit, wt)).toBeGreaterThan(0);
    expect(Date.now() - held).toBeGreaterThanOrEqual(300);
    expect(ledger.getSetting("lease:backup")).toBeUndefined();
    // The record names only what backup.git still holds.
    const record = JSON.parse(readFileSync(path.join(backupDir(repo), "orchid-tips.json"), "utf8")) as Record<string, { saved: string }>;
    for (const { saved } of Object.values(record)) expect(git(repo, "--git-dir", backupDir(repo), "for-each-ref", saved)).not.toBe("");
  });

  // The index is only a stat cache: one naming an object backup.git lost is made again from the
  // files. Any other failure is not mended by that, and must not rehash every file on every command.
  it("makes the snapshot index again only when it names a missing object", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w13");
    const old = new Date(Date.now() - 120_000);
    writeFileSync(path.join(wt, "keep.txt"), "kept\n");
    utimesSync(path.join(wt, "keep.txt"), old, old);
    snapshotWorktree(rootLedger(repo), repo, wt);
    const index = path.join(backupDir(repo), "orchid-index", "w13");
    // The blob the index names goes (a failed snapshot's, say): the next one still works.
    const blob = git(repo, "--git-dir", backupDir(repo), "rev-parse", "HEAD:keep.txt".replace("HEAD", latestSnapshot(repo, "w13")!.commit));
    rmSync(path.join(backupDir(repo), "objects", blob.slice(0, 2), blob.slice(2)));
    writeFileSync(path.join(wt, "new.txt"), "new\n");
    const again = snapshotWorktree(rootLedger(repo), repo, wt)!;
    expect(again.stored).toBe(true);
    expect(git(repo, "--git-dir", backupDir(repo), "cat-file", "-t", blob)).toBe("blob");
    // A file git cannot read fails every time: the index stays as it was.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const locked = path.join(wt, "locked.txt");
    writeFileSync(locked, "secret\n", { mode: 0o000 });
    const before = statSync(index, { bigint: true });
    expect(() => snapshotWorktree(rootLedger(repo), repo, wt)).toThrow(/locked\.txt/);
    const after = statSync(index, { bigint: true });
    expect([knownIdentityOf(after, index), after.mtimeNs]).toEqual([knownIdentityOf(before, index), before.mtimeNs]);
  });

  // PR #283 review: the listing that decided `add` came from the broken index; after the index is
  // removed nothing read before may be reused.
  it("stores the files of an unchanged place whose snapshot objects went missing", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w14");
    const old = new Date(Date.now() - 120_000);
    writeFileSync(path.join(wt, "keep.txt"), "kept\n");
    for (const f of ["keep.txt", "README.md"]) if (existsSync(path.join(wt, f))) utimesSync(path.join(wt, f), old, old);
    const first = snapshotWorktree(rootLedger(repo), repo, wt)!;
    const bd = backupDir(repo);
    const blob = git(repo, "--git-dir", bd, "rev-parse", `${first.commit}:keep.txt`);
    for (const o of [blob, first.tree]) rmSync(path.join(bd, "objects", o.slice(0, 2), o.slice(2)));
    forgetGitCaches();
    const again = snapshotWorktree(rootLedger(repo), repo, wt)!;
    // The same files, so the same tree: the latest snapshot stands, and its lost objects are written again.
    expect(again.tree).toBe(first.tree);
    expect(git(repo, "--git-dir", bd, "cat-file", "-t", blob)).toBe("blob");
    expect(git(repo, "--git-dir", bd, "ls-tree", "-r", "--name-only", again.commit).split("\n")).toContain("keep.txt");
    expect(latestSnapshot(repo, "w14")!.commit).toBe(again.commit);
  });

  // Guard for the class "a snapshot that trusts a tree git only says it has" (#667): Apple Git 2.54's
  // write-tree prints a cached tree's id and exits 0 when that tree's object is gone. Upstream git
  // checks the object itself, so a `git` on PATH that answers the way Apple's does makes this fail
  // on any git when Orchid stops checking.
  it.skipIf(process.platform === "win32")("stores a place again when write-tree prints a tree backup.git no longer holds, as Apple Git 2.54 does", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w18");
    writeFileSync(path.join(wt, "keep.txt"), "kept\n");
    const first = snapshotWorktree(rootLedger(repo), repo, wt)!;
    const bd = backupDir(repo);
    const blob = git(repo, "--git-dir", bd, "rev-parse", `${first.commit}:keep.txt`);
    for (const o of [blob, first.tree]) rmSync(path.join(bd, "objects", o.slice(0, 2), o.slice(2)));
    forgetGitCaches();
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = tempDir();
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
case " $* " in *" --ignore-cache-tree"*) ;; *" write-tree"*) echo ${first.tree}; exit 0;; esac
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved}`;
    try {
      expect(snapshotWorktree(rootLedger(repo), repo, wt)!.tree).toBe(first.tree);
    } finally {
      process.env.PATH = saved;
    }
    // The lost objects are written again: the latest snapshot can be restored.
    expect(git(repo, "--git-dir", bd, "cat-file", "-t", first.tree)).toBe("tree");
    expect(git(repo, "--git-dir", bd, "cat-file", "-t", blob)).toBe("blob");
  });

  // Guard for the class "a snapshot index git cannot read is never made again" (#667 review): an
  // older Orchid under the owner's core.splitIndex left a split index whose shared half went with
  // its scratch folder, and every read of it (the gitlink check first) failed, snapshot after snapshot.
  it("makes a snapshot index git cannot read again: a split index whose shared half is gone, as an older Orchid left it under core.splitIndex", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w19");
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    snapshotWorktree(rootLedger(repo), repo, wt);
    const dir = path.join(backupDir(repo), "orchid-index");
    execFileSync("git", ["--git-dir", backupDir(repo), "update-index", "--split-index"], { env: { ...process.env, GIT_INDEX_FILE: path.join(dir, "w19") } });
    // git writes the shared half into its git folder: for Orchid's add, the scratch folder it then deleted.
    const shared = readdirSync(backupDir(repo)).filter((f) => f.startsWith("sharedindex."));
    expect(shared).toHaveLength(1);
    rmSync(path.join(backupDir(repo), shared[0]!));
    forgetGitCaches();
    writeFileSync(path.join(wt, "b.txt"), "b\n");
    const snap = snapshotWorktree(rootLedger(repo), repo, wt)!;
    expect(snap.stored).toBe(true);
    expect(git(repo, "--git-dir", backupDir(repo), "ls-tree", "--name-only", snap.commit).split("\n")).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    // A readable index again: the next snapshot of an unchanged place stores nothing new.
    expect(snapshotWorktree(rootLedger(repo), repo, wt)!.stored).toBe(false);
  });

  it("refuses an empty tree for a place that has files", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w15");
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    snapshotWorktree(rootLedger(repo), repo, wt);
    // An index that holds nothing while a.txt is there and not ignored: its tree must not be stored.
    const lost = path.join(backupDir(repo), "orchid-index", "lost");
    expect(() => refuseEmptySnapshot(repo, wt, { GIT_WORK_TREE: wt, GIT_INDEX_FILE: lost }, [], [])).toThrow(/came out empty/);
    expect(failureCategory(new Error("Orchid's snapshot of x came out empty, but 1 file is there; it was not stored."))).toBe("gate-refusal");
    // Nothing there to keep (only what is left out on purpose): not a refusal.
    const bare = addWorktree(repo, "w17");
    expect(() => refuseEmptySnapshot(repo, bare, { GIT_WORK_TREE: bare, GIT_INDEX_FILE: lost }, [".gitignore", "README.md"], [])).not.toThrow();
  });

  it("makes the index again after repeated write-tree failures that are not a missing object, and says so", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const repo = tempRepo();
    const wt = addWorktree(repo, "w16");
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    const first = snapshotWorktree(rootLedger(repo), repo, wt)!;
    const bd = backupDir(repo);
    const dir = path.join(bd, "objects", first.tree.slice(0, 2));
    const notes: string[] = [];
    rmSync(path.join(dir, first.tree.slice(2)));
    chmodSync(dir, 0o555);
    try {
      for (let i = 1; i <= WRITE_TREE_RETRIES; i++) {
        forgetGitCaches();
        expect(() => snapshotWorktree(rootLedger(repo), repo, wt, { onRebuild: (w) => notes.push(w) })).toThrow();
        expect(notes).toHaveLength(i < WRITE_TREE_RETRIES ? 0 : 1);
      }
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(notes[0]).toMatch(/made again/);
    expect(snapshotWorktree(rootLedger(repo), repo, wt)!.tree).toBe(first.tree);
  });
});
