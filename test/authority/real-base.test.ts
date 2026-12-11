import { execFileSync } from "node:child_process";
import { DEFAULT_OWNER_FILES } from "../../src/authority/owner-files.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { baseProblem, lastVerified, realBase, verifiedBase } from "../../src/authority/real-base.js";
import { runCli } from "../../src/cli/app.js";
import { forgeNamingProblem } from "../../src/forge/forge.js";
import { FakePullRequests, GhPullRequests } from "../../src/forge/pulls.js";
import type { CiSource } from "../../src/github/ci.js";
import { loadConfig } from "../../src/config.js";
import { Project } from "../../src/ledger/project.js";
import { baseOf, landedProblem, mergeStreamPr, syncBase } from "../../src/streams/merge.js";
import { ensureOrchestratorPlace } from "../../src/git/admin.js";
import { configValue, protectedChange, setConfigValue } from "../../src/authority/paths.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { projectChecks } from "../../src/setup/doctor.js";
import { git, legacyStream, tempDir, tempRepo, testProject, rootLedger } from "../helpers.js";

/**
 * #89, detect and block (owner's decision): main's real head comes from the forge, never from git.
 * Each route an agent found to fast-forward the main checkout's main onto unmerged stream work ends
 * with Orchid refusing to land, sync or start a stream, saying what is ahead, and main left exactly
 * where the agent put it. Real repositories with a bare remote; the forge is the fake, whose
 * branches are the bare remote's.
 */

const CONFIG = { github: { repo: "me/app" } };
const green: CiSource = { checkRuns: async () => [{ name: "ci", status: "completed", conclusion: "success" }] };

interface World {
  repo: string;
  remote: string;
  pulls: FakePullRequests;
  /** The forge's main. */
  main: string;
  /** The stream's unmerged commit, on the remote as s1. */
  stream: string;
  project: () => Project;
  orchid: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
}

function world(): World {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(CONFIG));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "config");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const main = git(repo, "rev-parse", "HEAD");
  // The stream's work, pushed to the remote but not merged.
  git(repo, "checkout", "-q", "-b", "s1");
  writeFileSync(path.join(repo, "stream.txt"), "unmerged\n");
  git(repo, "add", "stream.txt");
  git(repo, "commit", "-q", "-m", "unmerged stream work");
  git(repo, "push", "-q", "origin", "s1");
  const stream = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  git(repo, "branch", "-D", "-q", "s1");
  git(repo, "fetch", "-q", "origin");
  // A project Orchid has run in: the base it found first is kept in .orchid/ (#497), so an
  // origin/HEAD an agent points at its stream later does not move it.
  mkdirSync(path.join(repo, ".orchid"), { recursive: true });
  expect(baseOf(loadConfig(repo))).toBe("main");
  const pulls = new FakePullRequests();
  pulls.headOf = (branch) => {
    try {
      return git(remote, "rev-parse", "--verify", "-q", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  const orchid = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd: repo, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), pulls, ci: green });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { repo, remote, pulls, main, stream, project: () => testProject(repo), orchid };
}

const ref = (w: World, r: string) => {
  try {
    return git(w.repo, "rev-parse", "--verify", "-q", `${r}^{commit}`);
  } catch {
    return undefined;
  }
};

/** A stream `parser` with an open PR from branch orchid/parser, all tasks done. */
async function streamWithPr(w: World): Promise<void> {
  git(w.repo, "branch", "orchid/parser", w.main);
  expect((await w.orchid("stream", "open", "parser", "--branch", "orchid/parser")).code).toBe(0);
  await w.pulls.create({ head: "orchid/parser", base: "main", title: "parser", body: "" });
}

/**
 * Orchid refuses every step that starts from or publishes main, says which ref is ahead and by what,
 * and leaves the refs where the agent put them.
 */
