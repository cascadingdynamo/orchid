import { execFileSync } from "node:child_process";
import { OWNER } from "../../src/authority/index.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { scratchRoot } from "../../src/git/scratch.js";
import { releaseConfig, type ReleaseConfig } from "../../src/release/config.js";
import { approvedProposals, completeMilestones, proposals, proposeReleases } from "../../src/release/propose.js";
import { FakeReleasePublisher } from "../../src/release/publisher.js";
import { changelogVersion, checkVersioning, insertChangelog, planRelease, runRelease } from "../../src/release/release.js";
import { realShell, type Shell } from "../../src/update/update.js";
import { git, NO_SUCH_PID, tempDir, tempRepo, testProject } from "../helpers.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { releaseScope, scopeProblem } from "../../src/release/scope.js";

const NOW = new Date("2026-12-05T12:00:00Z");

function repo(version = "0.1.0") {
  const r = tempRepo();
  writeFileSync(path.join(r, "package.json"), JSON.stringify({ name: "x", version, scripts: { test: "true" } }, null, 2) + "\n");
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "chore: add package.json");
  return r;
}
const commit = (r: string, msg: string) => git(r, "commit", "-q", "--allow-empty", "-m", msg);
const cfg = (over: Partial<ReleaseConfig> = {}) => releaseConfig({ push: false, ...over });
const release = (r: string, over: Partial<ReleaseConfig> = {}, extra: Partial<Parameters<typeof runRelease>[0]> = {}) =>
  runRelease({ root: r, config: cfg(over), shell: realShell, now: NOW, ...extra });

function scope(rows: string, tag = "v0.5.1"): string {
  return `<!-- orchid:release -->\n**Release ${tag}**\n\n${rows}\n<!-- /orchid:release -->\n`;
}

function plan(r: string, text: string, file = "ROADMAP.md") {
  writeFileSync(path.join(r, file), text.replaceAll("\n", "\r\n"));
  git(r, "add", file);
  commit(r, "fix: account for the release");
}

