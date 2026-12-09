import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execGit, spawnGit } from "../../src/git/daemon-git.js";
import { pinScratchWorktree, scratchDir, scratchRoot, unpinScratchWorktree } from "../../src/git/scratch.js";
import { orchidStateDir } from "../../src/setup/user-paths.js";
import { bashPath, git, tempDir, tempRepo, writeGitFile } from "../helpers.js";

/**
 * Orchid's scratch worktrees (#239): a revert, a release tree. They are made under Orchid's state
 * folder, not the temp folder, and git Orchid runs in one reads the repository Orchid made it
 * from, whatever the worktree's `.git` file says by then. On native Windows there is no sandbox,
 * so an agent could rewrite that file; the pin is what holds there, on every OS alike.
 */
function evil() {
  const dir = tempDir();
  const proof = path.join(dir, "ran");
  const script = path.join(dir, "evil.sh");
  writeFileSync(script, `#!/bin/sh\necho "$*" >> ${bashPath(proof)}\ncat\n`, { mode: 0o755 });
  return { script: bashPath(script), proof, ran: () => (existsSync(proof) ? readFileSync(proof, "utf8") : "") };
}

/** A git folder an agent made, whose config names a program for every way git runs one. */
function agentGitdir(script: string): string {
  const dir = tempDir();
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(
    path.join(dir, ".git", "config"),
    readFileSync(path.join(dir, ".git", "config"), "utf8") +
      `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${script}\n[filter "x"]\n\tclean = ${script}\n\tsmudge = ${script}\n\tprocess = ${script}\n[diff]\n\texternal = ${script}\n[core]\n\tfsmonitor = ${script}\n\thooksPath = ${path.dirname(script)}\n`,
  );
  return path.join(dir, ".git");
}

describe("Orchid's scratch folders (#239)", () => {
  it("are made in the state folder, open to this user only", () => {
    const dir = scratchDir("orchid-revert-");
    expect(path.dirname(dir)).toBe(scratchRoot());
    expect(scratchRoot().startsWith(orchidStateDir())).toBe(true);
    expect(path.basename(dir)).toMatch(/^orchid-revert-[A-Za-z0-9]{6}$/);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(scratchRoot()).mode & 0o077).toBe(0);
    }
  });

  it("runs git in a pinned worktree against the repository that made it, whatever its .git says", () => {
    const e = evil();
    const repo = tempRepo();
    const wt = path.join(scratchDir("orchid-test-"), "wt");
    execGit(["-C", repo, "worktree", "add", "-q", "-b", "revert/x", wt, "HEAD"], { cwd: repo });
    expect(pinScratchWorktree(repo, wt)).toBe(true);
    // The agent swaps the worktree's .git for its own git folder. (Git for Windows marks the file
    // hidden, and Windows will not open a hidden file to overwrite it: it is removed first.)
    rmSync(path.join(wt, ".git"), { force: true });
    writeGitFile(path.join(wt, ".git"), `gitdir: ${bashPath(agentGitdir(e.script))}\n`);
    writeFileSync(path.join(wt, ".gitattributes"), "* filter=x\n");
    writeFileSync(path.join(wt, "README.md"), "reverted\n");
    const who = ["-c", "user.name=Orchid", "-c", "user.email=o@example.com"];
    execGit(["-C", wt, "status", "--porcelain"], { cwd: wt, encoding: "utf8" });
    execGit(["-C", wt, "diff"], { cwd: wt, encoding: "utf8" });
    execGit(["-C", wt, "add", "-A"], { cwd: wt, encoding: "utf8" });
    execGit(["-C", wt, ...who, "commit", "-qm", "revert x"], { cwd: wt, encoding: "utf8" });
    expect(e.ran()).toBe("");
    // The commit went to the repository Orchid made the worktree from.
    expect(git(repo, "log", "-1", "--format=%s", "revert/x")).toBe("revert x");
    unpinScratchWorktree(wt);
    rmSync(path.dirname(wt), { recursive: true, force: true });
    execGit(["-C", repo, "worktree", "prune"], { cwd: repo });
  });

  it("runs no git in a scratch folder it did not pin, or after it let go", () => {
    const parent = scratchDir("orchid-test-");
    const stray = path.join(parent, "wt");
    mkdirSync(stray);
    expect(() => execGit(["-C", stray, "status"], { cwd: stray })).toThrow(/Orchid runs no git/);
    expect(spawnGit(["status"], { cwd: stray, encoding: "utf8" }).status).not.toBe(0);
    const repo = tempRepo();
    const wt = path.join(scratchDir("orchid-test-"), "wt");
    execGit(["-C", repo, "worktree", "add", "-q", "--detach", wt, "HEAD"], { cwd: repo });
    pinScratchWorktree(repo, wt);
    expect(execGit(["-C", wt, "rev-parse", "HEAD"], { cwd: wt, encoding: "utf8" }).trim()).toBe(git(repo, "rev-parse", "HEAD"));
    unpinScratchWorktree(wt);
    expect(() => execGit(["-C", wt, "rev-parse", "HEAD"], { cwd: wt })).toThrow(/Orchid runs no git/);
    // Orchid's own work there names the repository: removing the worktree still works.
    execGit(["-C", repo, "worktree", "remove", "--force", wt], { cwd: repo });
    expect(existsSync(wt)).toBe(false);
  });

  it("pins nothing for a folder the repository does not record as its worktree", () => {
    const repo = tempRepo();
    const wt = path.join(scratchDir("orchid-test-"), "wt");
    mkdirSync(wt);
    writeGitFile(path.join(wt, ".git"), `gitdir: ${bashPath(path.join(repo, ".git"))}\n`);
    expect(pinScratchWorktree(repo, wt)).toBe(false);
    expect(() => execGit(["-C", wt, "status"], { cwd: wt })).toThrow(/Orchid runs no git/);
  });
});
