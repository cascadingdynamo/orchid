import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { landReady, landStream } from "../../src/streams/land.js";
import { mergeStreamPr, openStreamPr } from "../../src/streams/merge.js";
import { isSpikeStream } from "../../src/streams/spike.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";

/**
 * Spikes never land (#136): a stream holding a spike task is never pushed, gets no PR and is
 * never merged or recorded as merged, whoever asks and with whatever flag. Runs the real CLI on a
 * temp repository with a bare remote, against the fake forge, with green CI throughout.
 */

const CHECK = "ubuntu-latest · Node 22";

class GreenCi implements CiSource {
  async checkRuns(): Promise<CheckRun[]> {
    return [{ name: CHECK, status: "completed", conclusion: "success" }];
  }
}

async function world() {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, merge: { requiredChecks: [CHECK] } }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ci");
  git(repo, "push", "-q", "origin", "main");
  const pulls = new FakePullRequests();
  pulls.headOf = (branch) => {
    try {
      return git(remote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  const ci = new GreenCi();
  const orchid = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd: repo, env: {}, out: (t) => out.push(t), err: (t) => err.push(t), pulls, ci });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  git(repo, "checkout", "-q", "-b", "orchid/try-ui");
  git(repo, "commit", "-q", "--allow-empty", "-m", "spike: try the layout");
  git(repo, "checkout", "-q", "main");
  expect((await orchid("stream", "open", "try-ui", "--branch", "orchid/try-ui")).code).toBe(0);
  expect((await orchid("task", "add", "S1", "Try the layout", "--stream", "try-ui", "--kind", "spike")).code).toBe(0);
  const project = testProject(repo);
  const env = { ledger: project.ledger, root: repo, orchidDir: project.paths.dir, config: loadConfig(repo), pulls, ci };
  const remoteBranch = () => {
    try {
      return git(remote, "rev-parse", "refs/heads/orchid/try-ui");
    } catch {
      return undefined;
    }
  };
  return { repo, remote, pulls, orchid, env, remoteBranch, mainOnRemote: () => git(remote, "rev-parse", "refs/heads/main") };
}

describe("a spike never lands", () => {
  it("is never pushed and gets no PR, from the CLI or from Orchid's own landing pass", async () => {
    const w = await world();
    const main = w.mainOnRemote();
    expect(isSpikeStream(w.env.ledger, "try-ui")).toBe(true);
    const pr = await w.orchid("stream", "pr", "try-ui");
    expect(pr.code).not.toBe(0);
    expect(pr.err).toContain("spike code never lands on main");
    await expect(openStreamPr(w.env, "try-ui")).rejects.toThrow(/never lands/);
    // Finished: the daemon's pass leaves it alone.
    w.env.ledger.updateTask("S1", { status: "done" });
    expect(await landReady(w.env)).toEqual([]);
    expect(w.pulls.prs).toEqual([]);
    expect(w.pulls.calls.filter((c) => c.startsWith("create"))).toEqual([]);
    expect(w.remoteBranch()).toBeUndefined();
    expect(w.mainOnRemote()).toBe(main);
  });

  it("is never merged, even with a PR someone opened by hand and green CI", async () => {
    const w = await world();
    // A PR opened outside Orchid for the spike's branch: still never merged.
    git(w.repo, "push", "-q", "origin", "orchid/try-ui");
    await w.pulls.create({ head: "orchid/try-ui", base: "main", title: "spike", body: "" });
    w.env.ledger.updateTask("S1", { status: "done" });
    const merge = await w.orchid("stream", "merge", "try-ui");
    expect(merge.code).not.toBe(0);
    expect(merge.err).toContain("spike code never lands on main");
    expect((await landStream(w.env, "try-ui", { owner: true })).merged).toBe(false);
    expect((await mergeStreamPr(w.env, "try-ui")).problems.join(" ")).toContain("never lands");
    expect(w.pulls.calls.filter((c) => c.startsWith("merge"))).toEqual([]);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    // Nor recorded as merged by hand, with or without --force.
    expect((await w.orchid("stream", "update", "try-ui", "--status", "merged")).code).not.toBe(0);
    expect((await w.orchid("stream", "update", "try-ui", "--status", "merged", "--force")).code).not.toBe(0);
    expect(w.env.ledger.getStream("try-ui")!.status).not.toBe("merged");
  });

  it("a normal stream still opens its PR (the rule is only for spikes)", async () => {
    const w = await world();
    w.env.ledger.setSetting("task.kind:S1", undefined);
    expect(isSpikeStream(w.env.ledger, "try-ui")).toBe(false);
    const pr = await w.orchid("stream", "pr", "try-ui");
    expect(pr.code).toBe(0);
    expect(w.pulls.prs).toHaveLength(1);
  });
});
