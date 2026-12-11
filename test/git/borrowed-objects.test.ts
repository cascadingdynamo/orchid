import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentPlaceOf, agentRepoGit, bringBack, cloneProblem, execGit, historyCopy, makePlace, mirrorDir, spawnGit, syncMirror } from "../../src/git/daemon-git.js";
import { git, tempDir, tempRepo, writeGitFile } from "../helpers.js";
import { copyGitFolder, forceJail, placeJail } from "../../src/authority/place-jail.js";

/**
 * #537 review: the class of a git folder that makes git read objects, refs or history from
 * somewhere else. Orchid's git reads a clone an agent writes, unsandboxed, so whatever such a file
 * or link reaches (another worker's clone, another project) would come into the mirror and, by
 * bring-back, into the main repository. Every kind is refused by cloneProblem, by git aimed at the
 * clone, by a transport naming the clone's git folder, and by historyCopy.
 */

const posix = process.platform !== "win32";

/** A repository with a commit no other repository here has: the foreign objects. */
function foreignCommit(): { repo: string; sha: string } {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "secret.txt"), "another project's secret\n");
  git(repo, "add", "secret.txt");
  git(repo, "commit", "-qm", "secret");
  return { repo, sha: git(repo, "rev-parse", "HEAD") };
}

/** Whether the repository whose git folder is `gitdir` has the object `sha`, asked of plain git with nothing inherited. */
function has(gitdir: string, sha: string): boolean {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return spawnSync("git", ["--git-dir", gitdir, "cat-file", "-e", `${sha}^{commit}`], { env, stdio: "ignore" }).status === 0;
}

describe("a whitespace-only alternates line with a link under objects (#537 review, the reviewer's attack)", () => {
  // Each line git reads as the folder `objects/<line>`; JS's trim() takes every one for nothing.
  const LINES: [string, string][] = [
    ["a space", " "],
    ["a tab", "\t"],
    ["a CR", "\r"],
    ["a vertical tab", "\v"],
    ["a form feed", "\f"],
    ["a BOM", "﻿"],
    ["an NBSP", " "],
    ["U+2028", " "],
    ["mixed", " \t "],
  ];
  for (const [name, line] of LINES) {
    it.skipIf(!posix)(`${name}: refused, and nothing foreign reaches the mirror or the main repository`, () => {
      const repo = tempRepo();
      const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
      const foreign = foreignCommit();
      writeFileSync(path.join(place, ".git", "objects", "info", "alternates"), `${line}\n`);
      symlinkSync(path.join(foreign.repo, ".git", "objects"), path.join(place, ".git", "objects", line));
      // Git itself borrows through it: the clone's branch now names the foreign commit.
      git(place, "update-ref", "refs/heads/orchid/s1", foreign.sha);
      expect(has(path.join(place, ".git"), foreign.sha)).toBe(true);

      expect(cloneProblem(place)).toMatch(/alternates borrows objects from elsewhere/);
      const p = agentPlaceOf(place)!;
      expect(() => syncMirror(p)).toThrow(/Orchid runs no git in .*borrows/);
      expect(() => execGit(["rev-parse", "HEAD"], { cwd: place, stdio: "pipe" })).toThrow(/borrows/);
      expect(() => bringBack(repo, place, "orchid/s1", "main")).toThrow(/borrows/);
      expect(() => historyCopy(place, [["refs/heads/orchid/s1", "refs/heads/x"]]).drop()).toThrow(/borrows/);
      // A hardened fetch from the clone's git folder, the mirror's way in, is refused too.
      const bare = path.join(tempDir(), "into.git");
      git(tempDir(), "init", "-q", "--bare", bare);
      expect(() => agentRepoGit(["--git-dir", bare, "fetch", "-q", path.join(place, ".git"), "+refs/heads/orchid/s1:refs/heads/x"], { cwd: repo, stdio: "pipe" })).toThrow(/borrows/);

      expect(has(bare, foreign.sha)).toBe(false);
      expect(has(path.join(repo, ".git"), foreign.sha)).toBe(false);
      if (existsSync(mirrorDir(p))) expect(has(mirrorDir(p), foreign.sha)).toBe(false);
    });
  }
});

