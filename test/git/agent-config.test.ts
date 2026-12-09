import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { execGit, historyCopy, ownerGlobalConfig } from "../../src/git/daemon-git.js";
import { agentConfig, agentGitOut, agentGitWhere } from "../../src/git/agent-git.js";
import { AGENT_GIT_CONFIG, safeGitConfig } from "../../src/git/safe.js";
import { measureRework } from "../../src/streams/rework.js";
import { bashPath, git, tempDir, tempRepo } from "../helpers.js";

/**
 * The owner-config reads (`git config --global --show-origin --list`), counted, and made to fail on demand:
 * proof that a good read is kept and a failed one is not (#369 review F1). Every other git passes
 * through. The setup files load the git modules before a test file's vi.mock could reach them, so
 * the git modules come from a fresh copy, with process.js wrapped; `starts` counts every git started.
 */
const ownerReads = { count: 0, fail: false, starts: 0 };
async function countedGit(): Promise<typeof import("../../src/git/daemon-git.js")> {
  vi.resetModules();
  vi.doMock("../../src/git/process.js", async (actual) => {
    const real = await actual<typeof import("../../src/git/process.js")>();
    const gitProcess = ((args: string[], options: Parameters<typeof real.gitProcess>[1]) => {
      ownerReads.starts++;
      if (args.includes("--global") && args.includes("--list")) {
        ownerReads.count++;
        if (ownerReads.fail) return { pid: 1, output: [], stdout: "", stderr: "fatal: bad config line 1 in file gitconfig", status: 128, signal: null };
      }
      return real.gitProcess(args, options);
    }) as typeof real.gitProcess;
    const gitProcessOut = ((args: string[], options: Parameters<typeof real.gitProcessOut>[1]) => {
      ownerReads.starts++;
      return real.gitProcessOut(args, options);
    }) as typeof real.gitProcessOut;
    return { ...real, gitProcess, gitProcessOut };
  });
  try {
    return await import("../../src/git/daemon-git.js");
  } finally {
    vi.doUnmock("../../src/git/process.js");
  }
}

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
    execGit(["-C", repo, ...c(`core.fsmonitor=${e.script}`), "status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.external=${e.script}`), ...c(`diff.x.textconv=${e.script}`), "diff"], { cwd: repo, encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.x.textconv=${e.script}`), "log", "-p", "-1"], { cwd: repo, encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.external=${e.script}`), "show", "HEAD"], { cwd: repo, encoding: "utf8" });
    execGit(["-C", repo, ...c(`diff.x.textconv=${e.script}`), "blame", "README.md"], { cwd: repo, encoding: "utf8" });
    execGit(["-C", repo, ...c("commit.gpgSign=true"), ...c(`gpg.program=${e.script}`), "commit", "-qam", "signed?"], { cwd: repo, encoding: "utf8" });
    execGit(["-C", repo, ...c("log.showSignature=true"), ...c(`gpg.program=${e.script}`), "log", "-1"], { cwd: repo, encoding: "utf8" });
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
    expect(agentConfig(where, "remote.pushdefault")).toEqual({ ok: true, out: "fork" });
    expect(agentConfig(where, "core.fsmonitor")).toEqual({ ok: true, out: e.script });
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

/**
 * The owner's global config, with every file it includes, as git reads it where the command works
 * (PR #283 round 3): the landing check and the overrides read it as data, never dropping an
 * `include` or an `includeIf` whose condition matches there.
 */
describe("the owner's global config is read with its includes, where git works (#317)", () => {
  /** A fake home whose global config includes one file plainly and one for repositories under `under`. */
  function ownerHome(under: string, plainly: string, conditional: string) {
    const home = tempDir();
    writeFileSync(path.join(home, "plain"), plainly);
    writeFileSync(path.join(home, "work"), conditional);
    const global = path.join(home, "gitconfig");
    writeFileSync(global, `[user]\n\tname = a\n\temail = a@b\n[include]\n\tpath = ${bashPath(path.join(home, "plain"))}\n[includeIf "gitdir:${bashPath(under)}/"]\n\tpath = ${bashPath(path.join(home, "work"))}\n`);
    return global;
  }

  function withGlobal<T>(global: string, fn: () => T): T {
    const was = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      return fn();
    } finally {
      if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = was;
    }
  }

  it("refuses at landing an owner alias from an included file and from an includeIf gitdir file", async () => {
    const { landsOnBase } = await import("../../src/streams/landing.js");
    const repo = tempRepo();
    const up = path.join(tempDir(), "up.git");
    git(tempDir(), "init", "-q", "--bare", up);
    git(repo, "remote", "add", "origin", up);
    const global = ownerHome(path.dirname(repo), "[alias]\n\tship = push origin HEAD:main\n", "[alias]\n\tship2 = push origin HEAD:main\n");
    withGlobal(global, () => {
      expect(landsOnBase("git ship", repo, "main", "origin", { repo })).toBe("git ship");
      expect(landsOnBase("git ship2", repo, "main", "origin", { repo })).toBe("git ship2");
    });
  });

  it("matches an includeIf gitdir against an agent's own place, not Orchid's mirror of it", async () => {
    const { addStreamWorktree, worktreesRoot } = await import("../../src/git/admin.js");
    const { globalConfigValues } = await import("../../src/git/daemon-git.js");
    const repo = tempRepo();
    addStreamWorktree(repo, "s1", "orchid/s1", "HEAD");
    const place = path.join(worktreesRoot(repo), "s1");
    const global = ownerHome(worktreesRoot(repo), "", "[alias]\n\tship3 = push origin HEAD:main\n");
    // Orchid's probes of the place read its mirror, under the project: the condition names the place.
    // In Orchid's spelling (fromGit, as gitDirOf reads it): Git for Windows prints C:/Users/...
    const { fromGit } = await import("../../src/git/reported-path.js");
    const gitDir = fromGit(agentGitOut(agentGitWhere(place, [], {}), ["rev-parse", "--absolute-git-dir"]) ?? "");
    expect(gitDir).toContain(path.join(".orchid", "mirrors"));
    withGlobal(global, () => {
      expect(globalConfigValues("alias.ship3", gitDir)).toEqual(["push origin HEAD:main"]);
      expect(globalConfigValues("alias.ship3", path.join(repo, ".git"))).toEqual([]);
    });
  });

  it("reads push.default from an includeIf gitdir file", async () => {
    const { landsOnBase } = await import("../../src/streams/landing.js");
    const repo = tempRepo();
    const up = path.join(tempDir(), "up.git");
    git(tempDir(), "init", "-q", "--bare", up);
    git(repo, "remote", "add", "origin", up);
    git(repo, "checkout", "-q", "-b", "feat");
    // On feat, a plain push sends feat (simple); with matching it also sends main.
    git(repo, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", "f");
    const global = ownerHome(path.dirname(repo), "", "[push]\n\tdefault = matching\n");
    withGlobal(global, () => expect(landsOnBase("git push origin", repo, "main", "origin", { repo })).toBe("git push origin"));
  });

  it("keeps the owner's core.sshCommand and commit.gpgSign from an included file", async () => {
    const { hardened } = await import("../../src/git/daemon-git.js");
    const repo = tempRepo();
    const global = ownerHome(path.dirname(repo), "[core]\n\tsshCommand = ssh -i ~/.ssh/work\n", "[commit]\n\tgpgSign = true\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    expect(new Map(safeGitConfig(env, ownerGlobalConfig(env))).get("core.sshCommand")).toBe("ssh -i ~/.ssh/work");
    const args = hardened(["status"], env, repo).join(" ");
    expect(args).toContain("core.sshCommand=ssh -i ~/.ssh/work");
    expect(args).toContain("commit.gpgSign=true");
    // Elsewhere the includeIf does not match.
    expect(hardened(["status"], env, tempRepo()).join(" ")).toContain("commit.gpgSign=false");
  });

  it("caches nothing when an include names a file it cannot place as git would (PR #283 round 5)", async () => {
    const { ownerConfigFiles } = await import("../../src/git/daemon-git.js");
    const home = tempDir();
    const global = path.join(home, "gitconfig");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    writeFileSync(global, `[include]\n\tpath = ~/mine\n`);
    expect(ownerConfigFiles(env)).toContain(path.join(process.env.HOME!, "mine"));
    // `~user/` is that user's home and `%(prefix)/` git's install folder: Orchid reads them again every time.
    // A file under the user's home that no host has, so git's own read of it never decides the answer.
    for (const named of [`~${userInfo().username}/orchid-no-such-include-${process.pid}`, "%(prefix)/etc/gitconfig-work"]) {
      writeFileSync(global, `[include]\n\tpath = ${named}\n`);
      expect(ownerConfigFiles(env), named).toBeUndefined();
      writeFileSync(global, `[includeIf "gitdir:/nowhere/"]\n\tpath = ${named}\n`);
      expect(ownerConfigFiles(env), named).toBeUndefined();
    }
  });

  it("caches nothing when git cannot read the owner's config, and caches an empty one when there is none", async () => {
    const { ownerConfigFiles } = await import("../../src/git/daemon-git.js");
    const home = tempDir();
    const global = path.join(home, "gitconfig");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    // No global file at all: an empty config, with the file listed so making it later counts as a change.
    expect(ownerConfigFiles(env)).toEqual([global]);
    // A line git cannot parse fails git's own read on every OS: Orchid cannot know what it depends on.
    writeFileSync(global, `[include\n\tpath = x\n`);
    expect(ownerConfigFiles(env)).toBeUndefined();
  });

  it("places `~\\` as a home path on Windows only (PR #283 round 7)", async () => {
    const { includedFile } = await import("../../src/git/daemon-git.js");
    const origin = path.join(path.sep, "cfg", "gitconfig");
    const HOME = path.join(path.sep, "home", "me");
    expect(includedFile("~\\mine", origin, HOME, "win32")).toBe(path.join(HOME, "mine"));
    expect(includedFile("~/mine", origin, HOME, "win32")).toBe(path.join(HOME, "mine"));
    expect(includedFile("~/mine", origin, HOME, "linux")).toBe(path.join(HOME, "mine"));
    // Elsewhere `~\mine` is the home of a user named `\mine`: not placed.
    expect(includedFile("~\\mine", origin, HOME, "linux")).toBeUndefined();
    expect(includedFile("~bob/x", origin, HOME, "win32")).toBeUndefined();
    expect(includedFile("%(prefix)/etc/x", origin, HOME, "win32")).toBeUndefined();
    expect(includedFile("rel", origin, HOME, "linux")).toBe(path.join(path.dirname(origin), "rel"));
  });

  it("keeps the owner's values only while the files they came from are unchanged, mtime put back or not (#367)", () => {
    const repo = tempRepo();
    const global = ownerHome(path.dirname(repo), "[core]\n\tsshCommand = ssh -i aaa\n", "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const ssh = () => new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo }))).get("core.sshCommand");
    // The clock a minute ahead: what the test wrote is old enough for the cache to keep.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      expect(ssh()).toBe("ssh -i aaa");
      expect(ssh()).toBe("ssh -i aaa");
      const plain = path.join(path.dirname(global), "plain");
      const { mtime } = statSync(plain);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      // Same size, mtime put back: only the ctime tells.
      writeFileSync(plain, "[core]\n\tsshCommand = ssh -i bbb\n");
      utimesSync(plain, mtime, mtime);
      expect(ssh()).toBe("ssh -i bbb");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the owner's config once while its files are unchanged, and once more after one changes (#369 review)", async () => {
    const { ownerGlobalConfig } = await countedGit();
    const repo = tempRepo();
    const global = ownerHome(path.dirname(repo), "[core]\n\tsshCommand = ssh -i aaa\n", "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const ssh = () => new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo }))).get("core.sshCommand");
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      const before = ownerReads.count;
      expect(ssh()).toBe("ssh -i aaa");
      // With no location: once, then once more with the includes it found stamped (#437). It has an
      // includeIf, so where git works matters: once there, its includes already known.
      expect(ownerReads.count).toBe(before + 3);
      expect(ssh()).toBe("ssh -i aaa");
      expect(ssh()).toBe("ssh -i aaa");
      expect(ownerReads.count).toBe(before + 3);
      // The global config itself rewritten (its size too): read once more in each place, then kept again.
      writeFileSync(global, `${readFileSync(global, "utf8")}[core]\n\tsshCommand = ssh -i bbbb\n`);
      vi.setSystemTime(Date.now() + 60_000);
      expect(ssh()).toBe("ssh -i bbbb");
      expect(ssh()).toBe("ssh -i bbbb");
      expect(ownerReads.count).toBe(before + 5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts one git per git Orchid runs in a new place, the owner's config read once for all of them when no includeIf makes the place matter (#437)", async () => {
    const { execGit, ownerGlobalConfig } = await countedGit();
    const home = tempDir();
    const global = path.join(home, "gitconfig");
    writeFileSync(global, "[core]\n\tsshCommand = ssh -i aaa\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const repos = [tempRepo(), tempRepo(), tempRepo()];
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      // What this copy of the modules reads once per process (Windows' carried system settings), read before counting.
      const other = path.join(home, "other");
      writeFileSync(other, "");
      execGit(["rev-parse", "--git-dir"], { cwd: tempRepo(), env: { ...env, GIT_CONFIG_GLOBAL: other }, encoding: "utf8" });
      const reads = ownerReads.count;
      const starts = ownerReads.starts;
      for (const repo of repos) {
        expect(execGit(["rev-parse", "--git-dir"], { cwd: repo, env, encoding: "utf8" })).toBeTruthy();
        expect(new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo, gitDir: path.join(repo, ".git") }))).get("core.sshCommand")).toBe("ssh -i aaa");
      }
      // Each git Orchid ran is one process, and the owner's config was read once for every place:
      // never one or two more processes per git start (on Windows each costs tens of ms).
      expect(ownerReads.count - reads).toBe(1);
      expect(ownerReads.starts - starts).toBe(repos.length + 1);
      // With an includeIf, the place matters: read once per place, its includes already known.
      writeFileSync(global, `[core]\n\tsshCommand = ssh -i aaa\n[includeIf "gitdir:${bashPath(repos[0]!)}/"]\n\tpath = ${bashPath(path.join(home, "work"))}\n`);
      writeFileSync(path.join(home, "work"), "[core]\n\tsshCommand = ssh -i work\n");
      vi.setSystemTime(Date.now() + 60_000);
      const again = ownerReads.count;
      const ssh = (repo: string) => new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo }))).get("core.sshCommand");
      expect(repos.map(ssh)).toEqual(["ssh -i work", "ssh -i aaa", "ssh -i aaa"]);
      expect(repos.map(ssh)).toEqual(["ssh -i work", "ssh -i aaa", "ssh -i aaa"]);
      // With no location twice (the include it found, then stamped), then once per place.
      expect(ownerReads.count - again).toBe(2 + repos.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads per place when the only includeIf is `onbranch:`, its HEAD stamped (#437 review)", async () => {
    const { ownerGlobalConfig } = await countedGit();
    const home = tempDir();
    const global = path.join(home, "gitconfig");
    writeFileSync(path.join(home, "signed"), "[commit]\n\tgpgSign = true\n");
    writeFileSync(global, `[includeIf "onbranch:signed"]\n\tpath = ${bashPath(path.join(home, "signed"))}\n`);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const repo = tempRepo();
    const gitDir = path.join(repo, ".git");
    const sign = () => new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo, gitDir }))).get("commit.gpgSign");
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      // Not on the branch: the include does not match, and never with no location.
      expect(sign()).toBe("false");
      expect(sign()).toBe("false");
      // On the branch, in the same place: HEAD changed, so it is read again, and matches.
      git(repo, "checkout", "-q", "-b", "signed");
      vi.setSystemTime(Date.now() + 60_000);
      expect(sign()).toBe("true");
      // Another place, not on the branch, gets its own answer, not this one.
      const other = tempRepo();
      expect(new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: other, gitDir: path.join(other, ".git") }))).get("commit.gpgSign")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads per place when the only includeIf is `hasconfig:remote.*.url:` (#437 review)", async () => {
    const { ownerGlobalConfig } = await countedGit();
    const home = tempDir();
    const global = path.join(home, "gitconfig");
    writeFileSync(path.join(home, "work"), "[core]\n\tsshCommand = ssh -i work\n");
    writeFileSync(global, `[core]\n\tsshCommand = ssh -i home\n[includeIf "hasconfig:remote.*.url:https://work.example/**"]\n\tpath = ${bashPath(path.join(home, "work"))}\n`);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const work = tempRepo();
    git(work, "remote", "add", "origin", "https://work.example/team/repo.git");
    const plain = tempRepo();
    const ssh = (repo: string) => new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo }))).get("core.sshCommand");
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      const reads = ownerReads.count;
      // git's `config --global` reads no repository config, so `hasconfig:` matches nowhere in it
      // (git 2.55): the answer is git's own in both places. What it must not be is one read for all.
      for (let i = 0; i < 2; i++) expect([ssh(plain), ssh(work)]).toEqual(["ssh -i home", "ssh -i home"]);
      // With no location (its includes found, then stamped), then once in each place.
      expect(ownerReads.count - reads).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never keeps a failed read of the owner's values, though their files were found (#369 review)", async () => {
    const { ownerGlobalConfig } = await countedGit();
    const repo = tempRepo();
    const global = ownerHome(path.dirname(repo), "[core]\n\tsshCommand = ssh -i aaa\n", "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const read = () => ownerGlobalConfig(env, { cwd: repo });
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 60_000);
    try {
      ownerReads.fail = true;
      const before = ownerReads.count;
      expect(read).toThrow(/runs no git with it/);
      expect(read).toThrow(/runs no git with it/);
      // Read on each call (with no location, which every place starts from): nothing was kept.
      expect(ownerReads.count).toBe(before + 2);
      ownerReads.fail = false;
      // The read works again: with no location twice (its includes found, then stamped), once where git works; kept from then on.
      expect(new Map(safeGitConfig(env, read())).get("core.sshCommand")).toBe("ssh -i aaa");
      expect(new Map(safeGitConfig(env, read())).get("core.sshCommand")).toBe("ssh -i aaa");
      expect(ownerReads.count).toBe(before + 5);
    } finally {
      ownerReads.fail = false;
      vi.useRealTimers();
    }
  });

  it("reads the owner's values again once the global config or a file it includes changes (#317, class 3)", () => {
    const repo = tempRepo();
    const global = ownerHome(path.dirname(repo), "[core]\n\tsshCommand = ssh -i one\n", "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const ssh = () => new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo }))).get("core.sshCommand");
    expect(ssh()).toBe("ssh -i one");
    // The included file changes (its size too, so a coarse clock cannot hide it).
    writeFileSync(path.join(path.dirname(global), "plain"), "[core]\n\tsshCommand = ssh -i two-two\n");
    expect(ssh()).toBe("ssh -i two-two");
    // A file the conditional include names, empty until now.
    writeFileSync(path.join(path.dirname(global), "work"), "[commit]\n\tgpgSign = true\n");
    expect(new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo, gitDir: path.join(repo, ".git") }))).get("commit.gpgSign")).toBe("true");
    writeFileSync(path.join(path.dirname(global), "work"), "");
    expect(new Map(safeGitConfig(env, ownerGlobalConfig(env, { cwd: repo, gitDir: path.join(repo, ".git") }))).get("commit.gpgSign")).toBe("false");
  });
});

