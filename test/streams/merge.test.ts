import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { checksState, FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { missingLinks, prBody, prRequired } from "../../src/streams/merge.js";
import { FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

/**
 * Streams land on main only through a PR with green CI (issue #45). Each test runs the real
 * CLI on a temp repository with a bare remote and CI files, against the fake forge.
 */

const UBUNTU = "ubuntu-latest · Node 22";

class FakeCi implements CiSource {
  readonly runs = new Map<string, CheckRun[]>();
  async checkRuns(sha: string): Promise<CheckRun[]> {
    return this.runs.get(sha) ?? [];
  }
  set(sha: string, conclusion: string | null, name = UBUNTU) {
    this.runs.set(sha, [{ name, status: conclusion ? "completed" : "in_progress", conclusion }]);
  }
}

interface World {
  repo: string;
  remote: string;
  pulls: FakePullRequests;
  ci: FakeCi;
  orchid: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
  ledger: () => Project["ledger"];
  head: () => string;
  commitOnBranch: (msg: string) => void;
}

/** A repo with an origin remote, CI files and a forge, a stream `parser` on orchid/parser with task T1 (issue #45). */
async function world(config: Record<string, unknown> = {}): Promise<World> {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, gates: { pr_links: "block" }, merge: { requiredChecks: [UBUNTU] }, ...config }));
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
  // Merging on the forge moves the remote's main to the PR's head (a fast-forward here).
  pulls.onMerge = (pr) => git(repo, "push", "-q", "origin", `${pr.headSha}:refs/heads/main`);
  const ci = new FakeCi();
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
  git(repo, "branch", "orchid/parser");
  const w: World = {
    repo,
    remote,
    pulls,
    ci,
    orchid,
    ledger: () => new Project(projectPaths(repo, {}), new FakeSessionProbe()).ledger,
    head: () => git(repo, "rev-parse", "refs/heads/orchid/parser"),
    commitOnBranch: (msg) => {
      git(repo, "checkout", "-q", "orchid/parser");
      git(repo, "commit", "-q", "--allow-empty", "-m", msg);
      git(repo, "checkout", "-q", "main");
    },
  };
  w.commitOnBranch("feat: tokenizer");
  expect((await orchid("stream", "open", "parser", "--branch", "orchid/parser")).code).toBe(0);
  expect((await orchid("task", "add", "T1", "Tokenizer", "--stream", "parser", "--status", "planned", "--issue", "45")).code).toBe(0);
  mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
  writeFileSync(path.join(repo, ".orchid", "plans", "T1.md"), "# T1\nAn exception to ADR #46.\n");
  w.ledger().logEvent("adr.filed", { issue: 52, title: "Tokens", task: "T1" });
  return w;
}

const finish = (w: World) => w.ledger().updateTask("T1", { status: "done" });

