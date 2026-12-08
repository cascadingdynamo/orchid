import { readdirSync, readFileSync, statSync } from "node:fs";

import path from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentRepoGit, execGit, spawnGit } from "../../src/git/daemon-git.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { git, tempDir, tempRepo } from "../helpers.js";

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

describe("one way to run git", () => {
  it("starts git only through src/git/daemon-git.ts", () => {
    const raw = /\b(execFileSync|spawnSync|execFile|spawn|execSync|exec)\(\s*["'`]git["'`\s]/;
    const offenders = files(SRC).filter((f) => rel(f) !== "git/daemon-git.ts" && raw.test(readFileSync(f, "utf8")));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("names the base branch in full wherever git is given it", () => {
    // Short names resolve through refs/tags and refs/heads before refs/remotes: an agent's tag or
    // branch could stand in for the base. Exempt: Orchid's own install (update.ts), and the shell
    // policy, which reads the words of agents' commands rather than running git.
    const exempt = new Set(["git/refs.ts", "update/update.ts", "cli/update.ts", "authority/bash.ts", "streams/landing.ts"]);
    const short = /["'](origin\/(main|master))["']|\[\s*["']main["'],\s*["']master["']|(?<!refs\/remotes\/)`\$\{remote(Of\([a-z]+\))?\}\/\$\{base(Of\([a-z]+\))?\}`/;
    const offenders = files(SRC)
      .filter((f) => !exempt.has(rel(f)))
      .flatMap((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .map((line, i) => ({ line, at: `${rel(f)}:${i + 1}` }))
          .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && short.test(line) && !/(message|Error|`[^`]*\b(not|on|Fetched|could|of|into)\b)/.test(line)),
      );
    expect(offenders.map((o) => `${o.at}: ${o.line.trim()}`)).toEqual([]);
  });
});

// #317, class 2: Orchid's own git running with config or hooks an agent can write. One hardened
// entry point (agentRepoGit) for every git on, from or into an agent's repository.
describe("one hardened way into an agent's repository (#317)", () => {
  it("refuses git that reaches into an agents' area any other way", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
    const clone = path.join(worktreesRoot(root), "s1", ".git");
    const head = git(root, "rev-parse", "HEAD");
    for (const args of [
      ["-C", root, "push", "-q", clone, `${head}:refs/heads/x`],
      ["-C", root, "fetch", "-q", clone, "HEAD"],
      ["-C", root, "fetch", "-q", `file://${clone}`, "HEAD"],
      ["-C", root, "ls-remote", clone],
      ["clone", "-q", "--bare", clone, path.join(tempDir(), "c.git")],
    ]) {
      expect(() => execGit(args, { stdio: "pipe" }), args.join(" ")).toThrow(/only through agentRepoGit/);
      expect(spawnGit(args, { encoding: "utf8" }).status, args.join(" ")).not.toBe(0);
    }
  });

  it("runs the other side with no hook, gc or maintenance of the agent's repository", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s2", "orchid/s2", "HEAD");
    const place = path.join(worktreesRoot(root), "s2");
    const proof = path.join(tempDir(), "ran");
    const hook = path.join(tempDir(), "hook");
    writeFileSync(hook, `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    for (const h of ["pre-receive", "post-receive", "reference-transaction", "post-update"]) writeFileSync(path.join(place, ".git", "hooks", h), `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    for (const [k, v] of [["gc.auto", "1"], ["gc.autoPackLimit", "1"], ["gc.autoDetach", "false"], ["gc.recentObjectsHook", hook], ["maintenance.auto", "true"], ["maintenance.autoDetach", "false"], ["receive.unpackLimit", "1"], ["core.alternateRefsCommand", hook], ["core.fsmonitor", hook]]) git(place, "config", k!, v!);
    const junk = path.join(tempDir(), "junk");
    writeFileSync(junk, "junk\n");
    git(place, "hash-object", "-w", junk);
    writeFileSync(path.join(root, "n.txt"), "new\n");
    git(root, "add", "n.txt");
    git(root, "-c", "user.name=a", "-c", "user.email=a@x", "commit", "-qm", "n");
    agentRepoGit(["-C", root, "push", "-q", "--no-verify", path.join(place, ".git"), "HEAD:refs/heads/pushed"], { stdio: "pipe" });
    expect(git(place, "-c", "core.hooksPath=/dev/null", "rev-parse", "refs/heads/pushed")).toBe(git(root, "rev-parse", "HEAD"));
    expect(existsSync(proof)).toBe(false);
  });

  it("never asks git to go into a submodule (PR #283 round 3)", () => {
    // The overrides keep git out of submodules (submodule.recurse, fetch/push.recurseSubmodules,
    // diff.ignoreSubmodules, --ignore-submodules=all); an explicit option would beat them. The
    // shell policy and git-args.ts read these words in agents' commands, they never pass them.
    // daemon-git.ts names `submodule` to refuse it.
    const exempt = new Set(["authority/git-args.ts", "authority/bash.ts", "supervisor/restricted.ts", "git/daemon-git.ts"]);
    const into = /["'`]--recurse-submodules|["'`]--ignore-submodules=(?!all)|["'`]submodule["'`]\s*[,\]]/;
    const offenders = files(SRC).filter((f) => !exempt.has(rel(f)) && readFileSync(f, "utf8").split("\n").some((l) => !/^\s*(\/\/|\*)/.test(l) && into.test(l)));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("is the only code that builds the other side's command or turns lazy fetch and auto gc off", () => {
    // git-args.ts and config.ts read these options in agents' and the owner's words, they never set them;
    // scratch.ts pins Orchid's own history copies, which the entry fills.
    const exempt = new Set(["git/daemon-git.ts", "authority/git-args.ts", "config.ts", "git/scratch.ts"]);
    const built = /--(upload|receive)-pack=|GIT_NO_LAZY_FETCH["']?\s*[:=]|receive\.autogc|GIT_CONFIG_GLOBAL:/;
    const offenders = files(SRC).filter((f) => !exempt.has(rel(f)) && readFileSync(f, "utf8").split("\n").some((l) => !/^\s*(\/\/|\*)/.test(l) && built.test(l)));
    expect(offenders.map(rel)).toEqual([]);
    // The landing check's probes of an agent's repository run only through the entry.
    expect(readFileSync(path.join(SRC, "git", "agent-git.ts"), "utf8")).not.toMatch(/\b(execGit|spawnGit)\b/);
  });

  it("refuses a remote named for an agents' area, however it is named (PR #283 round 3)", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s3", "orchid/s3", "HEAD");
    const clone = path.join(worktreesRoot(root), "s3", ".git");
    git(root, "remote", "add", "evil", clone);
    git(root, "config", "branch.main.remote", "evil");
    for (const args of [
      ["-C", root, "push", "-q", "evil", "HEAD:refs/heads/x"],
      ["-C", root, "fetch", "-q", "evil"],
      ["-C", root, "-c", `remote.zz.url=${clone}`, "push", "-q", "zz", "HEAD:refs/heads/x"],
      ["-C", root, "-c", `url.${clone}.insteadOf=agent:`, "push", "-q", "agent:", "HEAD:refs/heads/x"],
      ["-C", root, "push", "-q", `--repo=evil`, "HEAD:refs/heads/x"],
      // The remote git would use when none is named.
      ["-C", root, "fetch", "-q"],
      ["-C", root, "pull", "-q"],
      ["-C", root, "remote", "update"],
    ]) {
      expect(() => execGit(args, { stdio: "pipe" }), args.join(" ")).toThrow(/only through agentRepoGit/);
    }
    // A push URL only: the fetch URL is elsewhere.
    git(root, "remote", "add", "split", path.join(tempDir(), "x.git"));
    git(root, "remote", "set-url", "--push", "split", clone);
    expect(() => execGit(["-C", root, "push", "-q", "split", "HEAD:refs/heads/x"], { stdio: "pipe" })).toThrow(/only through agentRepoGit/);
  });

  it("runs git submodule nowhere", () => {
    const root = tempRepo();
    expect(() => execGit(["-C", root, "submodule", "update"], { stdio: "pipe" })).toThrow(/submodule/);
  });

  it("hardens the other side of every local transport, however the remote is named", () => {
    const root = tempRepo();
    const proof = path.join(tempDir(), "ran");
    const bare = path.join(tempDir(), "up.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    for (const h of ["pre-receive", "post-receive", "post-update", "pre-upload"]) writeFileSync(path.join(bare, "hooks", h), `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    git(root, "remote", "add", "up", bare);
    execGit(["-C", root, "push", "-q", "up", "HEAD:refs/heads/main"], { stdio: "pipe" });
    execGit(["-C", root, "push", "-q", bare, "HEAD:refs/heads/other"], { stdio: "pipe" });
    execGit(["-C", root, "fetch", "-q", "up"], { stdio: "pipe" });
    expect(git(bare, "rev-parse", "refs/heads/other")).toBe(git(root, "rev-parse", "HEAD"));
    expect(existsSync(proof)).toBe(false);
  });
});
