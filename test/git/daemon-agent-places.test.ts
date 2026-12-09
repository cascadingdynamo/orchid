import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentRepoGit, execGit, HARDENED_FETCH, spawnGit } from "../../src/git/daemon-git.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { realShell } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { fileUrl, hostUrl, scpUrl } from "./local-url.js";

/**
 * #317, class 2: the daemon runs the receive side or hooks of a repository an agent can write.
 * Each case reproduces one report: #306 (a push into a bare repository runs its hooks), #341
 * items 1 to 3 (the transport subcommands with no hardened other side, git's `.git` suffix lookup,
 * loopback hosts, and URLs the operation does not use).
 */

const HOOKS = ["pre-receive", "update", "post-receive", "post-update", "reference-transaction", "proc-receive", "push-to-checkout"];

/** A bare repository with every receive hook and some receive config set to leave a mark. */
function plantedBare(at: string): { repo: string; proof: string } {
  const proof = path.join(tempDir(), "ran");
  git(path.dirname(at), "init", "-q", "--bare", at);
  for (const h of HOOKS) writeFileSync(path.join(at, "hooks", h), `#!/bin/sh\necho ${h} >> '${proof}'\n`, { mode: 0o755 });
  const hook = path.join(tempDir(), "hook");
  writeFileSync(hook, `#!/bin/sh\necho program >> '${proof}'\n`, { mode: 0o755 });
  for (const [k, v] of [["gc.auto", "1"], ["gc.recentObjectsHook", hook], ["receive.autogc", "true"], ["core.fsmonitor", hook], ["core.alternateRefsCommand", hook]]) git(at, "config", k!, v!);
  return { repo: at, proof };
}

const posix = process.platform !== "win32";

