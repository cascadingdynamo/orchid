import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execGit, historyCopy, ownerGlobalConfig } from "../../src/git/daemon-git.js";
import { agentConfig, agentGitOut, agentGitWhere } from "../../src/git/agent-git.js";
import { safeGitConfig } from "../../src/git/safe.js";
import { measureRework } from "../../src/streams/rework.js";
import { bashPath, git, tempDir, tempRepo } from "../helpers.js";

/**
 * Git config an agent controls must not run a program in git Orchid starts (#240, #239, #228).
 * Each test plants a program that writes a proof file when git runs it.
 */
function evil() {
  const dir = tempDir();
  const proof = path.join(dir, "ran");
  const script = path.join(dir, "evil.sh");
  writeFileSync(script, `#!/bin/sh\necho "$*" >> ${bashPath(proof)}\ncat\n`, { mode: 0o755 });
  return { script: bashPath(script), proof, ran: () => (existsSync(proof) ? readFileSync(proof, "utf8") : "") };
}

/** A repository with a change in the work tree, a filter and a diff driver named for every file. */
function repoWithWork() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, ".gitattributes"), "* diff=x\n");
  git(repo, "add", ".gitattributes");
  git(repo, "commit", "-qm", "attributes");
  writeFileSync(path.join(repo, "README.md"), "changed\n");
  return repo;
}

describe("Orchid's overrides come last (#240)", () => {
  it("a -c in the arguments does not beat them: fsmonitor, hooks, signing, external diff, textconv", () => {
    const e = evil();
    const repo = repoWithWork();
    const c = (kv: string) => ["-c", kv];
    execGit(["-C", repo, ...c(`core.fsmonitor=${e.script}`), "status", "--porcelain"], { encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.external=${e.script}`), ...c(`diff.x.textconv=${e.script}`), "diff"], { encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.x.textconv=${e.script}`), "log", "-p", "-1"], { encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.external=${e.script}`), "show", "HEAD"], { encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.x.textconv=${e.script}`), "blame", "README.md"], { encoding: "utf8" });
    execGit(["-C", repo, ...c("commit.gpgSign=true"), ...c(`gpg.program=${e.script}`), "commit", "-qam", "signed?"], { encoding: "utf8" });
    execGit(["-C", repo, ...c("log.showSignature=true"), ...c(`gpg.program=${e.script}`), "log", "-1"], { encoding: "utf8" });
    expect(e.ran()).toBe("");
    // The commit was made, unsigned.
    expect(git(repo, "log", "-1", "--format=%s")).toBe("signed?");
  });

  it("covers every key that is one value, with values that keep the owner's own ssh", () => {
    const pairs = new Map(safeGitConfig({ ...process.env, GIT_SSH_COMMAND: undefined, GIT_SSH: undefined }));
    for (const key of ["core.hooksPath", "core.fsmonitor", "protocol.ext.allow", "core.sshCommand", "core.pager", "core.editor", "sequence.editor", "core.askPass", "core.alternateRefsCommand", "commit.gpgSign", "tag.gpgSign", "push.gpgSign", "log.showSignature", "merge.verifySignatures", "gpg.program", "gpg.openpgp.program", "gpg.x509.program", "gpg.ssh.program"]) {
      expect(pairs.has(key), key).toBe(true);
    }
    expect(pairs.get("core.sshCommand")).toBe("ssh");
    // The owner's own global core.sshCommand stays theirs.
    const home = tempDir();
    const global = path.join(home, "gitconfig");
    writeFileSync(global, "[core]\n\tsshCommand = ssh -i ~/.ssh/work\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    expect(new Map(safeGitConfig(env, ownerGlobalConfig(env))).get("core.sshCommand")).toBe("ssh -i ~/.ssh/work");
    // Without one, GIT_SSH, which the config would otherwise beat.
    expect(new Map(safeGitConfig({ GIT_SSH: "C:/Program Files/PuTTY/plink.exe" })).get("core.sshCommand")).toBe("'C:/Program Files/PuTTY/plink.exe'");
  });
});

