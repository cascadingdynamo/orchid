import { execFileSync } from "node:child_process";
import { OWNER } from "../../src/authority/index.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { releaseConfig } from "../../src/release/config.js";
import { FakeReleasePublisher } from "../../src/release/publisher.js";
import { runRelease } from "../../src/release/release.js";
import { realShell, type Shell } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { recordLanding } from "../../src/streams/work-state.js";

/** Nothing is released unless CI is green on the forge (ADR #47, issue #45). */

const NOW = new Date("2026-12-05T12:00:00Z");

function repoWithCi(release: Record<string, unknown>) {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const r = tempRepo();
  git(r, "remote", "add", "origin", remote);
  mkdirSync(path.join(r, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(r, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(r, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(r, "package.json"), JSON.stringify({ name: "x", version: "0.1.0" }, null, 2) + "\n");
  writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, merge: { requiredChecks: ["ubuntu"] }, release: { push: false, checks: ["true"], requireFreshDocs: false, ...release } }));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "feat: a");
  git(r, "push", "-q", "origin", "main");
  return r;
}

class FakeCi implements CiSource {
  readonly runs = new Map<string, CheckRun[]>();
  async checkRuns(sha: string): Promise<CheckRun[]> {
    return this.runs.get(sha) ?? [];
  }
}

