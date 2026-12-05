import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { releaseConfig } from "../../src/release/config.js";
import { FakeReleasePublisher } from "../../src/release/publisher.js";
import { runRelease } from "../../src/release/release.js";
import { realShell, type Shell } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";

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

async function release(r: string, ci: FakeCi, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let code: number;
  try {
    code = await runCli(["release", ...argv], { cwd: r, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), now: () => NOW, releases: new FakeReleasePublisher(), ci, pulls: new FakePullRequests() });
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

  it("AC6: where PRs are required, never pushes a version commit to main; a tag-only release pushes just the tag", async () => {
    const r = repoWithCi({ push: true });
    const remote = git(r, "remote", "get-url", "origin");
    const head = git(r, "rev-parse", "HEAD");
    const ci = new FakeCi();
    ci.runs.set(head, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    let res = await release(r, ci);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("would push a version commit straight to main");
    expect(res.err).toContain("GH-45-release-pr");
    expect(git(r, "tag", "--list")).toBe("");
    expect(git(r, "rev-parse", "HEAD")).toBe(head);

    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, merge: { requiredChecks: ["ubuntu"] }, release: { push: true, publish: false, files: [], changelog: false, checks: [], requireFreshDocs: false } }));
    git(r, "commit", "-q", "-am", "chore: tags only");
    git(r, "push", "-q", "origin", "main");
    const tagged = git(r, "rev-parse", "HEAD");
    ci.runs.set(tagged, [{ name: "ubuntu", status: "completed", conclusion: "success" }]);
    res = await release(r, ci);
    expect(res).toMatchObject({ code: 0 });
    expect(res.out).toContain("Pushed v0.1.0 to origin.");
    expect(git(remote, "rev-parse", "v0.1.0^{commit}")).toBe(tagged);
    expect(git(remote, "rev-parse", "main")).toBe(tagged);
  });
});