describe("orchid stream pr", () => {
  it("AC1: pushes the branch and opens a PR with Closes, Plan and Decision lines; a rerun updates the same PR", async () => {
    const w = await world();
    const first = await w.orchid("stream", "pr", "parser");
    expect(first).toMatchObject({ code: 0, out: "Opened PR #100 for parser: https://forge.test/pr/100" });
    expect(git(w.remote, "rev-parse", "refs/heads/orchid/parser")).toBe(w.head());
    const pr = w.pulls.prs[0]!;
    expect(pr).toMatchObject({ head: "orchid/parser", base: "main", title: "Tokenizer (T1)" });
    expect(pr.body).toContain("Closes #45");
    expect(pr.body).toContain("Plan: .orchid/plans/T1.md");
    expect(pr.body).toContain("Decision: #46");
    expect(pr.body).toContain("Decision: #52");
    expect(w.ledger().getSetting("github.pr:parser")).toBe(JSON.stringify({ number: 100, url: "https://forge.test/pr/100" }));

    // The owner adds a note; new work is pushed; the rerun keeps the note and the one PR.
    await w.pulls.update(100, { body: `Owner note.\n\n${pr.body}` });
    w.commitOnBranch("feat: more tokens");
    const again = await w.orchid("stream", "pr", "parser");
    expect(again).toMatchObject({ code: 0, out: "Updated PR #100 for parser: https://forge.test/pr/100" });
    expect(w.pulls.prs).toHaveLength(1);
    expect(w.pulls.prs[0]!.body.startsWith("Owner note.")).toBe(true);
    expect(w.pulls.prs[0]!.body.match(/Closes #45/g)).toHaveLength(1);
    expect(git(w.remote, "rev-parse", "refs/heads/orchid/parser")).toBe(w.head());
  });

  it("AC1: never force-pushes over commits the remote branch has", async () => {
    const w = await world();
    git(w.repo, "branch", "other", "main");
    git(w.repo, "checkout", "-q", "other");
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "someone else");
    git(w.repo, "checkout", "-q", "main");
    git(w.repo, "push", "-q", "origin", "other:refs/heads/orchid/parser");
    const r = await w.orchid("stream", "pr", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/origin\/orchid\/parser has commits this branch lacks.*never force-push/);
    expect(w.pulls.prs).toHaveLength(0);
  });
});

describe("orchid stream merge", () => {
  it("AC2: merges through the PR only when the tasks are done and the required checks are green", async () => {
    const w = await world();
    let r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("parser has no PR. Open it with orchid stream pr parser.");
    const worker = await runCli(["stream", "merge", "parser"], { cwd: w.repo, env: { ORCHID_ROLE: "worker" }, out: () => undefined, err: () => undefined, pulls: w.pulls, ci: w.ci }).catch(() => 1);
    expect(worker).toBe(1);
    expect(w.pulls.calls).toEqual(["find orchid/parser"]);

    await w.orchid("stream", "pr", "parser");
    const sha = w.head();
    r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Tasks not done: T1 (planned).");
    expect(r.err).toContain(`CI on ${sha.slice(0, 7)} is not green (not reported: ${UBUNTU})`);

    finish(w);
    w.ci.set(sha, null);
    r = await w.orchid("stream", "merge", "parser");
    expect(r.err).toContain(`still running: ${UBUNTU}`);
    w.ci.set(sha, "failure");
    r = await w.orchid("stream", "merge", "parser");
    expect(r.err).toContain(`failed: ${UBUNTU}`);
    expect(r.err).not.toContain("Tasks not done");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    expect(w.ledger().getStream("parser")!.status).toBe("open");

    // A commit not yet in the PR: CI on the PR's head says nothing about it.
    w.ci.set(sha, "success");
    w.commitOnBranch("feat: late");
    r = await w.orchid("stream", "merge", "parser");
    expect(r.err).toMatch(/orchid\/parser is at \w{7} but PR #100 is at \w{7}\. Push it with orchid stream pr parser/);
    await w.orchid("stream", "pr", "parser");
    w.ci.set(w.head(), "success");

    r = await w.orchid("stream", "merge", "parser");
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toContain("Merged PR #100 for parser. main is now at origin/main.");
    expect(w.pulls.calls).toContain(`merge 100 ${w.head()}`);
    expect(w.pulls.prs[0]!.merged).toBe(true);
    expect(w.ledger().getStream("parser")!.status).toBe("merged");
    expect(git(w.repo, "rev-parse", "main")).toBe(w.head());
  });

  it("AC2: the forge's branch protection names the required checks, over the config's list", async () => {
    const w = await world();
    await w.orchid("stream", "pr", "parser");
    finish(w);
    w.pulls.protection.set("main", ["build", "test"]);
    w.ci.runs.set(w.head(), [
      { name: UBUNTU, status: "completed", conclusion: "success" },
      { name: "build", status: "completed", conclusion: "success" },
    ]);
    const r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("not reported: test");
  });
});

describe("marking a stream merged", () => {
  it("AC3: is refused without a merged PR where PRs are required, and allowed once the PR merged", async () => {
    const w = await world();
    let r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Refused: parser has no PR, and streams here reach main only through a merged PR \(the origin remote runs CI/);
    await w.orchid("stream", "pr", "parser");
    r = await w.orchid("stream", "update", "parser", "--status", "merged", "--force");
    expect(r.code).toBe(1);
    expect(r.err).toContain("parser has PR #100, not merged");
    expect(w.ledger().getStream("parser")!.status).toBe("open");

    // The owner merged it on the forge: recording it is fine.
    w.pulls.prs[0]!.merged = true;
    r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r).toMatchObject({ code: 0, out: "parser: merged" });
  });

  it("AC3: is allowed without a PR when merge.requirePr is off", async () => {
    const w = await world({ merge: { requirePr: false } });
    const r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r).toMatchObject({ code: 0, out: "parser: merged" });
    expect(w.pulls.calls).toEqual([]);
  });

  it("requires PRs only with a remote, a forge and CI", () => {
    const plain = tempRepo();
    const cfg = { github: { repo: "me/app" } };
    expect(prRequired(plain, cfg)).toEqual({ on: false, why: "no origin remote" });
    git(plain, "remote", "add", "origin", "https://github.com/me/app.git");
    expect(prRequired(plain, cfg)).toEqual({ on: false, why: "no CI files" });
    expect(prRequired(plain, {})).toEqual({ on: false, why: "no forge (github.repo is not set)" });
    mkdirSync(path.join(plain, ".github", "workflows"), { recursive: true });
    expect(prRequired(plain, cfg).on).toBe(false);
    writeFileSync(path.join(plain, ".github", "workflows", "ci.yml"), "name: CI\n");
    expect(prRequired(plain, cfg)).toEqual({ on: true, why: "the origin remote runs CI (.github/workflows)" });
    expect(prRequired(plain, { ...cfg, merge: { requirePr: false } })).toEqual({ on: false, why: "merge.requirePr is false" });
  });
});