describe("planning a release", () => {
  it("makes the first release from the version package.json holds, then bumps from commits", async () => {
    const r = repo("0.3.0");
    commit(r, "feat: first feature");
    const first = await release(r);
    expect(first.plan.version).toBe("0.3.0");
    expect(git(r, "tag", "--list")).toBe("v0.3.0");
    expect(readFileSync(path.join(r, "CHANGELOG.md"), "utf8")).toContain("## 0.3.0 - 2026-12-05\n\n### Added\n\n- First feature (");
    expect(checkVersioning({ root: r, config: cfg(), shell: realShell })).toEqual([]);

    commit(r, "docs: words");
    expect(planRelease({ root: r, config: cfg(), shell: realShell }).version).toBe("none");
    commit(r, "fix(cli): crash on empty input (#9)");
    const plan = planRelease({ root: r, config: cfg(), shell: realShell, repo: "o/n" });
    expect(plan).toMatchObject({ version: "0.3.1", bump: "patch", prerelease: true });
    expect(plan.notes).toContain("### Fixed\n\n- **cli:** Crash on empty input (#9)");
    expect(plan.notes).toContain("### Closed issues\n\n- #9");
    expect(plan.notes).toContain("https://github.com/o/n/compare/v0.3.0...v0.3.1");

    commit(r, "feat!: new config format");
    const second = await release(r);
    expect(second.plan.version).toBe("0.4.0");
    expect(JSON.parse(readFileSync(path.join(r, "package.json"), "utf8")).version).toBe("0.4.0");
    expect(git(r, "log", "-1", "--format=%s")).toBe("chore(release): v0.4.0");
    const log = readFileSync(path.join(r, "CHANGELOG.md"), "utf8");
    expect(log.indexOf("## 0.4.0")).toBeLessThan(log.indexOf("## 0.3.0"));
    expect(log).toContain("### Breaking\n\n- New config format");
  });

  it("numbers prereleases per channel, then releases the final version", async () => {
    const r = repo();
    commit(r, "feat: a");
    await release(r);
    commit(r, "feat: b");
    expect((await release(r, {}, { override: { pre: "beta" } })).plan.version).toBe("0.2.0-beta.1");
    commit(r, "fix: c");
    expect((await release(r, {}, { override: { pre: "beta" } })).plan.version).toBe("0.2.0-beta.2");
    expect(readFileSync(path.join(r, "CHANGELOG.md"), "utf8")).not.toContain("beta");
    expect(checkVersioning({ root: r, config: cfg(), shell: realShell })).toEqual([]);
    const final = await release(r);
    expect(final.plan.version).toBe("0.2.0");
    expect(final.plan.notes).toContain("- B (");
    commit(r, "fix: d");
    await expect(release(r, {}, { override: { pre: "nightly" } })).rejects.toThrow(/No prerelease channel "nightly"/);
  });

  it("takes a manual version or bump, and refuses one that goes backwards or exists", async () => {
    const r = repo();
    commit(r, "feat: a");
    await release(r);
    commit(r, "docs: only docs");
    expect(planRelease({ root: r, config: cfg(), shell: realShell, override: { bump: "minor" } }).version).toBe("0.2.0");
    expect(planRelease({ root: r, config: cfg(), shell: realShell, override: { version: "1.0.0" } }).version).toBe("1.0.0");
    expect(() => planRelease({ root: r, config: cfg(), shell: realShell, override: { version: "0.0.9" } })).toThrow(/not newer/);
    expect(() => planRelease({ root: r, config: cfg(), shell: realShell, override: { version: "0.1.0" } })).toThrow(/not newer|exists/);
    expect(() => planRelease({ root: r, config: cfg(), shell: realShell, override: { version: "one" } })).toThrow(/scheme/);
  });

  it("honours the tag prefix, calver, tags-only and custom version files", async () => {
    const r = repo("0.0.0");
    writeFileSync(path.join(r, "VERSION.txt"), "release = 0.0.0\n");
    git(r, "add", ".");
    commit(r, "fix: a");
    const cal = await release(r, { preset: "calver", files: [{ path: "VERSION.txt", pattern: "release = (\\S+)" }], changelog: false });
    expect(cal.plan.tag).toBe("2026.12.0");
    expect(readFileSync(path.join(r, "VERSION.txt"), "utf8")).toBe("release = 2026.12.0\n");
    expect(JSON.parse(readFileSync(path.join(r, "package.json"), "utf8")).version).toBe("0.0.0");

    const k = repo("0.0.0");
    commit(k, "feat: a");
    const tags = await release(k, { preset: "tags-only", tagPrefix: "release-" });
    expect(tags.plan.tag).toBe("release-0.1.0");
    expect(JSON.parse(readFileSync(path.join(k, "package.json"), "utf8")).version).toBe("0.0.0");
    commit(k, "fix: b");
    expect((await release(k, { preset: "tags-only", tagPrefix: "release-" }, { override: { pre: "build" } })).plan.version).toBe("0.1.1-1");
  });

  it("writes a flat changelog with custom sections and heading", async () => {
    const r = repo();
    commit(r, "feat: a");
    commit(r, "refactor: b");
    await release(r, { types: { feat: "minor", refactor: "patch" }, changelog: { file: "HISTORY.md", format: "flat", heading: "## [{tag}] {date}", sections: { feat: "New", refactor: "Changed" }, hashes: false } });
    expect(readFileSync(path.join(r, "HISTORY.md"), "utf8")).toBe("# Changelog\n\n## [v0.1.0] 2026-12-05\n\n- New: A\n- Changed: B\n");
  });
});

