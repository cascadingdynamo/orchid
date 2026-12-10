import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetStampCaches, joinStamps, resolveGitDirs, StampCache, stampEntries, stampPaths, stampRefs } from "../../src/fs/stamp-cache.js";
import { git, tempDir, tempRepo, writeGitFile } from "../helpers.js";

/**
 * Set a file's mtime `seconds` into the past. Its ctime is now (utimes changes it, and ordinary writes do not
 * set it back), so a test that wants a stamp trusted also moves the clock ahead (clockAhead).
 */
function age(file: string, seconds = 60): void {
  const t = new Date(Date.now() - seconds * 1000);
  utimesSync(file, t, t);
}

/** Move Date a minute ahead (it keeps running): what the test wrote is then old enough to trust. */
function clockAhead(): void {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now() + 60_000);
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Wait past the filesystem's timestamp tick (the kernel's coarse clock moves every 1 to 10 ms).
 * Real use needs no wait: a stamp is trusted only two seconds after its newest time; a test that
 * moves the clock ahead must make its writes land in different ticks itself.
 */
function nextTick(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}

describe("the stamp-validated cache (#317, caches that can return stale answers)", () => {
  it("keeps an answer only while the stamped files are unchanged", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "one");
    age(f);
    clockAhead();
    const cache = new StampCache<string>("test");
    let runs = 0;
    const read = () => cache.get("k", () => stampPaths([f]), () => (runs++, readFileSync(f, "utf8")));
    expect(read()).toBe("one");
    expect(read()).toBe("one");
    expect(runs).toBe(1);
    writeFileSync(f, "two");
    age(f, 30);
    expect(read()).toBe("two");
    expect(runs).toBe(2);
  });

  it("keeps nothing when the files changed while the answer was computed", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "one");
    age(f, 90);
    clockAhead();
    const cache = new StampCache<string>("test");
    // Another process writes between the read and the stamp after it.
    const racing = () => {
      const v = readFileSync(f, "utf8");
      writeFileSync(f, "two");
      age(f, 60);
      return v;
    };
    expect(cache.get("k", () => stampPaths([f]), racing)).toBe("one");
    expect(cache.size).toBe(0);
    expect(cache.get("k", () => stampPaths([f]), () => readFileSync(f, "utf8"))).toBe("two");
  });

  it("keeps an answer whose inputs one read names only when all of them were stamped around it, and learns the ones it was not (#437)", () => {
    const dir = tempDir();
    const main = path.join(dir, "main");
    const inc = path.join(dir, "inc");
    writeFileSync(main, "inc");
    writeFileSync(inc, "one");
    clockAhead();
    const cache = new StampCache<string>("test");
    let runs = 0;
    // A config file that names the file it includes: one read gives the answer and both inputs.
    const read = (during?: () => void) =>
      cache.getFound("k", [main], () => {
        runs++;
        const v = readFileSync(path.join(dir, readFileSync(main, "utf8")), "utf8");
        during?.();
        return { value: v, inputs: [main, inc] };
      });
    // The include was not stamped before the first read: read again with it stamped, then kept.
    expect(read()).toBe("one");
    expect(runs).toBe(2);
    expect(read()).toBe("one");
    expect(runs).toBe(2);
    // The include changes: read once (it is known now), and kept again.
    nextTick();
    writeFileSync(inc, "two-two");
    vi.setSystemTime(Date.now() + 60_000);
    expect(read()).toBe("two-two");
    expect(read()).toBe("two-two");
    expect(runs).toBe(3);
    // Written while it was read: answered, never kept.
    nextTick();
    writeFileSync(inc, "three");
    vi.setSystemTime(Date.now() + 60_000);
    expect(read(() => writeFileSync(inc, "four-four"))).toBe("three");
    vi.setSystemTime(Date.now() + 60_000);
    expect(read()).toBe("four-four");
    expect(runs).toBe(5);
    // Inputs that cannot be told: nothing kept.
    cache.forget();
    const blind = () => cache.getFound("b", [main], () => (runs++, { value: "x", inputs: undefined }));
    blind();
    blind();
    expect(runs).toBe(7);
  });

  it("keeps nothing while the newest mtime or ctime is within two seconds of now (coarse timestamps)", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "one");
    const cache = new StampCache<string>("test");
    cache.get("k", () => stampPaths([f]), () => "one");
    expect(cache.size).toBe(0);
    // An old mtime is not enough: utimes just changed the ctime.
    age(f, 3);
    cache.get("k", () => stampPaths([f]), () => "one");
    expect(cache.size).toBe(0);
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 3_000);
    cache.get("k", () => stampPaths([f]), () => "one");
    expect(cache.size).toBe(1);
  });

  it("sees a file rewritten to the same size with its old mtime put back (ctime, #324)", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "allow");
    age(f, 600);
    const mtime = statSync(f).mtime;
    clockAhead();
    const cache = new StampCache<string>("test");
    const read = () => cache.get("k", () => stampEntries([f]), () => readFileSync(f, "utf8"));
    expect(read()).toBe("allow");
    expect(cache.size).toBe(1);
    // Same size, same inode, mtime restored: only the ctime tells.
    nextTick();
    writeFileSync(f, "deny!");
    utimesSync(f, mtime, mtime);
    expect(read()).toBe("deny!");
  });

  it("stamps a folder's entries, not its files, and sees a path that appears", () => {
    const dir = tempDir();
    const missing = path.join(dir, "later");
    age(dir);
    nextTick();
    const empty = stampEntries([dir]).text;
    expect(stampEntries([missing]).text).toBe(`${missing}:-`);
    writeFileSync(path.join(dir, "a"), "x");
    const added = stampEntries([dir]).text;
    expect(added).not.toBe(empty);
    writeFileSync(path.join(dir, "a"), "a longer text");
    expect(stampEntries([dir]).text).toBe(added);
    mkdirSync(missing);
    expect(stampEntries([missing]).text).not.toMatch(/:-$/);
    nextTick();
    renameSync(path.join(dir, "a"), path.join(dir, "b"));
    expect(stampEntries([dir]).text).not.toBe(added);
  });

  it("joins stamps, with none when any input cannot be stamped", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "x");
    const one = stampEntries([f]);
    expect(joinStamps(one, one)!.text).toContain(one.text);
    expect(joinStamps(one, undefined)).toBeUndefined();
  });

  it("keeps nothing when there is no stamp, and forgets what it is told to", () => {
    const cache = new StampCache<number>("test");
    cache.get("a", () => undefined, () => 1);
    expect(cache.size).toBe(0);
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "x");
    age(f);
    clockAhead();
    cache.get("/x/a", () => stampPaths([f]), () => 1);
    cache.get("/y/b", () => stampPaths([f]), () => 2);
    cache.forget((k: string) => k.startsWith("/x/"));
    expect(cache.size).toBe(1);
    forgetStampCaches();
    expect(cache.size).toBe(0);
  });

  it("resolves the real git folders of a plain repository, a separate git dir and a linked worktree", () => {
    const real = (p: string) => realpathSync(p);
    const repo = tempRepo();
    expect(resolveGitDirs(repo)).toMatchObject({ gitdir: real(path.join(repo, ".git")), common: real(path.join(repo, ".git")) });
    const base = tempDir();
    const sep = path.join(base, "proj");
    const sepGit = path.join(base, "sep.git");
    git(base, "init", "-q", "--separate-git-dir", sepGit, sep);
    expect(resolveGitDirs(sep)).toEqual({ gitdir: real(sepGit), common: real(sepGit) });
    const wt = path.join(path.dirname(repo), "linked");
    git(repo, "worktree", "add", "-q", "-b", "linked", wt);
    const dirs = resolveGitDirs(wt)!;
    expect(dirs.common).toBe(real(path.join(repo, ".git")));
    expect(path.dirname(dirs.gitdir)).toBe(real(path.join(repo, ".git", "worktrees")));
    // A stamp of a linked worktree's refs sees a branch made from the main checkout.
    const before = stampRefs(dirs, ["refs/heads"])!.text;
    git(repo, "branch", "other");
    expect(stampRefs(dirs, ["refs/heads"])!.text).not.toBe(before);
  });

  it("gives no folders, so no stamp, when a .git file names nothing usable", () => {
    const dir = tempDir();
    writeGitFile(path.join(dir, ".git"), "gitdir: nowhere\n");
    expect(resolveGitDirs(dir)).toBeUndefined();
    expect(stampRefs(resolveGitDirs(dir), ["refs/heads"])).toBeUndefined();
    writeGitFile(path.join(dir, ".git"), "not a gitfile\n");
    expect(resolveGitDirs(dir)).toBeUndefined();
  });
});