/** The fake forge, whose branches are the bare remote's (main's real head comes from here, #89). */
function forgeOf(r: string): FakePullRequests {
  const pulls = new FakePullRequests();
  const remote = git(r, "remote", "get-url", "origin");
  pulls.headOf = (branch) => {
    try {
      return git(remote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  return pulls;
}

async function release(r: string, ci: FakeCi, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let code: number;
  try {
    code = await runCli(["release", ...argv], { cwd: r, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), now: () => NOW, releases: new FakeReleasePublisher(), ci, pulls: forgeOf(r) });
  } catch (e) {
    code = 1;
    err.push((e as Error).message);
  }
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("orchid release and forge CI", () => {
  it("AC6: refuses a commit whose required checks are not all green, even when release.checks pass, naming them", async () => {
    const r = repoWithCi({});
    const head = git(r, "rev-parse", "HEAD");
    const ci = new FakeCi();
    let res = await release(r, ci);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("`true` passed.");
    expect(res.err).toContain(`CI on ${head.slice(0, 7)} is not green on the forge, so no release: not reported: ubuntu`);
    expect(git(r, "tag", "--list")).toBe("");

    ci.runs.set(head, [
      { name: "ubuntu", status: "completed", conclusion: "failure" },
      { name: "windows", status: "completed", conclusion: "failure" },
    ]);
    res = await release(r, ci, "--dry-run");
    expect(res.err).toContain("failed: ubuntu");
    expect(res.err).not.toContain("windows");

    ci.runs.set(head, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    res = await release(r, ci);
    expect(res.code).toBe(0);
    expect(res.out).toContain(`CI on ${head.slice(0, 7)} is green on the forge.`);
    expect(git(r, "tag", "--list")).toBe("v0.1.0");
  });

  it("AC6: does not ask the forge where streams need no PR", async () => {
    const r = repoWithCi({});
    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ merge: { requirePr: false }, release: { push: false, checks: [], requireFreshDocs: false } }));
    git(r, "commit", "-q", "-am", "chore: no forge");
    const res = await release(r, new FakeCi());
    expect(res.code).toBe(0);
    expect(res.out).not.toContain("on the forge");
  });

  it("treats a push refused by branch protection as expected, pointing at a PR", async () => {
    const r = repoWithCi({});
    const shell: Shell = {
      run: (cmd, args, cwd) =>
        cmd === "git" && args[0] === "push" ? { code: 1, stdout: "", stderr: "remote: error: GH006: Protected branch update failed for refs/heads/main." } : realShell.run(cmd, args, cwd),
    };
    const res = await runRelease({ root: r, config: releaseConfig({ checks: [] }), shell, now: NOW, ci: async () => undefined });
    expect(res.released).toBe(false);
    expect(res.steps.at(-1)).toMatch(/main is protected on the forge.*not retried.*land it through a PR with green CI \(for a stream, orchid stream pr\)/);
  });

  it("AC6: where PRs are required, a version commit goes through a PR, never to main", async () => {
    const r = repoWithCi({ push: true });
    const remote = git(r, "remote", "get-url", "origin");
    const head = git(r, "rev-parse", "HEAD");
    const ci = new FakeCi();
    ci.runs.set(head, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    const res = await release(r, ci);
    expect(res.code).toBe(0);
    expect(res.out).toContain("Opened PR #100 for v0.1.0");
    expect(git(r, "tag", "--list")).toBe("");
    expect(git(r, "rev-parse", "HEAD")).toBe(head);
    expect(git(remote, "rev-parse", "main")).toBe(head);
  });

  it("AC6: a release that writes no files tags the green commit and pushes just the tag", async () => {
    const r = repoWithCi({ push: true, publish: false, files: [], changelog: false, checks: [] });
    const remote = git(r, "remote", "get-url", "origin");
    const tagged = git(r, "rev-parse", "HEAD");
    const ci = new FakeCi();
    ci.runs.set(tagged, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    const res = await release(r, ci);
    expect(res).toMatchObject({ code: 0 });
    expect(res.out).toContain("Pushed v0.1.0 to origin.");
    expect(git(remote, "rev-parse", "v0.1.0^{commit}")).toBe(tagged);
    expect(git(remote, "rev-parse", "main")).toBe(tagged);
  });

  it("a tag-only release from a main that is ahead of the forge's main is refused, and never pushes main (#89)", async () => {
    const r = repoWithCi({ push: true, publish: false, files: [], changelog: false, checks: [] });
    const remote = git(r, "remote", "get-url", "origin");
    const remoteMain = git(remote, "rev-parse", "main");
    git(r, "commit", "-q", "--allow-empty", "-m", "fix: local only");
    const head = git(r, "rev-parse", "HEAD");
    const ci = new FakeCi();
    ci.runs.set(head, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    const res = await release(r, ci);
    // A tag on a commit the forge's main doesn't have would publish unlanded work.
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/refs\/heads\/main is at \w{7}, which is not on the forge's main/);
    expect(git(r, "tag", "--list")).toBe("");
    expect(git(remote, "tag", "--list")).toBe("");
    expect(git(remote, "rev-parse", "main")).toBe(remoteMain);
  });

  it("AC6: --dry-run previews, saying a real run would open a release PR", async () => {
    const r = repoWithCi({ push: true });
    const head = git(r, "rev-parse", "HEAD");
    const ci = new FakeCi();
    ci.runs.set(head, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    const res = await release(r, ci, "--dry-run");
    expect(res.code).toBe(0);
    expect(res.out).toContain("A real run would commit the version on release/v0.1.0 and open a PR into main");
    expect(res.out).toContain("Dry run: would release v0.1.0");
    expect(git(r, "tag", "--list")).toBe("");
  });
});

describe("milestone releases from the daemon", () => {
  async function milestone(release: Record<string, unknown>, ci: FakeCi, after?: (daemon: Awaited<ReturnType<typeof startDaemon>>, r: string, pulls: FakePullRequests) => Promise<void>) {
    const r = repoWithCi(release);
    const cfg = JSON.parse(readFileSync(path.join(r, "orchid.config.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ ...cfg, github: { repo: "me/app", dryRun: true } }));
    git(r, "commit", "-q", "-am", "chore: no sync in tests");
    git(r, "push", "-q", "origin", "main");
    const lines: string[] = [];
    const pulls = forgeOf(r);
    const forge = { pulls: () => pulls, ci: () => ci };
    const daemon = await startDaemon({ projects: [{ name: "app", root: r, supervise: false }], runner: new FakeSessionRunner(), log: (l) => lines.push(l), forge: () => forge, releases: () => new FakeReleasePublisher() });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      ledger.addTask({ id: "T1", title: "one", milestone: "M1" });
      ledger.updateTask("T1", { status: "done" });
      recordLanding(ledger, "T1", { commit: "abc1234" });
      await daemon.releases(NOW);
      const asked = ledger.listQuestions().find((q) => q.text.includes('Milestone "M1"'))!;
      ledger.answerQuestion(asked.id, "Approved", OWNER);
      await daemon.releases(NOW);
      await after?.(daemon, r, pulls);
    } finally {
      await daemon.stop();
    }
    return { r, log: lines.join("\n") };
  }

  it("AC6: are gated on the forge's CI, like orchid release", async () => {
    const { r, log } = await milestone({}, new FakeCi());
    expect(log).toMatch(/Release for milestone "M1" stopped: CI on \w{7} is not green on the forge, so no release: not reported: ubuntu/);
    expect(git(r, "tag", "--list")).toBe("");
  });

  it("AC6: land their version commit through a PR where PRs are required, tagged by the land loop once it merges", async () => {
    const ci = new FakeCi();
    ci.checkRuns = async () => [{ name: "ubuntu", status: "completed", conclusion: "success" }];
    let proposal: unknown;
    const { r, log } = await milestone({ push: true }, ci, async (daemon, root, pulls) => {
      const remote = git(root, "remote", "get-url", "origin");
      expect(git(root, "tag", "--list")).toBe("");
      expect(pulls.prs.map((p) => p.head)).toEqual(["release/v0.1.0"]);
      pulls.headOf = (branch) => git(remote, "rev-parse", `refs/heads/${branch}`);
      pulls.onMerge = (pr) => git(root, "push", "-q", "origin", `${pr.headSha}:refs/heads/main`);
      await daemon.land();
      await daemon.land();
      proposal = JSON.parse(daemon.projects[0]!.project.ledger.getSetting("release.proposals")!)[0];
    });
    expect(log).toContain('Milestone "M1": Opened PR #100 for v0.1.0; it is tagged and published once CI is green and it merges.');
    expect(log.match(/Released v0\.1\.0: PR #100 merged/g)).toHaveLength(1);
    expect(git(git(r, "remote", "get-url", "origin"), "tag", "--list")).toBe("v0.1.0");
    expect(proposal).toMatchObject({ milestone: "M1", status: "released" });
  });
});