describe("the release gates", () => {
  it("refuses off the release branch, with stale docs, or when a check fails, and changes nothing", async () => {
    const r = repo();
    commit(r, "feat: a");
    git(r, "checkout", "-q", "-b", "work");
    await expect(release(r)).rejects.toThrow(/cut from main/);
    git(r, "checkout", "-q", "main");
    await expect(release(r, {}, { docs: () => [{ file: "README.md", message: "links to nothing" }] })).rejects.toThrow(/Docs are broken/);
    await expect(release(r, { checks: ["exit 3"] })).rejects.toThrow(/`exit 3` failed/);
    expect(git(r, "tag", "--list")).toBe("");
    const dry = await release(r, { checks: ["true"] }, { dryRun: true });
    expect(dry.released).toBe(false);
    expect(dry.steps).toContain("`true` passed.");
    expect(git(r, "tag", "--list")).toBe("");
  });

  it("flags version files, tags and changelog that disagree", async () => {
    const r = repo();
    commit(r, "feat: a");
    await release(r);
    writeFileSync(path.join(r, "package.json"), JSON.stringify({ name: "x", version: "0.5.0" }) + "\n");
    expect(checkVersioning({ root: r, config: cfg(), shell: realShell })[0]).toMatch(/package.json says 0.5.0, but the latest release tag is v0.1.0/);
    await expect(release(r)).rejects.toThrow(/Commit or stash|inconsistent/);
    git(r, "checkout", "--", "package.json");
    writeFileSync(path.join(r, "CHANGELOG.md"), "# Changelog\n\n## 0.0.9\n");
    expect(checkVersioning({ root: r, config: cfg(), shell: realShell })[0]).toMatch(/CHANGELOG.md lists 0.0.9 first/);
  });

  it("pushes to the remote and publishes the GitHub release", async () => {
    const remote = path.join(tempDir(), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const r = repo();
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "main");
    commit(r, "feat: a");
    const publisher = new FakeReleasePublisher();
    const res = await runRelease({ root: r, config: releaseConfig({}), shell: realShell, now: NOW, repo: "o/n", publisher });
    expect(res.released).toBe(true);
    expect(res.url).toBe("https://example.test/releases/v0.1.0");
    expect(publisher.created[0]).toMatchObject({ tag: "v0.1.0", prerelease: true });
    expect(git(remote, "tag", "--list")).toBe("v0.1.0");
    expect(git(remote, "log", "-1", "--format=%s", "main")).toBe("chore(release): v0.1.0");
    expect(publisher.created[0]!.notes).not.toContain("via Orchid");
  });

  it("asks the owner to check for the release first when publication succeeds but its reply times out", async () => {
    const remote = path.join(tempDir(), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const r = repo();
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "main");
    commit(r, "feat: a");
    const publisher = new FakeReleasePublisher();
    publisher.errorAfterCreate = new Error("gh timed out");
    const res = await runRelease({ root: r, config: releaseConfig({}), shell: realShell, now: NOW, repo: "o/n", publisher });
    expect(res.released).toBe(true);
    expect(res.steps).toContain("Orchid could not confirm publication (gh timed out). Check the releases page for v0.1.0. If no release exists, create one from that tag.");
    expect(git(remote, "tag", "--list")).toBe("v0.1.0");
    expect(publisher.created.map((r) => r.tag)).toEqual(["v0.1.0"]);
  });

  it("ends the release commit and notes with \"via Orchid\" while attribution.orchid is on", async () => {
    const remote = path.join(tempDir(), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const r = repo();
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "main");
    commit(r, "feat: a");
    const publisher = new FakeReleasePublisher();
    await runRelease({ root: r, config: releaseConfig({}), shell: realShell, now: NOW, repo: "o/n", publisher, viaOrchid: true });
    expect(publisher.created[0]!.notes).toMatch(/\n\nvia Orchid$/);
    expect(git(remote, "log", "-1", "--format=%B", "main").trim()).toBe("chore(release): v0.1.0\n\nvia Orchid");
  });
});