describe("git Orchid runs for an agent finds no bare repository on its own (#317)", () => {
  /** A folder of plain files that git would take for a bare repository, whose config names a program. */
  function plantedBare() {
    const e = evil();
    const dir = tempDir();
    git(dir, "init", "-q", "--bare", "planted");
    const bare = path.join(dir, "planted");
    writeFileSync(path.join(bare, "config"), readFileSync(path.join(bare, "config"), "utf8") + `[core]\n\tfsmonitor = ${e.script}\n[alias]\n\tship = push origin HEAD:main\n`);
    mkdirSync(path.join(bare, "sub"));
    return { e, bare };
  }

  it("the fixture: plain git in it opens the planted repository", () => {
    const { bare } = plantedBare();
    expect(git(path.join(bare, "sub"), "config", "alias.ship")).toBe("push origin HEAD:main");
  });

  it("agentRepoGit's probes and the shell walk's premise: safe.bareRepository=explicit", () => {
    const { e, bare } = plantedBare();
    const where = agentGitWhere(path.join(bare, "sub"), [], {});
    expect(agentGitOut(where, ["config", "alias.ship"])).toBeUndefined();
    expect(agentGitOut(where, ["status"])).toBeUndefined();
    expect(e.ran()).toBe("");
    // Agents' own git has it too, so discovery never lands on one the walk in git-repo.ts did not judge.
    expect(AGENT_GIT_CONFIG).toContainEqual(["safe.bareRepository", "explicit"]);
    // Named explicitly, it still opens.
    expect(agentGitOut(agentGitWhere(bare, [{ name: "--git-dir", value: bare }], {}), ["config", "alias.ship"])).toBe("push origin HEAD:main");
  });
});