describe("git Orchid runs to read an agent's command (#240)", () => {
  it("takes only where the command works; -c, --exec-path and GIT_* variables stay out", () => {
    const e = evil();
    const repo = repoWithWork();
    writeFileSync(path.join(repo, ".gitattributes"), "* filter=x diff=x\n");
    const where = agentGitWhere(
      repo,
      [
        { name: "-c", value: `core.fsmonitor=${e.script}` },
        { name: "-c", value: `filter.x.clean=${e.script}` },
        { name: "-c", value: `filter.x.process=${e.script}` },
        { name: "-c", value: `diff.external=${e.script}` },
        { name: "--exec-path", value: path.dirname(e.script) },
        { name: "-c", value: "remote.pushDefault=fork" },
      ],
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: e.script, GIT_EXEC_PATH: path.dirname(e.script) },
    );
    expect(agentGitOut(where, ["status", "--porcelain"])).toContain("README.md");
    agentGitOut(where, ["diff"]);
    agentGitOut(where, ["add", "-A", "--dry-run"]);
    expect(e.ran()).toBe("");
    // What the command set is still read, as data: never handed to git.
    expect(agentConfig(where, "remote.pushdefault")).toBe("fork");
    expect(agentConfig(where, "core.fsmonitor")).toBe(e.script);
    expect(where.args.join(" ")).not.toMatch(/fsmonitor|filter|exec-path|external/);
  });

  it("reads GIT_DIR and GIT_WORK_TREE as where git works", () => {
    const repo = tempRepo();
    const elsewhere = tempDir();
    const where = agentGitWhere(elsewhere, [], { GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: repo });
    expect(path.resolve(agentGitOut(where, ["rev-parse", "--absolute-git-dir"]) ?? "")).toBe(path.join(repo, ".git"));
    // An option beats the variable, as in git.
    expect(agentGitWhere(elsewhere, [{ name: "--git-dir", value: path.join(elsewhere, "x") }], { GIT_DIR: path.join(repo, ".git") }).gitDir).toBe(path.join(elsewhere, "x"));
  });

  it("does not guess when the command's config comes from where Orchid cannot read it", () => {
    const repo = tempRepo();
    expect(agentGitWhere(repo, [], { GIT_CONFIG_GLOBAL: "/x" }).unknown).toBe(true);
    expect(agentGitWhere(repo, [], { GIT_CONFIG_PARAMETERS: "'core.pager'='x'" }).unknown).toBe(true);
    expect(agentGitWhere(repo, [{ name: "--config-env", value: "core.pager=PAGER_VAR" }], {}).unknown).toBe(true);
    expect(agentGitOut(agentGitWhere(repo, [], { GIT_COMMON_DIR: "/x" }), ["status"])).toBeUndefined();
    // Harmless variables are dropped, not doubted.
    expect(agentGitWhere(repo, [], { GIT_TRACE: "1", GIT_AUTHOR_NAME: "x" }).unknown).toBe(false);
  });
});

describe("the agent-config test fixtures", () => {
  it("make a program git would run", () => {
    const e = evil();
    const repo = repoWithWork();
    // Plain git, not Orchid's: the same -c runs the planted program, so the tests above prove something.
    git(repo, "-c", `diff.external=${e.script}`, "diff");
    expect(e.ran()).not.toBe("");
    expect(statSync(e.proof).isFile()).toBe(true);
  });
});

/**
 * A repository that names a promisor remote and lacks an object: git that needs the object fetches
 * it "lazily" from the remote, which runs the remote's uploadpack as a program (PR #283 review).
 */
function promisorRepo() {
  const e = evil();
  // An uploadpack that answers nothing: git's fetch then fails at once rather than wait on the protocol.
  writeFileSync(e.script, `#!/bin/sh\necho ran >> ${bashPath(e.proof)}\nexit 1\n`, { mode: 0o755 });
  const repo = tempRepo();
  const start = git(repo, "rev-parse", "HEAD");
  writeFileSync(path.join(repo, "f"), "a\nb\n");
  git(repo, "add", "f");
  git(repo, "commit", "-qm", "f");
  writeFileSync(path.join(repo, "f"), "a\nB\n");
  git(repo, "commit", "-qam", "f again");
  const blob = git(repo, "rev-parse", "HEAD^:f");
  rmSync(path.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const nowhere = tempDir();
  git(nowhere, "init", "-q", "--bare");
  git(repo, "config", "remote.evil.url", nowhere);
  git(repo, "config", "remote.evil.promisor", "true");
  git(repo, "config", "remote.evil.partialclonefilter", "blob:none");
  git(repo, "config", "remote.evil.uploadpack", e.script);
  return { e, repo, start, blob };
}

describe("a promisor remote an agent names runs nothing (PR #283 review)", () => {
  it("the fixture lazy-fetches: plain git runs the uploadpack", () => {
    const { e, repo, blob } = promisorRepo();
    try {
      git(repo, "cat-file", "-p", blob);
    } catch {
      // The fetch fails; the program ran all the same.
    }
    expect(e.ran()).not.toBe("");
  });

  it("measureRework reads the run's repository through a copy of its own, never lazy-fetching", () => {
    const { e, repo, start } = promisorRepo();
    measureRework(repo, start, "HEAD");
    expect(e.ran()).toBe("");
    // A repository without the trap is measured as before, through the copy.
    const plainRepo = tempRepo();
    const from = git(plainRepo, "rev-parse", "HEAD");
    writeFileSync(path.join(plainRepo, "g"), "1\n2\n");
    git(plainRepo, "add", "g");
    git(plainRepo, "commit", "-qm", "g");
    writeFileSync(path.join(plainRepo, "g"), "1\nX\n");
    git(plainRepo, "commit", "-qam", "g again");
    expect(measureRework(plainRepo, from, "HEAD")).toMatchObject({ rework: 1, total: 2 });
  });

  it("historyCopy refuses a repository that borrows objects from elsewhere, as a clone that does is refused", () => {
    const repo = tempRepo();
    const other = tempRepo();
    writeFileSync(path.join(repo, ".git", "objects", "info", "alternates"), `${path.join(other, ".git", "objects")}\n`);
    expect(() => historyCopy(repo, [["HEAD", "refs/x/to"]])).toThrow(/borrows objects from elsewhere/);
    expect(measureRework(repo, "HEAD", "HEAD")).toBeUndefined();
  });

  it("git Orchid runs on an agent's command never lazy-fetches", () => {
    const { e, repo, blob } = promisorRepo();
    expect(agentGitOut(agentGitWhere(repo, [], {}), ["cat-file", "-p", blob])).toBeUndefined();
    expect(e.ran()).toBe("");
  });
});