describe("every version file (#187)", () => {
  const PLUGIN = "plugin/.claude-plugin/plugin.json";
  const read = (r: string, f: string) => JSON.parse(readFileSync(path.join(r, f), "utf8"));
  /** A project whose plugin manifest carries the version too, with a lockfile, and a check that the two manifests agree. */
  function project() {
    const r = repo("0.1.0");
    mkdirSync(path.join(r, "plugin", ".claude-plugin"), { recursive: true });
    writeFileSync(path.join(r, PLUGIN), JSON.stringify({ name: "x", version: "0.1.0" }, null, 2) + "\n");
    const lock = { name: "x", version: "0.1.0", lockfileVersion: 3, requires: true, packages: { "": { name: "x", version: "0.1.0" }, "node_modules/dep": { version: "0.1.0" } } };
    writeFileSync(path.join(r, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
    writeFileSync(
      path.join(r, "agree.js"),
      `const a = require("./package.json").version, b = require("./${PLUGIN}").version;\nif (a !== b) { console.error("package.json " + a + " but plugin.json " + b); process.exit(1); }\n`,
    );
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "chore: manifests");
    git(r, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
    commit(r, "feat: a");
    return r;
  }

  it("bumps package-lock.json's two version fields by default, and every listed file", async () => {
    const r = project();
    const res = await release(r, { files: ["package.json", "package-lock.json", PLUGIN] });
    expect(res.plan.version).toBe("0.2.0");
    expect(read(r, "package.json").version).toBe("0.2.0");
    expect(read(r, PLUGIN).version).toBe("0.2.0");
    const lock = read(r, "package-lock.json");
    expect([lock.version, lock.packages[""].version, lock.packages["node_modules/dep"].version]).toEqual(["0.2.0", "0.2.0", "0.1.0"]);
    expect(git(r, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["CHANGELOG.md", "package-lock.json", "package.json", PLUGIN].sort());
    expect(checkVersioning({ root: r, config: cfg({ files: ["package.json", "package-lock.json", PLUGIN] }), shell: realShell })).toEqual([]);

    const d = project();
    await release(d);
    const auto = read(d, "package-lock.json");
    expect([read(d, "package.json").version, auto.version, auto.packages[""].version]).toEqual(["0.2.0", "0.2.0", "0.2.0"]);
  });

  it("flags a lockfile whose two version fields disagree", () => {
    const r = project();
    const lock = read(r, "package-lock.json");
    lock.packages[""].version = "0.0.9";
    writeFileSync(path.join(r, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
    expect(checkVersioning({ root: r, config: cfg(), shell: realShell })).toEqual([expect.stringMatching(/package-lock.json/)]);
  });

  it("runs the checks on the tree with the bump applied, so a version file left out stops the release", async () => {
    const r = project();
    const head = git(r, "rev-parse", "HEAD");
    // Only package.json and the lockfile are bumped: the bumped tree fails the check.
    await expect(release(r, { checks: ["node agree.js"] })).rejects.toThrow(/`node agree.js` failed[\s\S]*package.json 0.2.0 but plugin.json 0.1.0/);
    expect(git(r, "rev-parse", "HEAD")).toBe(head);
    expect(git(r, "status", "--porcelain")).toBe("");
    expect(git(r, "tag", "--list")).toBe("v0.1.0");
    expect(existsSync(path.join(r, "CHANGELOG.md"))).toBe(false);

    // A dry run checks the bumped tree too, and leaves it as it was.
    const dry = await release(r, { checks: ["node -e \"process.exit(require('./package.json').version === '0.2.0' ? 0 : 1)\""] }, { dryRun: true });
    expect(dry.steps.some((s) => s.includes("passed"))).toBe(true);
    expect(git(r, "status", "--porcelain")).toBe("");

    const ok = await release(r, { checks: ["node agree.js"], files: ["package.json", "package-lock.json", PLUGIN] });
    expect(ok.released).toBe(true);
    expect(read(r, PLUGIN).version).toBe("0.2.0");
  });
});

describe("checks in a release tree, never in the checkout", () => {
  const isBumped = `node -e "process.exit(require('./package.json').version === '0.2.0' && require('fs').readFileSync('CHANGELOG.md', 'utf8').includes('0.2.0') ? 0 : 1)"`;
  /** A project at v0.1.0 with a feat on top and an installed package, node_modules/dep, that git ignores. */
  function project() {
    const r = repo("0.1.0");
    writeFileSync(path.join(r, ".gitignore"), "node_modules/\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "chore: ignore packages");
    git(r, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
    commit(r, "feat: a");
    mkdirSync(path.join(r, "node_modules", "dep"), { recursive: true });
    writeFileSync(path.join(r, "node_modules", "dep", "index.js"), "module.exports = 42;\n");
    return r;
  }
  const read = (r: string, f: string) => JSON.parse(readFileSync(path.join(r, f), "utf8"));
  const untouched = (r: string, head: string) => {
    expect(git(r, "status", "--porcelain")).toBe("");
    expect(git(r, "rev-parse", "HEAD")).toBe(head);
    expect(read(r, "package.json").version).toBe("0.1.0");
    expect(existsSync(path.join(r, "CHANGELOG.md"))).toBe(false);
    expect(git(r, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(readFileSync(path.join(r, "node_modules", "dep", "index.js"), "utf8")).toContain("42");
  };

  it("a passing check sees the bumped versions and the installed packages, and the checkout stays as it was", async () => {
    const r = project();
    const head = git(r, "rev-parse", "HEAD");
    const dry = await release(r, { checks: [isBumped, `node -e "process.exit(require('dep') === 42 ? 0 : 1)"`] }, { dryRun: true });
    expect(dry.steps.filter((s) => s.endsWith("passed."))).toHaveLength(2);
    untouched(r, head);
  });

  it("a failing check leaves the checkout as it was", async () => {
    const r = project();
    const head = git(r, "rev-parse", "HEAD");
    await expect(release(r, { checks: [isBumped, "exit 3"] })).rejects.toThrow(/`exit 3` failed/);
    untouched(r, head);
  });

  it("a listed file missing from the commit stops the release before any check, and the checkout stays as it was", async () => {
    const r = project();
    // extra.json is in the checkout but not in the commit (ignored here), so the release tree has none.
    writeFileSync(path.join(r, "extra.json"), JSON.stringify({ version: "0.1.0" }) + "\n");
    writeFileSync(path.join(r, ".git", "info", "exclude"), "extra.json\n");
    const head = git(r, "rev-parse", "HEAD");
    await expect(release(r, { files: ["package.json", "extra.json"], checks: ["true"] })).rejects.toThrow(/extra.json/);
    untouched(r, head);
  });

  it("a check that changes tracked files changes nothing in the checkout or the release commit", async () => {
    const r = project();
    const head = git(r, "rev-parse", "HEAD");
    const ok = await release(r, { checks: [`node -e "require('fs').writeFileSync('README.md', 'rewritten by a check')"`] });
    expect(ok.released).toBe(true);
    expect(git(r, "status", "--porcelain")).toBe("");
    expect(readFileSync(path.join(r, "README.md"), "utf8")).toBe("test\n");
    expect(git(r, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["CHANGELOG.md", "package.json"]);
    expect(git(r, "rev-parse", "HEAD^")).toBe(head);
  });

  it("puts the checkout back when committing the release fails, so no half-written version is left", async () => {
    const r = project();
    const head = git(r, "rev-parse", "HEAD");
    // The commit in the checkout fails: the version files and changelog are written and staged by then.
    const noCommit: Shell = { run: (cmd, args, cwd, env) => (cmd === "git" && args[0] === "commit" && cwd === r ? { code: 1, stdout: "", stderr: "fatal: disk full" } : realShell.run(cmd, args, cwd, env)) };
    await expect(release(r, { checks: [isBumped] }, { shell: noCommit })).rejects.toThrow(/git commit .* failed: fatal: disk full/);
    untouched(r, head);
    expect(git(r, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(git(r, "tag", "--list")).toBe("v0.1.0");
  });

  it("without installed packages, runs the setup commands in the release tree first", async () => {
    const r = project();
    rmSync(path.join(r, "node_modules"), { recursive: true });
    const head = git(r, "rev-parse", "HEAD");
    const setup = [`node -e "const fs = require('fs'); fs.mkdirSync('node_modules/dep', { recursive: true }); fs.writeFileSync('node_modules/dep/index.js', 'module.exports = 7;')"`];
    const check = `node -e "process.exit(require('dep') === 7 ? 0 : 1)"`;
    const dry = await release(r, { checks: [check] }, { dryRun: true, setup });
    expect(dry.steps).toContain(`\`${check}\` passed.`);
    expect(existsSync(path.join(r, "node_modules"))).toBe(false);
    expect(git(r, "status", "--porcelain")).toBe("");
    expect(git(r, "rev-parse", "HEAD")).toBe(head);
    await expect(release(r, { checks: ["true"] }, { dryRun: true, setup: ["exit 4"] })).rejects.toThrow(/`exit 4` failed/);
  });

  it("clears a release tree left by a killed run, so its leftovers do not block the next", async () => {
    const r = project();
    const head = git(r, "rev-parse", "HEAD");
    // A killed run: its scratch folder, named for a process that is gone, and its worktree registration.
    const stale = mkdtempSync(path.join(scratchRoot(), `orchid-release-${NO_SUCH_PID}-`));
    git(r, "worktree", "add", "-q", "--detach", path.join(stale, "wt"), "HEAD");
    symlinkSync(path.join(r, "node_modules"), path.join(stale, "wt", "node_modules"), "junction");
    const ok = await release(r, { checks: [isBumped] });
    expect(ok.released).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(git(r, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(git(r, "status", "--porcelain")).toBe("");
    expect(git(r, "rev-parse", "HEAD^")).toBe(head);
    expect(readFileSync(path.join(r, "node_modules", "dep", "index.js"), "utf8")).toContain("42");
  });
});

describe("changelog helpers", () => {
  it("inserts under the title and reads the newest version", () => {
    const text = insertChangelog("# Changelog\n\nIntro.\n\n## 0.1.0\n\n- a\n", "## 0.2.0\n\n- b\n");
    expect(text).toBe("# Changelog\n\nIntro.\n\n## 0.2.0\n\n- b\n\n## 0.1.0\n\n- a\n");
    expect(changelogVersion("## Unreleased\n\n## [v1.2.0] - 2026\n", releaseConfig({}))).toBe("1.2.0");
  });
});

describe("milestone proposals", () => {
  it("waits to ask when a required item belongs to another phase, then checks the owner's answer against the current plan", async () => {
    const root = repo("0.5.1");
    const { ledger } = testProject(root);
    ledger.addTask({ id: "T1", title: "one", milestone: "M1" });
    ledger.updateTask("T1", { status: "done" });
    recordLanding(ledger, "T1", { commit: git(root, "rev-parse", "HEAD") });
    ledger.addTask({ id: "T2", issue: 22, title: "two", milestone: "M2" });
    const o = { ledger, root, config: cfg(), roadmap: "PLAN.md", shell: realShell };
    plan(root, scope("- Required #22"), o.roadmap);
    expect(proposeReleases(o)).toEqual([]);
    plan(root, scope("- Deferred #22 — v0.5.2"), o.roadmap);
    const [question] = proposeReleases(o);
    ledger.answerQuestion(question!.question!, "Approved", OWNER);
    expect(approvedProposals(ledger)[0]?.milestone).toBe("M1");
    plan(root, scope("- Required #22"), o.roadmap);
    await expect(runRelease({ ...o, milestone: "M1" })).rejects.toThrow(/#22 \(T2\) — two/);
    expect(git(root, "tag", "--list")).toBe("");
  });

  it("asks once when a milestone finishes, and only an approval leads to a release", () => {
    const r = repo();
    commit(r, "feat: a");
    const p = testProject(r);
    const t1 = p.ledger.addTask({ id: "T1", title: "one", milestone: "M1" });
    p.ledger.addTask({ id: "T2", title: "two", milestone: "M1" });
    const o = { ledger: p.ledger, config: cfg(), root: r, shell: realShell, now: NOW };
    expect(proposeReleases(o)).toEqual([]);
    for (const t of p.ledger.listTasks()) p.ledger.updateTask(t.id, { status: t.id === t1.id ? "done" : "dropped" });
    // Built on a branch is not released: the work must have landed.
    expect(completeMilestones(p.ledger)).toEqual([]);
    recordLanding(p.ledger, t1.id, { commit: "abc1234" });
    expect(completeMilestones(p.ledger)).toEqual(["M1"]);
    expect(proposeReleases({ ...o, config: cfg({ enabled: false }) })).toEqual([]);
    const asked = proposeReleases(o);
    expect(asked).toHaveLength(1);
    const q = p.ledger.getQuestion(asked[0]!.question!)!;
    expect(q.kind).toBe("confirm");
    expect(q.text).toContain('Milestone "M1" is complete. Release v0.1.0');
    expect(proposeReleases(o)).toEqual([]);
    expect(approvedProposals(p.ledger)).toEqual([]);
    p.ledger.answerQuestion(q.id, "Approved", OWNER);
    expect(approvedProposals(p.ledger).map((x) => x.milestone)).toEqual(["M1"]);
    expect(proposals(p.ledger)[0]!.status).toBe("approved");
    expect(proposeReleases({ ...o, config: cfg({ proposeOnMilestone: false }) })).toEqual([]);
  });
});

describe("orchid release", () => {
  async function orchid(cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t), now: () => NOW, releases: new FakeReleasePublisher() });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("lists all of v0.5.1's open requirements and allows an early release only once accounted for, without a forge (#422)", async () => {
    const r = repo("0.5.1");
    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ roadmap: "PLAN.md", release: { push: false } }));
    git(r, "add", "orchid.config.json");
    const required = "- Required G1\n- Required G4\n- Required G2\n- Required #3 — High items\n- Required G8\n- Optional G5\n\n**Release v0.5.2**\n- Required G6";
    plan(r, scope(required), "PLAN.md");
    const head = git(r, "rev-parse", "HEAD");
    const preview = await orchid(r, {}, "release", "next", "--json");
    expect(JSON.parse(preview.out).scopeProblem).toContain("G1 — no matching task");
    expect((await orchid(r, {}, "release", "--dry-run")).err).toContain("#3 — no matching task");
    expect(existsSync(path.join(r, ".orchid", "orchid.db"))).toBe(false);
    const { ledger } = testProject(r);
    for (const id of ["G1", "G2", "G3", "G4", "G5", "G6", "G8"]) ledger.addTask({ id, title: `Work ${id}`, issue: id === "G3" ? 3 : undefined });
    ledger.updateTask("G4", { status: "done" });
    ledger.updateTask("G2", { status: "dropped" });
    ledger.updateTask("G8", { status: "done" });
    recordLanding(ledger, "G8", { commit: head });
    const preview2 = await orchid(r, {}, "release", "next");
    expect(preview2.out).toContain("G4 — Work G4 (built)");
    expect(ledger.getSetting("release.required:v0.5.1")).toBeUndefined();
    const blocked = await orchid(r, {}, "release");
    expect(blocked.code).not.toBe(0);
    for (const text of ["G1 — Work G1", "G2 — Work G2 (dropped)", "#3 (G3) — Work G3", "G4 — Work G4 (built)"]) expect(blocked.err).toContain(text);
    expect(blocked.err).not.toMatch(/G[568]/);
    expect(git(r, "tag", "--list")).toBe("");
    expect(git(r, "rev-parse", "HEAD")).toBe(head);
    expect(existsSync(path.join(r, "CHANGELOG.md"))).toBe(false);
    // Neither erasing a row nor making it optional accounts for an agreed requirement.
    plan(r, scope("- Optional G1\n- Optional G5"), "PLAN.md");
    const again = await orchid(r, {}, "release");
    expect(again.err).toContain("G1 — Work G1");
    expect(again.err).toContain("G4 — Work G4");
    expect(again.err).not.toContain("G5");
    plan(r, scope("- Required G4\n- Deferred G1 — v0.5.2\n- Withdrawn G2 — old flow retired\n- Changed #3 — cover the parser only\n- Optional G5"), "PLAN.md");
    recordLanding(ledger, "G4", { commit: head });
    expect((await orchid(r, {}, "release")).code).toBe(0);
    expect(git(r, "tag", "--list")).toBe("v0.5.1");
    expect(ledger.getTask("G1")?.status).not.toBe("done");
    const next = await orchid(r, {}, "release", "--version", "0.5.2");
    expect(next.err).toContain("G1 — Work G1");
    expect(next.err).toContain("G6 — Work G6");
    expect(next.err).not.toContain("G2 — Work G2");
  });

  it("accepts the owner's landing commit only in the release history and without a matching open task", async () => {
    const r = repo("0.5.1");
    const landed = git(r, "rev-parse", "HEAD");
    const other = git(r, "commit-tree", "HEAD^{tree}", "-m", "elsewhere");
    plan(r, scope(`- Done G1 — ${other}`));
    await expect(release(r)).rejects.toThrow(/G1.*absent from this release/);
    plan(r, scope(`- Done G1 — ${landed}`));
    const { ledger } = testProject(r);
    ledger.addTask({ id: "G1", title: "known open work" });
    await expect(release(r, {}, { ledger })).rejects.toThrow(/known open work/);
    expect((await release(r)).released).toBe(true);
  });

  it("checks the release target against each landing and each named commit, including those on a PR (#422)", () => {
    const root = repo("0.5.1");
    plan(root, scope("- Required G1\n- Required #3"));
    const target = git(root, "rev-parse", "HEAD");
    writeFileSync(path.join(root, "feature.md"), "later");
    git(root, "add", "feature.md");
    commit(root, "feat: new work landed after the release branch was cut");
    const later = git(root, "rev-parse", "HEAD");
    const { ledger } = testProject(root);
    const project = { root, ledger, config: cfg() };
    ledger.addTask({ id: "G1", title: "Later work", issue: 3, status: "done" });
    ledger.addTask({ id: "G2", title: "Earlier work", issue: 3, status: "done" });
    recordLanding(ledger, "G1", { commit: later });
    recordLanding(ledger, "G2", { commit: target });
    // A subsequent sync can know the PR but have no new commit information.
    recordLanding(ledger, "G1", { pr: { number: 2, url: "" } });
    expect(scopeProblem(project, "v0.5.1", target)).toMatch(/#3 \(G1\).*absent from this release[\s\S]*G1 — commit/);
    expect(scopeProblem(project, "v0.5.1", target)).not.toContain("G2");
    expect(scopeProblem(project, "v0.5.1", later)).toBeUndefined();
    plan(root, scope(`- Done G1 — ${target}\n- Done G2 — ${later}\n- Withdrawn #3 — no longer needed`));
    const blocked = scopeProblem(project, "v0.5.1", target);
    expect(blocked).toContain(`G1 — commit ${later.slice(0, 10)} is absent`);
    expect(blocked).toContain(`G2 — commit ${later.slice(0, 10)} is absent`);
    expect(scopeProblem(project, "v0.5.1", later)).toBeUndefined();
  });

  it("rejects circular destinations for one item without ordering releases or mixing items", () => {
    const chain = "- Deferred G1 — v0.5.2\n\n**Release v0.5.2**\n- Deferred G1 — v0.5.3";
    expect(() => releaseScope(scope(chain.replace("v0.5.3", "v0.5.1")), cfg())).toThrow(/G1.*circle/);
    expect(() => releaseScope(scope(`${chain}\n\n**Release v0.5.3**\n- Deferred G1 — v0.5.1`), cfg())).toThrow(/G1.*circle/);
    const allowed = releaseScope(scope(`${chain}\n- Deferred G2 — v0.5.1`), cfg());
    expect(allowed).toContainEqual(expect.objectContaining({ tag: "v0.5.3", id: "G1", status: "Required" }));
    expect(allowed).toContainEqual(expect.objectContaining({ tag: "v0.5.1", id: "G2", status: "Required" }));
  });

  it("refuses ambiguous decisions and malformed scope, including a typo in a tag", () => {
    for (const rows of ["- Deferred G1", "- Changed G3", "- Withdrawn G4", "- Done G2 — approved", "- Deferred G1 — later", "- Deferred G1 — v0.5.1", "- Required G1\n- Optional G1", "- Require G1"]) {
      expect(() => releaseScope(scope(rows), cfg())).toThrow();
    }
    expect(() => releaseScope(scope("- Required G1", "0.5.1"), cfg())).toThrow(/tag prefix/);
    expect(() => releaseScope("<!-- orchid:release -->", cfg())).toThrow(/separate lines/);
    expect(releaseScope(scope("- Required G1", "ship-0.1.1"), cfg({ tagPrefix: "ship-" }))).toHaveLength(1);
    expect(releaseScope("No release commitments", cfg())).toEqual([]);
  });

  it("checks again when CI returns and keeps requirements for another tag independent", async () => {
    const r = repo("0.5.1");
    plan(r, scope("- Required G1"));
    const { ledger } = testProject(r);
    ledger.addTask({ id: "G1", title: "proof" });
    ledger.updateTask("G1", { status: "done" });
    recordLanding(ledger, "G1", { commit: git(r, "rev-parse", "HEAD") });
    await expect(release(r, {}, { ledger, ci: async () => {
      ledger.updateTask("G1", { status: "blocked" });
      return undefined;
    } })).rejects.toThrow(/G1 — proof \(blocked\)/);
    expect(git(r, "tag", "--list")).toBe("");
    expect((await release(r, {}, { ledger, override: { version: "0.5.2" } })).released).toBe(true);
  });

  it("previews, checks, refuses agents and cuts a release", async () => {
    const r = repo();
    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ release: { push: false } }));
    git(r, "add", ".");
    commit(r, "feat: a");
    expect((await orchid(r, {}, "release", "next")).out).toMatch(/^v0.1.0 \(minor, first release, prerelease\)/);
    expect((await orchid(r, {}, "release", "check")).out).toContain("agree");
    const agent = await orchid(r, { ORCHID_ROLE: "worker" }, "release");
    expect(agent.code).not.toBe(0);
    expect(agent.err).toMatch(/Agents do not cut releases/);
    const dry = await orchid(r, {}, "release", "--dry-run", "--bump", "major");
    expect(dry.out).toContain("Dry run: would release v0.1.0");
    const cut = await orchid(r, {}, "release", "--version", "0.2.0");
    expect(cut).toMatchObject({ code: 0, err: "" });
    expect(git(r, "tag", "--list")).toBe("v0.2.0");
    expect(existsSync(path.join(r, "CHANGELOG.md"))).toBe(true);
  });

  it("refuses to cut a release with versioning off, but still previews", async () => {
    const r = repo();
    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ release: { enabled: false, push: false } }));
    git(r, "add", ".");
    commit(r, "feat: a");
    const cut = await orchid(r, {}, "release");
    expect(cut.code).not.toBe(0);
    expect(cut.err).toMatch(/Versioning is off for this project/);
    expect(git(r, "tag", "--list")).toBe("");
    expect((await orchid(r, {}, "release", "next")).out).toMatch(/^v0.1.0/);
  });
});