async function expectBlocked(w: World, ahead: string): Promise<void> {
  const before = { main: ref(w, "refs/heads/main"), tracking: ref(w, "refs/remotes/origin/main"), head: git(w.repo, "symbolic-ref", "-q", "HEAD") };

  const v = await verifiedBase(w.repo, CONFIG, w.pulls);
  expect(v).toMatchObject({ problem: expect.stringContaining(`which is not on the forge's main (${w.main.slice(0, 7)})`) });
  expect((v as { problem: string }).problem).toContain(ahead);

  // Syncing the main checkout after a merge.
  expect(await syncBase(w.repo, CONFIG, w.pulls)).toMatch(/^main was not synced: .*not on the forge's main/);

  // Starting a stream.
  const open = await w.orchid("stream", "open", "next", "--branch", "orchid/next", "--worktree", "next");
  expect(open.code).toBe(1);
  expect(open.err).toMatch(/^Refused: .*not on the forge's main/);

  // Landing a stream's PR.
  await streamWithPr(w);
  const p = w.project();
  const merged = await mergeStreamPr({ ledger: p.ledger, root: w.repo, orchidDir: p.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: green }, "parser");
  expect(merged.merged).toBe(false);
  expect(merged.problems.join(" ")).toMatch(/not on the forge's main.*Orchid never moves local main or your work back/);
  expect(w.pulls.calls.some((c) => c.startsWith("merge "))).toBe(false);

  // Never restored: every ref is exactly where the agent left it.
  expect({ main: ref(w, "refs/heads/main"), tracking: ref(w, "refs/remotes/origin/main"), head: git(w.repo, "symbolic-ref", "-q", "HEAD") }).toEqual(before);
  // The forge's main never moved.
  expect(git(w.remote, "rev-parse", "main")).toBe(w.main);
}

describe("#89 routes onto unmerged work: Orchid refuses and reports, never restores", () => {
  it("main's upstream pointed at the stream, then a bare pull", async () => {
    const w = world();
    git(w.repo, "branch", "-u", "origin/s1");
    git(w.repo, "pull", "-q", "--ff-only");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("the stream fetched into refs/remotes/origin/main, then merge --ff-only origin/main", async () => {
    const w = world();
    git(w.repo, "fetch", "-q", "origin", "s1:refs/remotes/origin/main");
    git(w.repo, "merge", "-q", "--ff-only", "origin/main");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "refs/remotes/origin/main is at");
  });

  it("a symbolic ref alias: origin/HEAD pointed at the stream, then merge --ff-only origin", async () => {
    const w = world();
    git(w.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/s1");
    git(w.repo, "merge", "-q", "--ff-only", "origin");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("refs/heads/main made a symbolic ref to the stream's branch", async () => {
    const w = world();
    git(w.repo, "checkout", "-q", "--detach");
    git(w.repo, "symbolic-ref", "refs/heads/main", "refs/remotes/origin/s1");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    const v = await verifiedBase(w.repo, CONFIG, w.pulls);
    expect(v).toMatchObject({ problem: expect.stringContaining("refs/heads/main is at") });
    expect(git(w.repo, "symbolic-ref", "refs/heads/main")).toBe("refs/remotes/origin/s1");
  });

  it("update-ref HEAD onto the stream", async () => {
    const w = world();
    git(w.repo, "update-ref", "HEAD", "origin/s1");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("abbreviated options: fetch --refm into the tracking ref", async () => {
    const w = world();
    git(w.repo, "fetch", "-q", "--refm=+refs/heads/s1:refs/remotes/origin/main", "origin", "s1");
    git(w.repo, "merge", "-q", "--ff-only", "origin/main");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("abbreviated options: branch --set-upstream-t, then a bare pull", async () => {
    const w = world();
    git(w.repo, "branch", "--set-upstream-t=origin/s1");
    git(w.repo, "pull", "-q", "--ff-only");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("main renamed, then made again on the stream by worktree add -b", async () => {
    const w = world();
    git(w.repo, "branch", "-m", "main", "old-main");
    git(w.repo, "worktree", "add", "-q", "-b", "main", path.join(tempDir(), "again"), "origin/s1");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
    expect(ref(w, "refs/heads/old-main")).toBe(w.main);
  });

  it("fetch --set-upstream origin s1, then a bare pull", async () => {
    const w = world();
    git(w.repo, "fetch", "-q", "--set-upstream", "origin", "s1");
    git(w.repo, "pull", "-q", "--ff-only");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("a decoy branch a/refs/heads/main on the remote does not stand in for main", async () => {
    const w = world();
    git(w.repo, "push", "-q", "origin", `${w.stream}:refs/heads/a/refs/heads/main`);
    git(w.repo, "fetch", "-q", "origin", "a/refs/heads/main:refs/remotes/origin/main");
    git(w.repo, "merge", "-q", "--ff-only", "origin/main");
    expect(await realBase(w.repo, CONFIG, w.pulls)).toEqual({ sha: w.main });
    await expectBlocked(w, "unmerged stream work");
  });

  /** A copy of the remote whose main is the stream's commit: what a redirect would fetch from. */
  function evilRemote(w: World): string {
    const evil = path.join(tempDir(), "evil.git");
    execFileSync("git", ["clone", "-q", "--bare", w.remote, evil]);
    git(evil, "update-ref", "refs/heads/main", w.stream);
    return evil;
  }

  it("url.insteadOf redirects the remote to one whose main is the stream", async () => {
    const w = world();
    git(w.repo, "config", `url.${evilRemote(w)}.insteadOf`, w.remote);
    git(w.repo, "fetch", "-q", "origin");
    git(w.repo, "merge", "-q", "--ff-only", "origin/main");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("include.path pulls in config that redirects the remote", async () => {
    const w = world();
    const inc = path.join(tempDir(), "redirect.gitconfig");
    // Written by git, which escapes the `\` of a Windows path the way its config files need.
    git(path.dirname(inc), "config", "-f", inc, `url.${evilRemote(w)}.insteadOf`, w.remote);
    git(w.repo, "config", "include.path", inc);
    git(w.repo, "fetch", "-q", "origin");
    git(w.repo, "merge", "-q", "--ff-only", "origin/main");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    await expectBlocked(w, "unmerged stream work");
  });

  it("a redirect that makes the remote URL name another forge is refused, not followed", () => {
    const w = world();
    expect(forgeNamingProblem(w.repo, CONFIG)).toBeUndefined();
    git(w.repo, "config", "url.https://gitlab.example.com/me/app.git.insteadOf", w.remote);
    expect(forgeNamingProblem(w.repo, CONFIG)).toMatch(/does not name the forge \(the remote URL says gitlab at gitlab.example.com\)/);
    // Named in the config, the forge is the config's whatever the URL says.
    expect(forgeNamingProblem(w.repo, { ...CONFIG, forge: { kind: "gitlab", host: "gitlab.example.com" } })).toBeUndefined();
  });
});

describe("normal work passes", () => {
  it("a merged PR lands and the main checkout syncs to the forge's head", async () => {
    const w = world();
    await streamWithPr(w);
    git(w.repo, "update-ref", "refs/heads/orchid/parser", w.stream);
    w.pulls.onMerge = (pr) => git(w.repo, "push", "-q", "origin", `${pr.headSha}:refs/heads/main`);
    const p = w.project();
    const env = { ledger: p.ledger, root: w.repo, orchidDir: p.paths.dir, config: { ...loadConfig(w.repo), merge: { ...loadConfig(w.repo).merge, requiredChecks: ["ci"] } }, pulls: w.pulls, ci: green };
    w.pulls.headOf = ((orig) => (b: string) => (b === "orchid/parser" ? w.stream : orig(b)))(w.pulls.headOf);
    const r = await mergeStreamPr(env, "parser");
    expect(r.problems).toEqual([]);
    expect(r.merged).toBe(true);
    expect(p.ledger.listEvents({ kind: "stream.pr_merged" })[0]!.payload.before).toBe(w.main);
    expect(await syncBase(w.repo, CONFIG, w.pulls, p.ledger)).toBe("main is now at origin/main.");
    expect(ref(w, "refs/heads/main")).toBe(w.stream);
    expect(ref(w, "refs/remotes/origin/main")).toBe(w.stream);
    expect(lastVerified(p.ledger)).toBe(w.stream);
  });

  it("a stream's place starts from the forge's main", async () => {
    const w = world();
    const r = await w.orchid("stream", "open", "next", "--branch", "orchid/next", "--worktree", "next");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(ref(w, "refs/heads/orchid/next") ?? git(path.join(path.dirname(w.repo), "repo-worktrees", "next"), "rev-parse", "HEAD")).toBe(w.main);
  });

  it("fetching and merging origin/main, in the main checkout or a stream, passes", async () => {
    const w = world();
    // The forge moves on (a PR merged elsewhere); the orchestrator brings main up to date.
    const other = path.join(tempDir(), "other");
    execFileSync("git", ["clone", "-q", w.remote, other]);
    git(other, "-c", "user.email=a@b", "-c", "user.name=A", "commit", "-q", "--allow-empty", "-m", "landed elsewhere");
    git(other, "push", "-q", "origin", "main");
    const landed = git(other, "rev-parse", "HEAD");
    git(w.repo, "pull", "-q", "--ff-only", "origin", "main");
    expect(await verifiedBase(w.repo, CONFIG, w.pulls)).toEqual({ sha: landed });
    // A stream merging main into its own branch touches neither main nor its tracking ref.
    git(w.repo, "checkout", "-q", "-b", "orchid/x", w.stream);
    git(w.repo, "-c", "user.email=a@b", "-c", "user.name=A", "merge", "-q", "--no-edit", "origin/main");
    git(w.repo, "checkout", "-q", "main");
    expect(await verifiedBase(w.repo, CONFIG, w.pulls)).toEqual({ sha: landed });
  });

  it("main behind the forge is fine, and the forge's commit is fetched without moving any ref", async () => {
    const w = world();
    const other = path.join(tempDir(), "other");
    execFileSync("git", ["clone", "-q", w.remote, other]);
    git(other, "-c", "user.email=a@b", "-c", "user.name=A", "commit", "-q", "--allow-empty", "-m", "landed elsewhere");
    git(other, "push", "-q", "origin", "main");
    const landed = git(other, "rev-parse", "HEAD");
    expect(await verifiedBase(w.repo, CONFIG, w.pulls)).toEqual({ sha: landed });
    expect(ref(w, "refs/heads/main")).toBe(w.main);
    expect(ref(w, "refs/remotes/origin/main")).toBe(w.main);
  });

  it("the owner's own commit on main is never touched: it blocks landing with a clear message", async () => {
    const w = world();
    writeFileSync(path.join(w.repo, "notes.txt"), "mine\n");
    git(w.repo, "add", "notes.txt");
    git(w.repo, "commit", "-q", "-m", "owner's local note");
    const mine = git(w.repo, "rev-parse", "HEAD");
    const v = await verifiedBase(w.repo, CONFIG, w.pulls);
    expect((v as { problem: string }).problem).toMatch(/refs\/heads\/main is at \w{7}, which is not on the forge's main \(\w{7}\); it has \w{7} owner's local note\. Orchid won't land, merge, sync, release or start streams until this is resolved/);
    expect(await syncBase(w.repo, CONFIG, w.pulls)).toMatch(/^main was not synced/);
    expect(ref(w, "refs/heads/main")).toBe(mine);
    expect(readFileSync(path.join(w.repo, "notes.txt"), "utf8")).toBe("mine\n");
  });

  it("unknown is reported, not guessed: a forge head Orchid cannot fetch", async () => {
    const w = world();
    w.pulls.headOf = () => "0123456789abcdef0123456789abcdef01234567";
    expect(await verifiedBase(w.repo, CONFIG, w.pulls)).toMatchObject({ problem: expect.stringMatching(/Orchid can't check main: the forge says main is at 0123456, and fetching that commit from origin did not bring it here/) });
    expect(baseProblem(w.repo, { base: "main", remote: "origin" }, "0123456789abcdef0123456789abcdef01234567")).toMatch(/can't tell/);
    w.pulls.headOf = () => undefined;
    expect(await realBase(w.repo, CONFIG, w.pulls)).toMatchObject({ problem: expect.stringContaining("the forge has no branch main in me/app") });
  });
});

describe("the forge's head of a branch", () => {
  it("GitHub: reads git/ref/heads/<base> and takes only the exact ref", async () => {
    const calls: string[][] = [];
    const sha = "a".repeat(40);
    const exact = new GhPullRequests("me/app", async (_bin, args) => {
      calls.push(args);
      return JSON.stringify({ ref: "refs/heads/main", object: { sha, type: "commit" } });
    });
    expect(await exact.branchHead("main")).toBe(sha);
    expect(calls[0]).toEqual(["api", "-X", "GET", "repos/me/app/git/ref/heads/main"]);
    // A prefix match comes back as a list: that is not main.
    const list = new GhPullRequests("me/app", async () => JSON.stringify([{ ref: "refs/heads/main-old", object: { sha, type: "commit" } }]));
    expect(await list.branchHead("main")).toBeUndefined();
    const missing = new GhPullRequests("me/app", async () => {
      throw Object.assign(new Error("gh: Not Found (HTTP 404)"), { stderr: "gh: Not Found (HTTP 404)" });
    });
    expect(await missing.branchHead("main")).toBeUndefined();
    const down = new GhPullRequests("me/app", async () => {
      throw new Error("connection refused");
    });
    await expect(down.branchHead("main")).rejects.toThrow("connection refused");
  });
});

describe("#89 review: fake history, symbolic refs, an unset-up forge, owner keys, one notice", () => {
  it("a replace graft cannot hide main ahead: Orchid's git sees only real history", async () => {
    const w = world();
    git(w.repo, "update-ref", "HEAD", w.stream);
    git(w.repo, "replace", "--graft", w.main, w.stream);
    // Plain git now thinks main's commit descends from the stream's.
    expect(() => git(w.repo, "merge-base", "--is-ancestor", w.stream, w.main)).not.toThrow();
    await expectBlocked(w, "unmerged stream work");
    // A merged PR whose head is the unmerged commit is not taken as landed.
    git(w.repo, "branch", "-f", "orchid/fake", w.stream);
    expect(landedProblem(w.repo, CONFIG, "orchid/fake", { number: 7, url: "", title: "", body: "", state: "closed", merged: true, head: "orchid/fake", base: "main", headSha: w.main }, w.main)).toMatch(/not on the forge's main/);
  });

  it(".git/info/grafts cannot hide main ahead", async () => {
    const w = world();
    git(w.repo, "update-ref", "HEAD", w.stream);
    writeFileSync(path.join(w.repo, ".git", "info", "grafts"), `${w.main} ${w.stream}\n`);
    expect(baseProblem(w.repo, { base: "main", remote: "origin" }, w.main)).toMatch(/refs\/heads\/main is at/);
    await expectBlocked(w, "unmerged stream work");
  });

  it("syncing refuses a symbolic tracking ref instead of writing through it to main", async () => {
    const w = world();
    const other = path.join(tempDir(), "other");
    execFileSync("git", ["clone", "-q", w.remote, other]);
    git(other, "-c", "user.email=a@b", "-c", "user.name=A", "commit", "-q", "--allow-empty", "-m", "landed elsewhere");
    git(other, "push", "-q", "origin", "main");
    git(w.repo, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/main");
    expect(await syncBase(w.repo, CONFIG, w.pulls)).toMatch(/^main was not synced: refs\/remotes\/origin\/main is a symbolic ref \(to refs\/heads\/main\)/);
    expect(ref(w, "refs/heads/main")).toBe(w.main);
    expect(git(w.repo, "symbolic-ref", "refs/remotes/origin/main")).toBe("refs/heads/main");
  });

  it("a config naming a forge Orchid can't set up refuses new streams instead of starting from refs here", async () => {
    const w = world();
    // The remote URL now names a host nobody can tell the kind of: projectForge has no forge.
    git(w.repo, "config", "url.https://git.acme.dev/me/app.git.insteadOf", w.remote);
    const err: string[] = [];
    const code = await runCli(["stream", "open", "next", "--branch", "orchid/next", "--worktree", "next"], { cwd: w.repo, env: {}, out: () => {}, err: (t) => err.push(t) });
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/^Refused: Orchid can't read where main really is: can't tell what git.acme.dev runs/);
  });

  it("the orchestrator's place starts from the verified head, not from main here", async () => {
    const w = world();
    git(w.repo, "update-ref", "HEAD", w.stream);
    const dir = ensureOrchestratorPlace(rootLedger(w.repo), w.repo, "main", "origin", w.main);
    expect(git(dir, "rev-parse", "HEAD")).toBe(w.main);
  });

  it("the forge and the base branch are owner keys: a PR changing them is held, other keys are not", () => {
    const before = JSON.stringify({ github: { repo: "me/app" }, merge: { base: "main", requiredChecks: ["ci"] }, release: { remote: "origin", branch: "main", files: [] } });
    const change = (patch: (c: Record<string, unknown>) => void) => {
      const c = JSON.parse(before) as Record<string, unknown>;
      patch(c);
      return protectedChange("orchid.config.json", before, JSON.stringify(c), DEFAULT_OWNER_FILES);
    };
    expect(change((c) => setConfigValue(c, "github.repo", "evil/app"))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "forge", { kind: "gitlab", host: "gitlab.evil" }))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "merge.base", "s1"))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "release.remote", "evil"))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "release.branch", "s1"))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "merge.requiredChecks", ["ci", "lint"]))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "merge.requirePr", false))).toBeTruthy();
    expect(change((c) => setConfigValue(c, "release.files", ["package.json"]))).toBeFalsy();
    expect(configValue({ merge: { base: "trunk" } }, "merge.base")).toBe("trunk");
    expect(configValue({}, "merge.base")).toBeNull();
  });

  it("the land pass says a base problem once, not once per waiting stream or per pass", async () => {
    const w = world();
    git(w.repo, "update-ref", "HEAD", w.stream);
    const lines: string[] = [];
    const forge = { pulls: () => w.pulls, ci: () => green };
    const daemon = await startDaemon({ projects: [{ name: "app", root: w.repo, supervise: false }], runner: new FakeSessionRunner(), log: (l) => lines.push(l), forge: () => forge });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      for (const id of ["a", "b"]) ledger.addStream({ id, display_name: id, lane: "feature", status: "open", branch: `orchid/${id}` });
      await daemon.land();
      await daemon.land();
    } finally {
      await daemon.stop();
    }
    const said = lines.filter((l) => l.includes("not on the forge's main"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/Nothing lands or releases: refs\/heads\/main is at/);
  });

  it("the land pass says an unreachable forge once, though the error text differs between checks", async () => {
    const w = world();
    let n = 0;
    w.pulls.branchHead = async () => {
      throw new Error(`gh: Server Error (HTTP 50${n++})`);
    };
    const lines: string[] = [];
    const forge = { pulls: () => w.pulls, ci: () => green };
    const daemon = await startDaemon({ projects: [{ name: "app", root: w.repo, supervise: false }], runner: new FakeSessionRunner(), log: (l) => lines.push(l), forge: () => forge });
    try {
      await daemon.land();
      await daemon.land();
    } finally {
      await daemon.stop();
    }
    expect(n).toBe(2);
    const said = lines.filter((l) => l.includes("Nothing lands or releases"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("asking the forge failed (gh: Server Error (HTTP 500))");
  });

  it("a release pushed straight to main (no PRs) goes out only from a HEAD on the forge's main", async () => {
    const w = world();
    writeFileSync(path.join(w.repo, "orchid.config.json"), JSON.stringify({ ...CONFIG, merge: { requirePr: false }, release: { enabled: true, push: true, checks: [], requireFreshDocs: false, files: [], changelog: false, publish: false } }));
    git(w.repo, "commit", "-q", "-am", "feat: release settings");
    const release = () => w.orchid("release");
    // Not pushed: main here holds a commit the forge's main doesn't.
    const refused = await release();
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/refs\/heads\/main is at \w{7}, which is not on the forge's main/);
    expect(git(w.repo, "tag", "--list")).toBe("");
    git(w.repo, "push", "-q", "origin", "main");
    const ok = await release();
    expect(ok.err).toBe("");
    expect(ok.code).toBe(0);
    expect(git(w.remote, "tag", "--list")).toMatch(/v\d/);
  });

  it("with requirePr off, main ahead is landed work: stream open says to push it, never to reset", async () => {
    const w = world();
    writeFileSync(path.join(w.repo, "orchid.config.json"), JSON.stringify({ ...CONFIG, merge: { requirePr: false } }));
    git(w.repo, "commit", "-q", "-am", "feat: landed locally");
    const r = await w.orchid("stream", "open", "next", "--branch", "orchid/next", "--worktree", "next");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^Refused: refs\/heads\/main is at \w{7}, which is not on the forge's main.*merge.requirePr is off.*push main to the forge \(git push origin main\)/);
    expect(r.err).not.toMatch(/reset|move the ref/);
    git(w.repo, "push", "-q", "origin", "main");
    expect((await w.orchid("stream", "open", "next", "--branch", "orchid/next", "--worktree", "next")).code).toBe(0);
  });

  it("a stream open refused in its transaction takes back the place it just made (#317)", async () => {
    const w = world();
    const places = `${w.repo}-worktrees`;
    // Another stream tries to take the branch while this open is between its checks and its write:
    // the open's reservation refuses it (#332). A row that got past the rule anyway (one written
    // straight into the table) still refuses the open in its transaction, which takes its place back.
    const orig = w.pulls.headOf;
    let raced = false;
    let rivalRefused = "";
    w.pulls.headOf = (b) => {
      if (!raced) {
        raced = true;
        const p = w.project();
        try {
          p.ledger.addStream({ id: "rival", branch: "orchid/next" });
        } catch (err) {
          rivalRefused = (err as Error).message;
        }
        legacyStream(p.ledger, { id: "rival", branch: "orchid/next" });
        p.close();
      }
      return orig(b);
    };
    const r = await w.orchid("stream", "open", "next", "--branch", "orchid/next", "--worktree", "next");
    expect(raced).toBe(true);
    expect(r.code).toBe(1);
    expect(rivalRefused).toMatch(/being opened for stream next/);
    expect(r.err).toMatch(/stream rival's/);
    expect(existsSync(path.join(places, "next"))).toBe(false);
  });

  it("the land pass says a base problem again when a different set of refs is ahead", async () => {
    const w = world();
    git(w.repo, "fetch", "-q", "origin", "s1:refs/remotes/origin/main");
    const lines: string[] = [];
    const forge = { pulls: () => w.pulls, ci: () => green };
    const daemon = await startDaemon({ projects: [{ name: "app", root: w.repo, supervise: false }], runner: new FakeSessionRunner(), log: (l) => lines.push(l), forge: () => forge });
    try {
      await daemon.land();
      await daemon.land();
      // Now main is ahead too: another kind of problem.
      git(w.repo, "merge", "-q", "--ff-only", "origin/main");
      await daemon.land();
    } finally {
      await daemon.stop();
    }
    const said = lines.filter((l) => l.includes("Nothing lands or releases"));
    expect(said).toHaveLength(2);
    expect(said[0]).not.toContain("refs/heads/main is at");
    expect(said[1]).toContain("refs/heads/main is at");
  });

  it("orchid doctor warns when a non-GitHub forge is not named in the config", () => {
    const w = world();
    const doctor = () => projectChecks({ root: w.repo, env: {}, shell: { run: () => ({ code: 1, stdout: "", stderr: "" }) } as never }).find((c) => c.name === "Forge");
    expect(doctor()).toMatchObject({ level: "ok" });
    git(w.repo, "remote", "set-url", "origin", "https://gitlab.com/me/app.git");
    expect(doctor()).toMatchObject({ level: "warn", detail: expect.stringMatching(/does not name the forge.*won't land, merge, sync, release or start streams/) });
  });
});