/** Each way a clone's git folder can point git elsewhere, made in `gitdir` toward the foreign repository's `.git`. */
const REDIRECTS: { name: string; make: (gitdir: string, foreign: string) => void; posixOnly?: boolean }[] = [
  { name: "a commondir naming another .git", make: (g, f) => writeFileSync(path.join(g, "commondir"), `${f}\n`) },
  { name: "an empty commondir", make: (g) => writeFileSync(path.join(g, "commondir"), "") },
  { name: "info/grafts", make: (g) => writeFileSync(path.join(g, "info", "grafts"), "") },
  { name: "http-alternates with a space", make: (g) => writeFileSync(path.join(g, "objects", "info", "http-alternates"), " \n") },
  {
    name: "objects as a link",
    make: (g, f) => {
      renameSync(path.join(g, "objects"), path.join(g, "objects.old"));
      symlinkSync(path.join(f, "objects"), path.join(g, "objects"));
    },
    posixOnly: true,
  },
  { name: "a link to a folder under objects", make: (g, f) => symlinkSync(path.join(f, "objects"), path.join(g, "objects", "x")), posixOnly: true },
  { name: "a link in objects/pack", make: (g, f) => symlinkSync(path.join(f, "objects", "info"), path.join(g, "objects", "pack", "pack-x.pack")), posixOnly: true },
  {
    name: "a loose object as a link",
    make: (g, f) => {
      mkdirSync(path.join(g, "objects", "ab"), { recursive: true });
      symlinkSync(path.join(f, "HEAD"), path.join(g, "objects", "ab", "c".repeat(38)));
    },
    posixOnly: true,
  },
  { name: "a ref as a link", make: (g, f) => symlinkSync(path.join(f, "refs", "heads", "main"), path.join(g, "refs", "heads", "borrowed")), posixOnly: true },
  { name: "refs as a link", make: (g, f) => (rmSync(path.join(g, "refs"), { recursive: true }), symlinkSync(path.join(f, "refs"), path.join(g, "refs"))), posixOnly: true },
  { name: "packed-refs as a link", make: (g, f) => (rmSync(path.join(g, "packed-refs"), { force: true }), symlinkSync(path.join(f, "packed-refs"), path.join(g, "packed-refs"))), posixOnly: true },
  { name: "HEAD as a link", make: (g, f) => (rmSync(path.join(g, "HEAD")), symlinkSync(path.join(f, "HEAD"), path.join(g, "HEAD"))), posixOnly: true },
  { name: "a FIFO under objects", make: (g) => spawnSync("mkfifo", [path.join(g, "objects", "pipe")]), posixOnly: true },
];

