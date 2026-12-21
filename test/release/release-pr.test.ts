import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { FakeReleasePublisher } from "../../src/release/publisher.js";
import { completeReleases, pendingReleases } from "../../src/release/through-pr.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { realShell, type Shell } from "../../src/update/update.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";

/**
 * Where main is protected, a release that writes files lands its version commit through a PR
 * and is tagged once that PR merges with green CI (issue #55, ADR #47).
 */

const NOW = new Date("2026-12-05T12:00:00Z");

class FakeCi implements CiSource {
  readonly runs = new Map<string, CheckRun[]>();
  async checkRuns(sha: string): Promise<CheckRun[]> {
    return this.runs.get(sha) ?? [];
  }
  set(sha: string, conclusion: string) {
    this.runs.set(sha, [{ name: "ubuntu", status: "completed", conclusion }]);
  }
}

function world(env: NodeJS.ProcessEnv = {}) {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", version: "0.0.0" }, null, 2) + "\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, merge: { requiredChecks: ["ubuntu"] }, release: { checks: [], requireFreshDocs: false } }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: a");
  git(repo, "push", "-q", "origin", "main");
  const pulls = new FakePullRequests();
  pulls.headOf = (branch) => {
    try {
      return git(remote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  // The forge makes a merge commit on main whose second parent is the PR's head.
  pulls.onMerge = (pr) => {
    git(repo, "fetch", "-q", "origin", "main");
    const merge = git(repo, "commit-tree", `${pr.headSha}^{tree}`, "-p", "origin/main", "-p", pr.headSha!, "-m", `Merge pull request #${pr.number}`);
    git(repo, "push", "-q", "origin", `${merge}:refs/heads/main`);
  };
  const ci = new FakeCi();
  const publisher = new FakeReleasePublisher();
  const orchid = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd: repo, env, out: (t) => out.push(t), err: (t) => err.push(t), now: () => NOW, releases: publisher, ci, pulls });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  // A fresh Project each time: the same ledger a restarted daemon would open.
  const ledger = () => testProject(repo).ledger;
  const complete = (shell: Shell = realShell) => completeReleases({ ledger: ledger(), root: repo, shell, config: loadConfig(repo), pulls, ci, publisher });
  ci.set(git(repo, "rev-parse", "HEAD"), "success");
  return { repo, remote, pulls, ci, publisher, orchid, ledger, complete };
}