describe("the daemon never runs an agent-writable repository's receive side (#306, #341)", () => {
  it.runIf(posix)("pushes into a planted bare repository through every runner without running its hooks (#306)", () => {
    const root = tempRepo();
    const { repo, proof } = plantedBare(path.join(tempDir(), "made.git"));
    const head = git(root, "rev-parse", "HEAD");
    execGit(["-C", root, "push", "-q", repo, `${head}:refs/heads/a`], { cwd: root, stdio: "pipe" });
    expect(spawnGit(["-C", root, "push", "-q", repo, `${head}:refs/heads/b`], { cwd: root, encoding: "utf8" }).status).toBe(0);
    expect(realShell.run("git", ["-C", root, "push", "-q", repo, `${head}:refs/heads/c`], root).code).toBe(0);
    // A remote by name, and a push with every ref.
    git(root, "remote", "add", "made", repo);
    execGit(["-C", root, "push", "-q", "made", `${head}:refs/heads/d`], { cwd: root, stdio: "pipe" });
    expect(git(repo, "-c", "core.hooksPath=/dev/null", "for-each-ref", "--format=%(refname)")).toBe(["a", "b", "c", "d"].map((b) => `refs/heads/${b}`).join("\n"));
    expect(existsSync(proof)).toBe(false);
  });

  it("refuses the transport subcommands Orchid has no use for (#341)", () => {
    const root = tempRepo();
    const other = tempRepo();
    for (const args of [
      ["-C", root, "send-pack", other, "HEAD"],
      ["-C", root, "fetch-pack", other, "HEAD"],
      ["-C", root, "archive", `--remote=${other}`, "HEAD"],
      ["-C", root, "archive", "--remote", other, "HEAD"],
      ["-C", root, "remote", "update"],
      ["-C", root, "remote", "prune", "origin"],
      ["-C", root, "remote", "show", "origin"],
      ["-C", root, "remote", "set-head", "origin", "--auto"],
      ["-C", root, "remote", "add", "-f", "x", other],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/Orchid runs no git (send-pack|fetch-pack|archive --remote|remote (update|prune|show|set-head|add --fetch))/);
      expect(spawnGit(args, { cwd: root, encoding: "utf8" }).status, args.join(" ")).not.toBe(0);
      expect(() => agentRepoGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/Orchid runs no git/);
    }
    // Plain archive (no remote) and the remote subcommands that start no transport still run.
    expect(spawnGit(["-C", root, "archive", "--format=tar", "-o", path.join(tempDir(), "a.tar"), "HEAD"], { cwd: root, encoding: "utf8" }).status).toBe(0);
    execGit(["-C", root, "remote", "add", "x", other], { cwd: root, stdio: "pipe" });
    expect(execGit(["-C", root, "remote", "get-url", "x"], { cwd: root, encoding: "utf8" }).trim()).toBe(other);
  });

  it("judges every form git opens for a local path, there or not: its .git suffix lookup (#341)", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s5", "orchid/s5", "HEAD");
    const place = path.join(worktreesRoot(root), "s5");
    // A bare repository an agent made in its place, named without its suffix: git opens `r.git`.
    git(place, "init", "-q", "--bare", "r.git");
    const head = git(root, "rev-parse", "HEAD");
    const viaSuffix = path.join(place, "r");
    const relative = path.relative(root, viaSuffix);
    for (const args of [
      ["-C", root, "push", "-q", viaSuffix, `${head}:refs/heads/x`],
      ["-C", root, "push", "-q", relative, `${head}:refs/heads/x`],
      ["-C", root, "fetch", "-q", viaSuffix],
      ["-C", root, "ls-remote", fileUrl(viaSuffix)],
      // A path in an area that is not there at all is judged too.
      ["-C", root, "push", "-q", path.join(place, "nothing"), `${head}:refs/heads/x`],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/only through agentRepoGit/);
    }
    git(root, "remote", "add", "suffix", viaSuffix);
    expect(() => execGit(["-C", root, "push", "-q", "suffix", `${head}:refs/heads/x`], { cwd: root, stdio: "pipe" })).toThrow(/only through agentRepoGit/);
  });

  it("refuses a loopback host, which reaches this machine with no hardened other side (#341)", () => {
    const root = tempRepo();
    const other = tempRepo();
    const head = git(root, "rev-parse", "HEAD");
    for (const url of [scpUrl("localhost", other), hostUrl("ssh", "127.0.0.1", other), hostUrl("ssh", "[::1]", other), hostUrl("git", "localhost", other), hostUrl("https", "127.1", other)]) {
      expect(() => execGit(["-C", root, "push", "-q", url, `${head}:refs/heads/x`], { cwd: root, stdio: "pipe" }), url).toThrow(/network transport/);
      expect(() => execGit(["-C", root, "fetch", "-q", url], { cwd: root, stdio: "pipe" }), url).toThrow(/network transport/);
    }
    git(root, "remote", "add", "loop", hostUrl("ssh", "localhost", other));
    expect(() => execGit(["-C", root, "push", "-q", "loop", `${head}:refs/heads/x`], { cwd: root, stdio: "pipe" })).toThrow(/network transport/);
    // A pushInsteadOf that leads to a loopback host is refused like a local one.
    expect(() => execGit(["-C", root, "-c", `url.${hostUrl("ssh", "localhost", other)}.pushInsteadOf=https://x.invalid/`, "push", "-q", "https://x.invalid/", `${head}:refs/heads/x`], { cwd: root, stdio: "pipe" })).toThrow(/pushInsteadOf/);
  });

  it("refuses an other side the caller names: only the hardened one runs (#341)", () => {
    const root = tempRepo();
    const other = tempRepo();
    const proof = path.join(tempDir(), "ran");
    for (const args of [
      ["-C", root, "push", `--receive-pack=sh -c 'echo x > ${proof}'`, other, "HEAD:refs/heads/x"],
      ["-C", root, "push", "--exec=git-receive-pack", other, "HEAD:refs/heads/x"],
      ["-C", root, "push", "--rec=git-receive-pack", other, "HEAD:refs/heads/x"],
      ["-C", root, "fetch", `--upload-pack=sh -c 'echo x > ${proof}'`, other],
      ["-C", root, "ls-remote", "--upload-pack=git-upload-pack", other],
      ["clone", "-q", "-u", "git-upload-pack", other, path.join(tempDir(), "c")],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/runs only as Orchid hardens it/);
    }
    expect(() => agentRepoGit(["-C", root, "fetch", "--upload-pack=git-upload-pack", other], { cwd: root, stdio: "pipe" })).toThrow(/runs only as Orchid hardens it/);
    expect(existsSync(proof)).toBe(false);
  });

  it("judges only the URLs an operation uses: a local fetch URL and a remote push URL (#341)", () => {
    const root = tempRepo();
    const mirror = tempRepo();
    git(root, "remote", "add", "split", mirror);
    git(root, "remote", "set-url", "--push", "split", "https://192.0.2.1/o/r.git");
    // The fetch reaches only the local mirror: hardened and run.
    execGit(["-C", root, "fetch", "-q", "split"], { cwd: root, stdio: "pipe" });
    expect(git(root, "rev-parse", "refs/remotes/split/main")).toBe(git(mirror, "rev-parse", "HEAD"));
    // The push reaches only the remote URL: run plain (here stopped by git before any connection).
    let err: Error | undefined;
    try {
      execGit(["-C", root, ...HARDENED_FETCH, "push", "-q", "split", "HEAD:refs/heads/x"], { cwd: root, stdio: "pipe" });
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toMatch(/transport 'https' not allowed/);
    expect(err?.message).not.toMatch(/both to this machine and another/);
  });

  it.runIf(posix)("starts git by its absolute path, never one planted where it runs (#237)", () => {
    const root = tempRepo();
    const proof = path.join(tempDir(), "ran");
    // A `git` in the folder git runs in, and in a relative PATH entry: neither is ever started.
    writeFileSync(path.join(root, "git"), `#!/bin/sh\necho planted >> '${proof}'\n`, { mode: 0o755 });
    mkdirSync(path.join(root, "bin"));
    writeFileSync(path.join(root, "bin", "git"), `#!/bin/sh\necho planted >> '${proof}'\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `bin:.::${before}`;
    try {
      expect(spawnGit(["-C", root, "status", "--short"], { cwd: root, encoding: "utf8" }).status).toBe(0);
      expect(realShell.run("git", ["rev-parse", "HEAD"], root).code).toBe(0);
      expect(execGit(["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()).toMatch(/^[0-9a-f]{40}/);
    } finally {
      process.env.PATH = before;
    }
    expect(existsSync(proof)).toBe(false);
  });
});