describe("every way a clone's git folder points git elsewhere is refused (#537 review)", () => {
  for (const r of REDIRECTS) {
    it.skipIf(r.posixOnly && !posix)(`${r.name}: cloneProblem, git in the clone, a transport from it and historyCopy`, () => {
      const repo = tempRepo();
      const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
      const foreign = foreignCommit();
      r.make(path.join(place, ".git"), path.join(foreign.repo, ".git"));
      expect(cloneProblem(place)).toBeDefined();
      expect(() => execGit(["rev-parse", "HEAD"], { cwd: place, stdio: "pipe" })).toThrow(/Orchid runs no git in/);
      expect(spawnGit(["rev-parse", "HEAD"], { cwd: place, encoding: "utf8" }).status).not.toBe(0);
      const bare = path.join(tempDir(), "into.git");
      git(tempDir(), "init", "-q", "--bare", bare);
      expect(() => agentRepoGit(["--git-dir", bare, "fetch", "-q", path.join(place, ".git"), "HEAD"], { cwd: repo, stdio: "pipe" })).toThrow(/Orchid runs no git fetch/);
      expect(() => historyCopy(place, [["HEAD", "refs/heads/x"]]).drop()).toThrow(/Orchid reads no history/);
      expect(has(bare, foreign.sha)).toBe(false);
      expect(has(path.join(repo, ".git"), foreign.sha)).toBe(false);
    });
  }

  it("a `.git` file pointing at another repository's git folder", () => {
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const foreign = foreignCommit();
    rmSync(path.join(place, ".git"), { recursive: true });
    writeGitFile(path.join(place, ".git"), `gitdir: ${path.join(foreign.repo, ".git")}\n`);
    expect(cloneProblem(place)).toMatch(/not a folder/);
    expect(() => historyCopy(place, [["HEAD", "refs/heads/x"]]).drop()).toThrow(/not a folder/);
  });

  it("a repository nested in a place is not reached by a transport: no check judges it", () => {
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const nested = path.join(place, "inner");
    git(place, "init", "-q", nested);
    const bare = path.join(tempDir(), "into.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    expect(() => agentRepoGit(["--git-dir", bare, "fetch", "-q", path.join(nested, ".git"), "HEAD"], { cwd: repo, stdio: "pipe" })).toThrow(/not the place's own repository/);
  });

  it("a clean clone still syncs and brings back", () => {
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    writeFileSync(path.join(place, ".git", "objects", "info", "alternates"), "");
    writeFileSync(path.join(place, "f.txt"), "x\n");
    git(place, "add", "f.txt");
    git(place, "commit", "-qm", "f");
    expect(cloneProblem(place)).toBeUndefined();
    expect(bringBack(repo, place, "orchid/s1", "main")).toBe(git(place, "rev-parse", "HEAD"));
  });
});

describe("no environment variable points Orchid's git at other objects (#537 review)", () => {
  const VARS = ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR"] as const;
  const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    forceJail(undefined);
    for (const k of VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("GIT_ALTERNATE_OBJECT_DIRECTORIES in Orchid's own environment reaches no git in a clone, the main repository or a fetch from the clone", () => {
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const foreign = foreignCommit();
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(foreign.repo, ".git", "objects");
    expect(() => execGit(["cat-file", "-e", `${foreign.sha}^{commit}`], { cwd: place, stdio: "pipe" })).toThrow();
    expect(() => execGit(["-C", repo, "cat-file", "-e", `${foreign.sha}^{commit}`], { cwd: repo, stdio: "pipe" })).toThrow();
    git(place, "update-ref", "refs/heads/orchid/s1", git(place, "rev-parse", "HEAD"));
    expect(bringBack(repo, place, "orchid/s1", "main")).toBeDefined();
    expect(has(path.join(repo, ".git"), foreign.sha)).toBe(false);
  });

  it("GIT_OBJECT_DIRECTORY and GIT_COMMON_DIR in Orchid's own environment don't move git in a clone", () => {
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const foreign = foreignCommit();
    process.env.GIT_OBJECT_DIRECTORY = path.join(foreign.repo, ".git", "objects");
    process.env.GIT_COMMON_DIR = path.join(foreign.repo, ".git");
    expect(execGit(["rev-parse", "HEAD"], { cwd: place, encoding: "utf8", stdio: "pipe" }).trim()).toBe(git(repo, "rev-parse", "HEAD"));
    expect(() => execGit(["cat-file", "-e", `${foreign.sha}^{commit}`], { cwd: place, stdio: "pipe" })).toThrow();
  });

  for (const machine of ["this machine", "a machine with no OS sandbox (native Windows)"] as const)
  it(`a caller's env with them is scrubbed for agentRepoGit: ${machine}`, () => {
    if (machine !== "this machine") forceJail(null);
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const foreign = foreignCommit();
    const bare = path.join(tempDir(), "into.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    const env = { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(foreign.repo, ".git", "objects"), GIT_OBJECT_DIRECTORY: path.join(foreign.repo, ".git", "objects") };
    // Where there is a jail, Orchid fetches from the clone itself, its other side confined; with
    // none (native Windows), it refuses that and fetches from a checked copy of the clone's git
    // folder (syncMirror's cloneCopy): each machine's own path, with the caller's env scrubbed.
    const from = placeJail() ? path.join(place, ".git") : path.join(tempDir(), "copy.git");
    if (!placeJail()) {
      expect(() => agentRepoGit(["--git-dir", bare, "fetch", "-q", path.join(place, ".git"), "+HEAD:refs/heads/x"], { cwd: repo, stdio: "pipe", env })).toThrow(/no OS sandbox/);
      git(tempDir(), "init", "-q", "--bare", from);
      copyGitFolder(path.join(place, ".git"), from);
    }
    agentRepoGit(["--git-dir", bare, "fetch", "-q", from, "+HEAD:refs/heads/x"], { cwd: repo, stdio: "pipe", env });
    expect(has(bare, git(repo, "rev-parse", "HEAD"))).toBe(true);
    expect(has(bare, foreign.sha)).toBe(false);
  });
});