describe("a release through a PR where main is protected", () => {
  it("leaves the user-level omitted names out of the PR body and the notes", async () => {
    const env = { XDG_CONFIG_HOME: tempDir() };
    mkdirSync(path.join(env.XDG_CONFIG_HOME, "orchid"));
    writeFileSync(path.join(env.XDG_CONFIG_HOME, "orchid", "release.json"), JSON.stringify({ changelog: { omit: ["zorbl[a]x"] } }));
    const w = world(env);
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "fix: crash after Zorblax");
    git(w.repo, "push", "-q", "origin", "main");
    w.ci.set(git(w.repo, "rev-parse", "HEAD"), "success");
    const res = await w.orchid("release");
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const pr = w.pulls.prs[0]!;
    expect(pr.body).toContain("- Crash after another project (");
    expect(pr.body.toLowerCase()).not.toContain("zorblax");
    expect(pendingReleases(w.ledger())[0]!.notes.toLowerCase()).not.toContain("zorblax");
  });

  it("opens a PR with the version bump on release/<tag> and pushes nothing to main", async () => {
    const w = world();
    const head = git(w.repo, "rev-parse", "HEAD");
    const res = await w.orchid("release");
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toContain("Opened PR #100 for v0.1.0; it is tagged and published once CI is green and it merges.");
    expect(git(w.remote, "rev-parse", "main")).toBe(head);
    expect(git(w.repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(w.repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(w.repo, "status", "--porcelain")).toBe("");
    expect(git(w.repo, "tag", "--list") + git(w.remote, "tag", "--list")).toBe("");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    expect(git(w.remote, "rev-parse", `${tip}^`)).toBe(head);
    expect(JSON.parse(git(w.remote, "show", `${tip}:package.json`)).version).toBe("0.1.0");
    expect(git(w.remote, "show", `${tip}:CHANGELOG.md`)).toContain("0.1.0");
    const pr = w.pulls.prs[0]!;
    expect(pr).toMatchObject({ head: "release/v0.1.0", base: "main", title: "release: v0.1.0" });
    expect(pr.body).toContain("### Added");
    expect(pendingReleases(w.ledger())).toEqual([expect.objectContaining({ tag: "v0.1.0", pr: 100, headSha: tip, from: head, status: "open" })]);

    // A second run does not open another PR: it reports the one in flight.
    const again = await w.orchid("release");
    expect(again.code).toBe(0);
    expect(again.out).toContain("Release v0.1.0 waits on PR #100: CI on");
    expect(w.pulls.prs).toHaveLength(1);
  });

  it("runs the checks on the bumped tree and opens no PR when they fail there (#187)", async () => {
    const w = world();
    // A second manifest the release config does not list, and a check that it matches package.json.
    writeFileSync(path.join(w.repo, "plugin.json"), JSON.stringify({ name: "x", version: "0.0.0" }, null, 2) + "\n");
    writeFileSync(path.join(w.repo, "agree.js"), `if (require("./package.json").version !== require("./plugin.json").version) { console.error("versions disagree"); process.exit(1); }\n`);
    const config = JSON.parse(readFileSync(path.join(w.repo, "orchid.config.json"), "utf8"));
    config.release.checks = ["node agree.js"];
    writeFileSync(path.join(w.repo, "orchid.config.json"), JSON.stringify(config));
    git(w.repo, "add", ".");
    git(w.repo, "commit", "-q", "-m", "chore: plugin manifest");
    git(w.repo, "push", "-q", "origin", "main");
    const head = git(w.repo, "rev-parse", "HEAD");
    w.ci.set(head, "success");
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toMatch(/`node agree.js` failed[\s\S]*versions disagree/);
    expect(w.pulls.prs).toHaveLength(0);
    expect(git(w.remote, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(git(w.repo, "status", "--porcelain")).toBe("");
    expect(pendingReleases(w.ledger())).toEqual([]);

    // Listing the manifest makes the bumped tree agree: the PR carries both files.
    config.release.files = ["package.json", "plugin.json"];
    writeFileSync(path.join(w.repo, "orchid.config.json"), JSON.stringify(config));
    git(w.repo, "commit", "-q", "-am", "chore: list the plugin manifest");
    git(w.repo, "push", "-q", "origin", "main");
    w.ci.set(git(w.repo, "rev-parse", "HEAD"), "success");
    const ok = await w.orchid("release");
    expect(ok.err).toBe("");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    expect(JSON.parse(git(w.remote, "show", `${tip}:plugin.json`)).version).toBe("0.1.0");
    expect(JSON.parse(git(w.remote, "show", `${tip}:package.json`)).version).toBe("0.1.0");
  });

  it("runs the checks in the tree it commits from, never in the checkout", async () => {
    const w = world();
    const log = path.join(tempDir(), "cwd.log");
    const config = JSON.parse(readFileSync(path.join(w.repo, "orchid.config.json"), "utf8"));
    config.release.checks = [
      `node -e "const fs = require('fs'); fs.appendFileSync(process.argv[1], process.cwd() + '\\n'); fs.writeFileSync('README.md', 'rewritten by a check'); process.exit(require('./package.json').version === '0.1.0' ? 0 : 1)" "${log.replace(/\\/g, "/")}"`,
    ];
    writeFileSync(path.join(w.repo, "orchid.config.json"), JSON.stringify(config));
    git(w.repo, "commit", "-q", "-am", "chore: a check");
    git(w.repo, "push", "-q", "origin", "main");
    const head = git(w.repo, "rev-parse", "HEAD");
    w.ci.set(head, "success");
    const res = await w.orchid("release");
    expect(res.err).toBe("");
    const ran = readFileSync(log, "utf8").trim().split("\n");
    expect(ran).toHaveLength(1);
    expect(path.resolve(ran[0]!)).not.toBe(path.resolve(w.repo));
    expect(git(w.repo, "status", "--porcelain")).toBe("");
    expect(git(w.repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(w.repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    expect(git(w.remote, "show", "--name-only", "--format=", tip).split("\n").sort()).toEqual(["CHANGELOG.md", "package.json"]);
  });

  it("takes over an open release PR a stopped run left unrecorded when its head is the commit Orchid makes", async () => {
    const w = world();
    const head = git(w.repo, "rev-parse", "HEAD");
    await w.orchid("release");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    // The run stopped after opening the PR, before recording it.
    w.ledger().setSetting("release.pending", "[]");
    const res = await w.orchid("release");
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.pulls.prs).toHaveLength(1);
    expect(git(w.remote, "rev-parse", "refs/heads/release/v0.1.0")).toBe(tip);
    expect(pendingReleases(w.ledger())).toEqual([expect.objectContaining({ tag: "v0.1.0", pr: 100, headSha: tip, from: head, status: "open" })]);
  });

  it("refuses to take over an open release PR whose head is not the commit Orchid makes, and records nothing", async () => {
    const w = world();
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    // Someone pushed another commit to the branch: same parent, a different tree.
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    git(w.repo, "fetch", "-q", "origin", "release/v0.1.0");
    const t = path.join(tempDir(), "t");
    git(w.repo, "worktree", "add", "-q", "--detach", t, tip);
    writeFileSync(path.join(t, "extra.txt"), "not Orchid's\n");
    git(t, "add", ".");
    git(t, "commit", "-q", "--amend", "--no-edit");
    git(t, "push", "-q", "-f", "origin", "HEAD:refs/heads/release/v0.1.0");
    git(w.repo, "worktree", "remove", "--force", t);
    const tampered = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    expect(tampered).not.toBe(tip);
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`PR #100 from release/v0.1.0 can't be taken over: its head, ${tampered.slice(0, 7)}, has different files from the release commit Orchid would make now on main (`);
    expect(res.err).toContain("Close the PR and delete the branch, then rerun.");
    expect(pendingReleases(w.ledger())).toEqual([]);
    expect(w.pulls.prs).toHaveLength(1);
    expect(git(w.remote, "rev-parse", "refs/heads/release/v0.1.0")).toBe(tampered);
  });

  // #317: Orchid's `git diff --quiet` skips submodule links, so this branch once compared equal and
  // would have been merged with no protected-files hold.
  it("refuses to take over a release branch that is Orchid's tree plus a submodule link at .claude", async () => {
    const w = world();
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    git(w.repo, "fetch", "-q", "origin", "release/v0.1.0");
    const t = path.join(tempDir(), "t");
    git(w.repo, "worktree", "add", "-q", "--detach", t, tip);
    git(t, "update-index", "--add", "--cacheinfo", `160000,${tip},.claude`);
    git(t, "commit", "-q", "--amend", "--no-edit");
    git(t, "push", "-q", "-f", "origin", "HEAD:refs/heads/release/v0.1.0");
    git(w.repo, "worktree", "remove", "--force", t);
    const linked = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    expect(git(w.remote, "ls-tree", linked, ".claude")).toMatch(/^160000 commit /);
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`PR #100 from release/v0.1.0 can't be taken over: its head, ${linked.slice(0, 7)}, has different files from the release commit Orchid would make now on main (`);
    expect(pendingReleases(w.ledger())).toEqual([]);
    expect(git(w.remote, "rev-parse", "refs/heads/release/v0.1.0")).toBe(linked);
  });

  it("refuses a takeover when main moved on since the PR was opened, naming the older main (#195)", async () => {
    const w = world();
    const old = git(w.repo, "rev-parse", "HEAD");
    await w.orchid("release");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    w.ledger().setSetting("release.pending", "[]");
    // main advances by a commit that changes no file and no changelog line: the release commit
    // Orchid would make now has the same tree as the PR's, on a different parent.
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "chore: nothing");
    git(w.repo, "push", "-q", "origin", "main");
    const head = git(w.repo, "rev-parse", "HEAD");
    w.ci.set(head, "success");
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`PR #100 from release/v0.1.0 can't be taken over: its head, ${tip.slice(0, 7)}, is built on an older main (${old.slice(0, 7)}); main has moved on to ${head.slice(0, 7)} since. Close the PR and delete the branch, then rerun.`);
    expect(res.err).not.toContain("didn't make");
    expect(pendingReleases(w.ledger())).toEqual([]);
    expect(git(w.remote, "rev-parse", "refs/heads/release/v0.1.0")).toBe(tip);
  });

  it("refuses a takeover of a release commit with two parents, even with the right tree (#195)", async () => {
    const w = world();
    const head = git(w.repo, "rev-parse", "HEAD");
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    git(w.repo, "fetch", "-q", "origin", "release/v0.1.0");
    const side = git(w.repo, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "side");
    const merged = git(w.repo, "commit-tree", `${tip}^{tree}`, "-p", head, "-p", side, "-m", "release: v0.1.0");
    git(w.repo, "push", "-q", "-f", "origin", `${merged}:refs/heads/release/v0.1.0`);
    w.pulls.prs[0]!.headSha = merged;
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`PR #100 from release/v0.1.0 can't be taken over: its head, ${merged.slice(0, 7)}, is a commit with 2 parents; the release commit Orchid makes has one, main at ${head.slice(0, 7)}.`);
    expect(pendingReleases(w.ledger())).toEqual([]);
  });

  it("refuses to reuse a PR-less release branch built on an older main, and says to delete it (#195)", async () => {
    const w = world();
    const old = git(w.repo, "rev-parse", "HEAD");
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    // The run pushed the branch and stopped before opening the PR.
    w.pulls.prs.length = 0;
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "chore: nothing");
    git(w.repo, "push", "-q", "origin", "main");
    w.ci.set(git(w.repo, "rev-parse", "HEAD"), "success");
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`origin already has a branch release/v0.1.0 with no PR, and Orchid won't reuse it: the branch's head, `);
    expect(res.err).toContain(`is built on an older main (${old.slice(0, 7)})`);
    expect(res.err).toContain("Delete the branch on the forge, then rerun.");
    expect(w.pulls.prs).toHaveLength(0);
  });

  it("when the release branch can't be fetched, says to rerun once the remote is reachable, not to delete anything (#195)", async () => {
    const w = world();
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    // The PR's head can't be fetched: its branch is gone from the remote for now.
    git(w.remote, "update-ref", "-d", "refs/heads/release/v0.1.0");
    w.pulls.prs[0]!.headSha = "0123456789abcdef0123456789abcdef01234567";
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("Orchid could not fetch release/v0.1.0 from origin to compare PR #100's head, 0123456, with the release commit it would make. Rerun once origin is reachable.");
    expect(res.err).not.toMatch(/delete the branch|Close the PR|0 parents/i);
    expect(pendingReleases(w.ledger())).toEqual([]);
  });

  it("when the branch was fetched but the PR's head can't be read, says it could not read it and to rerun, not to delete anything (#195)", async () => {
    const w = world();
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    expect(git(w.remote, "rev-parse", "refs/heads/release/v0.1.0")).toMatch(/^[0-9a-f]{40}$/);
    // The forge reports a head the fetched branch does not hold (the branch moved after the PR was read).
    const ghost = "fedcba9876543210fedcba9876543210fedcba98";
    const find = w.pulls.find.bind(w.pulls);
    w.pulls.find = async (branch) => {
      const pr = await find(branch);
      return pr ? { ...pr, headSha: ghost } : pr;
    };
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("Orchid fetched release/v0.1.0 from origin but could not read PR #100's head, fedcba9, to compare it with the release commit it would make.");
    expect(res.err).not.toMatch(/could not fetch|delete the branch|Close the PR|0 parents/i);
    expect(pendingReleases(w.ledger())).toEqual([]);
  });

  it("when a PR-less release branch was fetched but its head is no commit Orchid can read, says it could not read it and to rerun, not to delete anything (#195)", async () => {
    const w = world();
    await w.orchid("release");
    w.ledger().setSetting("release.pending", "[]");
    // The run pushed the branch and stopped before opening the PR; the branch now names an object that is no commit.
    w.pulls.prs.length = 0;
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: w.remote, input: "not a commit\n" }).toString().trim();
    // git update-ref refuses a non-commit on a branch; a broken push or a forge bug can still leave one.
    writeFileSync(path.join(w.remote, "refs", "heads", "release", "v0.1.0"), `${blob}\n`);
    expect(git(w.repo, "ls-remote", "origin", "refs/heads/release/v0.1.0")).toContain(blob);
    const res = await w.orchid("release");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(`Orchid fetched release/v0.1.0 from origin but could not read the branch's head, ${blob.slice(0, 7)}, to compare it with the release commit it would make. The branch may have moved since the head was read: rerun to compare again.`);
    expect(res.err).not.toMatch(/could not fetch|delete the branch|won't reuse it|0 parents/i);
    expect(w.pulls.prs).toHaveLength(0);
    expect(pendingReleases(w.ledger())).toEqual([]);
  });

  it("after a green merge, tags the release commit on main and pushes only the tag, reported once", async () => {
    const w = world();
    await w.orchid("release");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    w.ci.set(tip, "success");
    const lines = await w.complete();
    expect(lines).toEqual([expect.stringMatching(/^Released v0.1.0: PR #100 merged, and v0.1.0 is tagged at \w{7} and pushed. https:\/\/example.test\/releases\/v0.1.0$/)]);
    expect(w.pulls.calls).toContain(`merge 100 ${tip}`);
    expect(git(w.remote, "rev-parse", "v0.1.0^{commit}")).toBe(tip);
    expect(git(w.remote, "cat-file", "-t", "v0.1.0")).toBe("tag");
    expect(git(w.remote, "rev-parse", "main^2")).toBe(tip);
    expect(git(w.remote, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe("refs/heads/main");
    expect(w.publisher.created).toEqual([expect.objectContaining({ tag: "v0.1.0", target: tip })]);
    expect(pendingReleases(w.ledger())[0]!.status).toBe("released");
    expect(await w.complete()).toEqual([]);
    // The main checkout is fast-forwarded, and the version, tag and changelog agree.
    expect(git(w.repo, "rev-parse", "HEAD")).toBe(git(w.remote, "rev-parse", "main"));
    expect((await w.orchid("release", "check")).out).toContain("agree");
  });

  it("asks the owner to check for the release after a lost reply and never publishes twice", async () => {
    const w = world();
    await w.orchid("release");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    w.ci.set(tip, "success");
    w.publisher.errorAfterCreate = new Error("gh timed out");
    expect(await w.complete()).toEqual([expect.stringContaining("Orchid could not confirm publication (gh timed out). Check the releases page for v0.1.0. If no release exists, create one from that tag.")]);
    expect(git(w.remote, "rev-parse", "v0.1.0^{commit}")).toBe(tip);
    expect(await w.complete()).toEqual([]);
    expect(w.publisher.created.map((r) => r.tag)).toEqual(["v0.1.0"]);
  });

  it("does not merge or tag while the checks are red, and says so once", async () => {
    const w = world();
    await w.orchid("release");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    w.ci.set(tip, "failure");
    expect(await w.complete()).toEqual([`Release v0.1.0 waits on PR #100: CI on ${tip.slice(0, 7)} is not green (failed: ubuntu).`]);
    expect(await w.complete()).toEqual([]);
    expect(w.pulls.calls.some((c) => c.startsWith("merge"))).toBe(false);
    expect(git(w.repo, "tag", "--list") + git(w.remote, "tag", "--list")).toBe("");
    expect(pendingReleases(w.ledger())[0]!.status).toBe("open");
  });

  it("keeps a green release PR open when required work landed after its release commit (#422)", async () => {
    const w = world();
    expect((await w.orchid("release")).code).toBe(0);
    const pr = w.pulls.prs[0]!;
    w.ci.set(pendingReleases(w.ledger())[0]!.headSha, "success");
    writeFileSync(path.join(w.repo, "ROADMAP.md"), "<!-- orchid:release -->\n**Release v0.1.0**\n- Required G1\n<!-- /orchid:release -->\n");
    git(w.repo, "add", "ROADMAP.md");
    git(w.repo, "commit", "-q", "-m", "feat: deliver G1");
    git(w.repo, "push", "-q", "origin", "main");
    const ledger = w.ledger();
    ledger.addTask({ id: "G1", title: "Late addition", status: "done" });
    recordLanding(ledger, "G1", { commit: git(w.repo, "rev-parse", "HEAD") });
    expect(await w.complete()).toEqual([expect.stringMatching(/G1 — commit .*absent from this release/)]);
    expect(pr.merged).toBe(false);
    expect(git(w.remote, "tag", "--list")).toBe("");
    expect(w.publisher.created).toEqual([]);
  });

  it("rechecks required work before merging a green release PR and again before tagging the merged commit", async () => {
    const w = world();
    const plan = (rows: string) => writeFileSync(path.join(w.repo, "ROADMAP.md"), `<!-- orchid:release -->\n**Release v0.1.0**\n${rows}\n<!-- /orchid:release -->\n`);
    expect((await w.orchid("release")).code).toBe(0);
    const pr = w.pulls.prs[0]!;
    plan("- Required G1\n- Required G2");
    const blocked = await w.orchid("release");
    expect(blocked.code).not.toBe(0);
    expect(blocked.err).toMatch(/G1 — no matching task[\s\S]*G2 — no matching task/);
    w.ci.set(pendingReleases(w.ledger())[0]!.headSha, "success");
    expect(await w.complete()).toEqual([expect.stringMatching(/G1 — no matching task[\s\S]*G2 — no matching task/)]);
    expect(await w.complete()).toEqual([]);
    expect(pr.merged).toBe(false);
    const decided = "- Deferred G1 — v0.2.0\n- Withdrawn G2 — obsolete";
    plan(decided);
    const merge = w.pulls.onMerge!;
    w.pulls.onMerge = (pull) => {
      merge(pull);
      plan(`${decided}\n- Required G3`);
    };
    expect(await w.complete()).toEqual([expect.stringContaining("G3 — no matching task")]);
    expect(pr.merged).toBe(true);
    expect(git(w.repo, "tag", "--list") + git(w.remote, "tag", "--list")).toBe("");
    plan(`${decided}\n- Changed G3 — parser only`);
    expect(await w.complete()).toEqual([expect.stringContaining("Released v0.1.0")]);
    expect(git(w.remote, "tag", "--list")).toBe("v0.1.0");
  });

  it("cancels the release when its PR is closed unmerged, once, and a new run opens a new PR", async () => {
    const w = world();
    await w.orchid("release");
    w.pulls.prs[0]!.state = "closed";
    expect(await w.complete()).toEqual(["Release PR #100 for v0.1.0 was closed without merging, so v0.1.0 is cancelled. Run orchid release to start again."]);
    expect(await w.complete()).toEqual([]);
    expect(pendingReleases(w.ledger())[0]!.status).toBe("cancelled");
    expect(git(w.remote, "tag", "--list")).toBe("");

    const res = await w.orchid("release");
    expect(res.out).toContain("Opened PR #101 for v0.1.0");
  });

  it("after a cancelled release is rerun for the same tag, advances the new PR and leaves the cancelled one alone", async () => {
    const w = world();
    await w.orchid("release");
    w.pulls.prs[0]!.state = "closed";
    await w.complete();
    expect((await w.orchid("release")).out).toContain("Opened PR #101 for v0.1.0");
    const cancelled = pendingReleases(w.ledger())[0]!;
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    w.ci.set(tip, "failure");
    // `orchid release` while #101 waits reports #101's state, not the cancelled #100's.
    const waiting = await w.orchid("release");
    expect(waiting.out).toBe(`Release v0.1.0 waits on PR #101: CI on ${tip.slice(0, 7)} is not green (failed: ubuntu).`);
    w.ci.set(tip, "success");
    const lines = await w.complete();
    expect(lines).toEqual([expect.stringMatching(/^Released v0.1.0: PR #101 merged, and v0.1.0 is tagged at \w{7} and pushed/)]);
    expect(w.pulls.calls.filter((c) => c.startsWith("merge"))).toEqual([`merge 101 ${tip}`]);
    expect(git(w.remote, "rev-parse", "v0.1.0^{commit}")).toBe(tip);
    const [first, second] = pendingReleases(w.ledger());
    expect(first).toEqual(cancelled);
    expect(second!.status).toBe("released");
    expect(await w.complete()).toEqual([]);
  });

  it("cancels a rerun release whose PR is closed too, leaving the earlier cancelled one alone", async () => {
    const w = world();
    await w.orchid("release");
    w.pulls.prs[0]!.state = "closed";
    await w.complete();
    await w.orchid("release");
    const cancelled = pendingReleases(w.ledger())[0]!;
    w.pulls.prs[1]!.state = "closed";
    expect(await w.complete()).toEqual(["Release PR #101 for v0.1.0 was closed without merging, so v0.1.0 is cancelled. Run orchid release to start again."]);
    const [first, second] = pendingReleases(w.ledger());
    expect(first).toEqual(cancelled);
    expect(second!.status).toBe("cancelled");
    expect(git(w.remote, "tag", "--list")).toBe("");
    expect(await w.complete()).toEqual([]);
  });

  it("resumes after a restart between the merge and the tag, merging only once", async () => {
    const w = world();
    await w.orchid("release");
    const tip = git(w.remote, "rev-parse", "refs/heads/release/v0.1.0");
    w.ci.set(tip, "success");
    const noTagPush: Shell = {
      run: (cmd, args, cwd, env) => (cmd === "git" && args[0] === "push" && args.some((a) => a.startsWith("refs/tags/")) ? { code: 1, stdout: "", stderr: "fatal: unable to access remote" } : realShell.run(cmd, args, cwd, env)),
    };
    const first = await w.complete(noTagPush);
    expect(first[0]).toMatch(/^Release v0.1.0 \(PR #100\) stopped: v0.1.0 is tagged at \w{7} here, but pushing the tag failed/);
    expect(pendingReleases(w.ledger())[0]!.status).toBe("merged");
    expect(git(w.remote, "tag", "--list")).toBe("");

    const second = await w.complete();
    expect(second[0]).toMatch(/^Released v0.1.0/);
    expect(w.pulls.calls.filter((c) => c.startsWith("merge"))).toEqual([`merge 100 ${tip}`]);
    expect(git(w.remote, "rev-parse", "v0.1.0^{commit}")).toBe(tip);
  });

  it("previews the PR in a dry run and changes nothing", async () => {
    const w = world();
    const res = await w.orchid("release", "--dry-run");
    expect(res.out).toContain("A real run would commit the version on release/v0.1.0 and open a PR into main");
    expect(w.pulls.prs).toHaveLength(0);
    expect(readFileSync(path.join(w.repo, "package.json"), "utf8")).toContain('"0.0.0"');
  });
});
