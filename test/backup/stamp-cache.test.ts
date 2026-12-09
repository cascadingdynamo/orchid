import { readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { forgetStampCaches, resolveGitDirs, StampCache, stampPaths, stampRefs } from "../../src/backup/stamp-cache.js";
import { git, tempDir, tempRepo, writeGitFile } from "../helpers.js";

/** Set a file's mtime `seconds` into the past, so the coarse-timestamp rule trusts its stamp. */
function age(file: string, seconds = 60): void {
  const t = new Date(Date.now() - seconds * 1000);
  utimesSync(file, t, t);
}

describe("the stamp-validated cache (#317, caches that can return stale answers)", () => {
  it("keeps an answer only while the stamped files are unchanged", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "one");
    age(f);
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

  it("keeps nothing while the newest mtime is within two seconds of now (coarse timestamps)", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "one");
    const cache = new StampCache<string>("test");
    cache.get("k", () => stampPaths([f]), () => "one");
    expect(cache.size).toBe(0);
    age(f, 3);
    cache.get("k", () => stampPaths([f]), () => "one");
    expect(cache.size).toBe(1);
  });

  it("keeps nothing when there is no stamp, and forgets what it is told to", () => {
    const cache = new StampCache<number>("test");
    cache.get("a", () => undefined, () => 1);
    expect(cache.size).toBe(0);
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "x");
    age(f);
    cache.get("/x/a", () => stampPaths([f]), () => 1);
    cache.get("/y/b", () => stampPaths([f]), () => 2);
    cache.forget((k) => k.startsWith("/x/"));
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

  // A guard: every git-cost cache in src/backup goes through StampCache (#317).
  it("is the only kind of module-level cache in src/backup", () => {
    const dir = path.join(__dirname, "..", "..", "src", "backup");
    const offenders: string[] = [];
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".ts") && n !== "stamp-cache.ts")) {
      const text = readFileSync(path.join(dir, name), "utf8");
      for (const line of text.split("\n")) if (/^(export\s+)?(const|let|var)\s+\w+\s*(:[^=]+)?=\s*new\s+(Map|Set|WeakMap)\b/.test(line)) offenders.push(`${name}: ${line.trim()}`);
    }
    expect(offenders).toEqual([]);
    expect(readFileSync(path.join(dir, "snapshot.ts"), "utf8")).toMatch(/new StampCache</);
  });
});