describe("the pr_links gate on the real PR", () => {
  it("AC5: passes or fails from the PR body read through the forge", async () => {
    const w = await world();
    await w.orchid("stream", "pr", "parser");
    finish(w);
    w.ci.set(w.head(), "success");
    // Someone trims the description on the forge: the merge reads it there and refuses.
    await w.pulls.update(100, { body: "Closes #45\nPlan: .orchid/plans/T1.md\nDecision: #46" });
    let r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("PR #100 for parser lacks: Decision: #52. Rerun orchid stream pr parser to write them.");
    expect(w.ledger().listEvents({ kind: "gate.blocked" }).some((e) => e.payload.gate === "pr_links")).toBe(true);
    await w.orchid("stream", "pr", "parser");
    r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(0);
  });

  it("AC5: reads Closes, Plan and Decision lines, and keeps the owner's text around Orchid's", () => {
    const links = { closes: [45], plans: [".orchid/plans/T1.md"], decisions: [46] };
    expect(missingLinks("Fixes #45\n- Plan: `.orchid/plans/T1.md`\nDecision: #46", links)).toEqual([]);
    expect(missingLinks("See #45. Decision: #460", links)).toEqual(["Closes #45", "Plan: .orchid/plans/T1.md", "Decision: #46"]);
    const body = prBody([], links, "Intro.\n\n<!-- orchid:links -->\nold\n<!-- /orchid:links -->\n\nOutro.");
    expect(body).toBe("Intro.\n\n<!-- orchid:links -->\n\nCloses #45\nPlan: .orchid/plans/T1.md\nDecision: #46\n<!-- /orchid:links -->\n\nOutro.");
  });
});

describe("required checks", () => {
  it("counts a passing rerun, and without a list needs every check that ran", () => {
    const runs: CheckRun[] = [
      { name: "a", status: "completed", conclusion: "failure" },
      { name: "a", status: "completed", conclusion: "success" },
      { name: "win", status: "completed", conclusion: "failure" },
    ];
    expect(checksState(runs, ["a"]).green).toBe(true);
    expect(checksState(runs)).toMatchObject({ green: false, failed: ["win"] });
    expect(checksState([])).toMatchObject({ green: false });
  });
});
