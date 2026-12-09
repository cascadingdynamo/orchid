import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { OWNER, recordSession } from "../../src/authority/index.js";
import { protectedUnder, shellWriteProblem } from "../../src/authority/paths.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { checksState, FakePullRequests, OPEN_THREADS } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { Project } from "../../src/ledger/project.js";
import { landedProblem, missingLinks, prBody, prRequired } from "../../src/streams/merge.js";
import { landReady, protectedFilesChanged, protectedHold } from "../../src/streams/land.js";
import { REFETCH } from "../../src/streams/pre-merge.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { ownsPath } from "../../src/streams/next.js";
import { blindBrief, blindReview, claimReviewerSession, finishBlindReview, pendingBlindReviews, preMergeReview, recordFinding, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { syncGitHub } from "../../src/github/record.js";
import { loadConfig } from "../../src/config.js";
/**
 * The host's own platform, for Orchid's git while a test fakes another (onPlatform below): the
 * fake is for how Orchid judges names, and git still runs on this host, where a Windows-only rule
 * (a cwd must be a drive path, #283) would refuse every POSIX folder.
 */
const realPlatform = vi.hoisted(() => Object.getOwnPropertyDescriptor(process, "platform")!);
vi.mock("../../src/git/daemon-git.js", async (actual) => {
  const real = await actual<typeof import("../../src/git/daemon-git.js")>();
  const onHost = <T,>(run: () => T): T => {
    const faked = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", realPlatform);
    try {
      return run();
    } finally {
      Object.defineProperty(process, "platform", faked);
    }
  };
  // gate-read reads through runGit (#364): it runs on the host too.
  return { ...real, execGit: ((...a: Parameters<typeof real.execGit>) => onHost(() => real.execGit(...a))) as typeof real.execGit, runGit: ((...a: Parameters<typeof real.runGit>) => onHost(() => real.runGit(...a))) as typeof real.runGit };
});
import { commitTree, dropObject, git, tempDir, tempRepo, testProject, treeNames, type TreeEntry } from "../helpers.js";

/**
 * Streams land on main only through a PR with green CI (issue #45). Each test runs the real
 * CLI on a temp repository with a bare remote and CI files, against the fake forge.
 */

const UBUNTU = "ubuntu-latest · Node 22";

class FakeCi implements CiSource {
  readonly runs = new Map<string, CheckRun[]>();
  /** Runs while the checks are read: a push that lands between the check and the merge. */
  onCheck?: () => void;
  async checkRuns(sha: string): Promise<CheckRun[]> {
    this.onCheck?.();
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
    ledger: () => testProject(repo).ledger,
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
  it("ends Orchid's part with \"via Orchid\" while attribution.orchid is on, and flags credit lines a switch turned off", async () => {
    const on = await world();
    await on.orchid("stream", "pr", "parser");
    expect(on.pulls.prs[0]!.body).toMatch(/\nvia Orchid\n<!-- \/orchid:links -->/);

    const off = await world({ attribution: { claude: false, orchid: false } });
    await off.orchid("stream", "pr", "parser");
    expect(off.pulls.prs[0]!.body).not.toContain("via Orchid");
    await off.pulls.update(100, { body: `${off.pulls.prs[0]!.body}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)` });
    const again = await off.orchid("stream", "pr", "parser");
    expect(again.code).toBe(0);
    expect(again.err).toMatch(/PR #100 body line \d+ \("🤖 Generated with \[Claude Code\].*is a Claude Code credit line, and attribution.claude is off/);
    expect(off.ledger().listEvents({ kind: "gate.would_block" }).some((e) => e.payload.gate === "attribution")).toBe(true);
  });

  it("AC1: pushes the branch and opens a PR with Closes, Plan and Decision lines; a rerun updates the same PR", async () => {
    const w = await world();
    const first = await w.orchid("stream", "pr", "parser");
    expect(first).toMatchObject({ code: 0, out: "Opened PR #100 for parser: https://forge.test/pr/100" });
    expect(git(w.remote, "rev-parse", "refs/heads/orchid/parser")).toBe(w.head());
    const pr = w.pulls.prs[0]!;
    expect(pr).toMatchObject({ head: "orchid/parser", base: "main", title: "Tokenizer (T1)" });
    // T1 is only planned: its work is not in the PR, so the PR must not close its issue.
    expect(pr.body).not.toContain("Closes #45");
    expect(pr.body).toContain("Plan: .orchid/plans/T1.md");
    expect(pr.body).toContain("Decision: #46");
    expect(pr.body).toContain("Decision: #52");
    expect(w.ledger().getSetting("github.pr:parser")).toBe(JSON.stringify({ number: 100, url: "https://forge.test/pr/100" }));

    // The owner adds a note; new work is pushed; the rerun keeps the note and the one PR.
    await w.pulls.update(100, { body: `Owner note.\n\n${pr.body}` });
    w.commitOnBranch("feat: more tokens");
    finish(w);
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

    const head = w.head();
    r = await w.orchid("stream", "merge", "parser");
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toContain("Merged PR #100 for parser. main is now at origin/main.");
    expect(w.pulls.calls).toContain(`merge 100 ${head}`);
    expect(w.pulls.prs[0]!.merged).toBe(true);
    expect(w.ledger().getStream("parser")!.status).toBe("merged");
    expect(git(w.repo, "rev-parse", "main")).toBe(head);
    // The merged branch is cleaned up, here and on the remote (branches.cleanup is on by default).
    expect(r.out).toContain(`Cleaned up: deleted local branch orchid/parser (was at ${head.slice(0, 7)}); deleted origin/orchid/parser (was at ${head.slice(0, 7)}). Undo with orchid branch restore orchid/parser.`);
    expect(git(w.repo, "branch", "--list", "orchid/parser")).toBe("");
    expect(git(w.remote, "branch", "--list", "orchid/parser")).toBe("");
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

  it("AC2: with no required checks known, CI is never green", async () => {
    const w = await world({ merge: {} });
    await w.orchid("stream", "pr", "parser");
    finish(w);
    w.ci.set(w.head(), "success");
    const r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("no required checks are known: the forge's branch protection for main could not be read and merge.requiredChecks is not set");
  });

  it("AC2: the merge is pinned to the checked commit, so a push in between makes it fail", async () => {
    const w = await world();
    finish(w);
    await w.orchid("stream", "pr", "parser");
    w.ci.set(w.head(), "success");
    w.ci.onCheck = () => {
      w.ci.onCheck = undefined;
      w.commitOnBranch("feat: sneaked in");
      git(w.repo, "push", "-q", "origin", "orchid/parser");
    };
    const r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Head of #100 moved");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    expect(w.ledger().getStream("parser")!.status).toBe("open");
  });

  it("AC2: refuses a worker however it is run: env -u ORCHID_ROLE, inside orchid run, from a worktree, or by session", async () => {
    const w = await world();
    const merge = async (env: NodeJS.ProcessEnv, cwd = w.repo) => {
      const err: string[] = [];
      const code = await runCli(["stream", "merge", "parser"], { cwd, env, out: () => undefined, err: (t) => err.push(t), pulls: w.pulls, ci: w.ci }).catch((e: Error) => (err.push(e.message), 1));
      return { code, err: err.join("\n") };
    };
    expect(await merge({ ORCHID_ROLE: "worker" })).toMatchObject({ code: 1, err: expect.stringContaining("workers do not merge streams") });
    // What `orchid run x -- env -u ORCHID_ROLE orchid stream merge` leaves: no role, but a held job.
    expect(await merge({ ORCHID_JOB_HELD: "1" })).toMatchObject({ code: 1, err: expect.stringContaining("not inside orchid run") });
    const wt = path.join(path.dirname(w.repo), "wt");
    git(w.repo, "worktree", "add", "-q", "-b", "feat/wt", wt);
    expect(await merge({}, wt)).toMatchObject({ code: 1, err: expect.stringContaining("not the main checkout") });
    w.ledger().registerAgent({ id: "w9", role: "worker", session_id: "sess-9" });
    expect(await merge({ ORCHID_SESSION_ID: "sess-9" })).toMatchObject({ code: 1, err: expect.stringContaining("workers do not merge streams") });
    expect(w.pulls.calls).toEqual([]);
  });
});

describe("marking a stream merged", () => {
  it("AC3: is refused without a merged PR where PRs are required, and allowed once the PR merged", async () => {
    const w = await world();
    let r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Refused: parser is not on main \(it has no PR\), and streams here reach main only through a merged PR \(the origin remote runs CI/);
    await w.orchid("stream", "pr", "parser");
    r = await w.orchid("stream", "update", "parser", "--status", "merged", "--force");
    expect(r.code).toBe(1);
    expect(r.err).toContain("parser is not on main (PR #100 is not merged)");
    expect(w.ledger().getStream("parser")!.status).toBe("open");

    // The owner merged it on the forge: recording it is fine.
    await w.pulls.merge(100, w.head());
    const head = w.head();
    r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r).toMatchObject({ code: 0, out: `parser: merged\nCleaned up: deleted local branch orchid/parser (was at ${head.slice(0, 7)}); deleted origin/orchid/parser (was at ${head.slice(0, 7)}). Undo with orchid branch restore orchid/parser.` });
    expect((await w.orchid("branch", "restore", "orchid/parser")).out).toBe(`Restored orchid/parser at ${head.slice(0, 7)}, here and on origin.`);
    expect(w.head()).toBe(head);
  });

  it("AC3: a merged PR does not count once the branch has commits it lacks", async () => {
    const w = await world();
    await w.orchid("stream", "pr", "parser");
    await w.pulls.merge(100, w.head());
    w.commitOnBranch("feat: after the merge");
    let r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/PR #100 merged \w{7}, but orchid\/parser is at \w{7}, which is not on origin\/main/);
    finish(w);
    r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Open a new PR for it with orchid stream pr parser.");
    // stream pr opens a new PR for the later commits instead of saying "record it".
    r = await w.orchid("stream", "pr", "parser");
    expect(r).toMatchObject({ code: 0, out: "Opened PR #101 for parser: https://forge.test/pr/101" });
    expect(w.ledger().getStream("parser")!.status).toBe("open");
  });

  it("AC3: an old merged PR from a reused branch name does not count", async () => {
    const w = await world();
    // Long ago a PR from orchid/parser merged an older commit; the branch was then reused.
    const old = git(w.repo, "rev-parse", "main");
    w.pulls.prs.push({ number: 7, url: "u7", title: "old", body: "", state: "closed", merged: true, head: "orchid/parser", base: "main", headSha: old });
    git(w.repo, "push", "-q", "origin", "orchid/parser");
    let r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r.code).toBe(1);
    expect(r.err).toContain("PR #7 merged");
    r = await w.orchid("stream", "pr", "parser");
    expect(r.out).toBe("Opened PR #101 for parser: https://forge.test/pr/101");
  });

  it("AC3: a PR into another branch does not count, and is not updated", async () => {
    const w = await world();
    git(w.repo, "push", "-q", "origin", "orchid/parser");
    w.pulls.prs.push({ number: 9, url: "u9", title: "t", body: "", state: "open", merged: false, head: "orchid/parser", base: "develop" });
    let r = await w.orchid("stream", "pr", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("PR #9 for parser goes into develop, not main");
    finish(w);
    w.ci.set(w.head(), "success");
    r = await w.orchid("stream", "merge", "parser");
    expect(r.err).toContain("PR #9 goes into develop, not main");
    expect(w.pulls.calls.some((c) => c.startsWith("merge"))).toBe(false);
    await w.pulls.merge(9, w.head());
    r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r.code).toBe(1);
    expect(r.err).toContain("PR #9 goes into develop, not main");
  });

  it("AC3: is allowed without a PR when merge.requirePr is off, once the branch is on main", async () => {
    const w = await world({ merge: { requirePr: false } });
    const off = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(off).toMatchObject({ code: 1, err: expect.stringContaining("is not on main") });
    git(w.repo, "merge", "-q", "--ff-only", "orchid/parser");
    git(w.repo, "push", "-q", "origin", "main");
    const r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out).toMatch(/^parser: merged/);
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

  it("AC5: strict mode (a high-risk task) blocks like block mode, and --force on a merged PR is logged as forced", async () => {
    const w = await world({ gates: { pr_links: "warn" } });
    w.ledger().updateTask("T1", { risk: "high" });
    await w.orchid("stream", "pr", "parser");
    finish(w);
    w.ci.set(w.head(), "success");
    await w.pulls.update(100, { body: "Closes #45" });
    let r = await w.orchid("stream", "merge", "parser");
    expect(r.code).toBe(1);
    expect(r.err).toContain("PR #100 for parser lacks: Plan: .orchid/plans/T1.md; Decision: #46; Decision: #52.");

    await w.pulls.merge(100, w.head());
    r = await w.orchid("stream", "update", "parser", "--status", "merged");
    expect(r.code).toBe(1);
    r = await w.orchid("stream", "update", "parser", "--status", "merged", "--force");
    expect(r.code).toBe(0);
    const forced = w.ledger().listEvents({ kind: "gate.forced" }).filter((e) => e.payload.gate === "pr_links");
    expect(forced).toHaveLength(1);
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

describe("checking that a merged PR holds the branch", () => {
  it("AC3: says so when the fetch it needs fails, rather than calling the branch unmerged", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", path.join(tempDir(), "gone.git"));
    git(repo, "branch", "orchid/x");
    const pr = { number: 7, url: "", title: "", body: "", state: "closed" as const, merged: true, head: "orchid/x", base: "main", headSha: "0".repeat(40) };
    expect(landedProblem(repo, {}, "orchid/x", pr)).toContain("fetching origin/main to check whether it is on main failed");
  });
});

describe("one default branch", () => {
  it("the release CI gate reads the same base branch landing uses (merge.base first)", async () => {
    const { releaseGates } = await import("../../src/streams/merge.js");
    const pulls = new FakePullRequests();
    pulls.protection.set("trunk", ["ci"]);
    const ci: CiSource = { checkRuns: async () => [{ name: "ci", status: "completed", conclusion: "success" }] };
    const config = { merge: { requirePr: true, base: "trunk" }, release: { branch: "main" }, enforcement: "warn", gates: {} } as never;
    const gates = releaseGates(tempDir(), config, () => ({ pulls, ci }));
    expect(await gates.ci!("abc")).toBeUndefined();
  });
});

describe("Orchid lands its own work", () => {
  const landEnv = (w: World) => {
    const project = testProject(w.repo);
    return { ledger: project.ledger, root: w.repo, orchidDir: project.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: w.ci };
  };

  it("opens the PR of a finished stream, then merges it once checks are green, asking nobody", async () => {
    const w = await world();
    const env = landEnv(w);
    // Not finished: nothing happens.
    expect(await landReady(env)).toEqual([]);
    finish(w);
    const opened = await landReady(env);
    expect(opened).toMatchObject([{ stream: "parser", action: "opened", pr: 100 }]);
    expect(w.pulls.prs[0]!.body).toContain("Closes #45");
    const waiting = await landReady(env);
    expect(waiting).toMatchObject([{ stream: "parser", action: "waiting" }]);
    expect(waiting[0]!.lines.join(" ")).toContain("is not green");
    // The same reasons are not reported again on the next pass.
    expect(await landReady(env)).toEqual([]);
    w.ci.set(w.head(), "success");
    const merged = await landReady(env);
    expect(merged).toMatchObject([{ stream: "parser", action: "merged", pr: 100 }]);
    expect(merged[0]!.lines.join(" ")).toContain("deleted origin/orchid/parser");
    expect(env.ledger.getStream("parser")!.status).toBe("merged");
    expect(env.ledger.listQuestions()).toEqual([]);
  });

  it("merges nothing on its own while agents run unsandboxed (restricted mode)", async () => {
    const w = await world();
    const env = landEnv(w);
    env.ledger.setSetting("sandbox.mode", "restricted");
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain("Unsandboxed: restricted: PR #100 merges only when you say so");
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("holds a PR someone asked changes on", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    w.pulls.reviews.set(100, ["marc"]);
    const r = await landReady(env);
    expect(r[0]!.lines).toContain("Changes requested on PR #100 by marc.");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    w.pulls.reviews.set(100, []);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("holds a PR with open review threads the project requires resolved", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    w.pulls.reviews.set(100, ["marc", OPEN_THREADS]);
    const lines = (await landReady(env))[0]!.lines;
    expect(lines).toContain("Changes requested on PR #100 by marc.");
    expect(lines).toContain("PR #100 has open review threads the project requires resolved.");
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("asks the owner once before landing high-risk work, and merges on their yes", async () => {
    const w = await world();
    const env = landEnv(w);
    env.ledger.updateTask("T1", { risk: "high" });
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const first = await landReady(env);
    expect(first[0]!.action).toBe("waiting");
    const [q] = env.ledger.listQuestions("open");
    expect(q!.text).toContain("PR #100 for stream parser is ready to merge into main");
    expect(q!.kind).toBe("confirm");
    await landReady(env);
    expect(env.ledger.listQuestions()).toHaveLength(1);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    env.ledger.answerQuestion(q!.id, "Approved", OWNER);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("lets the orchestrator merge high-risk work only with the owner's yes, and the owner merge it directly", async () => {
    const w = await world();
    w.ledger().updateTask("T1", { risk: "high" });
    finish(w);
    await w.orchid("stream", "pr", "parser");
    w.ci.set(w.head(), "success");
    const asOrchestrator = async () => {
      const err: string[] = [];
      const code = await runCli(["stream", "merge", "parser"], { cwd: w.repo, env: { ORCHID_ROLE: "orchestrator" }, out: () => undefined, err: (t) => err.push(t), pulls: w.pulls, ci: w.ci });
      return { code, err: err.join("\n") };
    };
    expect(await asOrchestrator()).toMatchObject({ code: 1, err: expect.stringContaining("waits for the owner's yes (question #1)") });
    expect(await w.orchid("stream", "merge", "parser")).toMatchObject({ code: 0 });
  });
});

describe("protected files on a branch", () => {
  const landEnv = (w: World) => {
    const project = testProject(w.repo);
    return { ledger: project.ledger, root: w.repo, orchidDir: project.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: w.ci };
  };
  const onBranch = (w: World, file: string, text: string) => {
    git(w.repo, "checkout", "-q", "orchid/parser");
    mkdirSync(path.dirname(path.join(w.repo, file)), { recursive: true });
    writeFileSync(path.join(w.repo, file), text);
    git(w.repo, "add", "-f", file);
    git(w.repo, "commit", "-q", "-m", `chore: ${file}`);
    git(w.repo, "checkout", "-q", "main");
  };

  it("holds a PR that changes .claude/settings.json or the config's gates: one question, Decline recommended, lands on the owner's yes", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    const opened = await w.orchid("stream", "pr", "parser");
    expect(opened.err).toMatch(/changes protected files.*\.claude\/settings\.json/);
    w.ci.set(w.head(), "success");
    const held = await landReady(env);
    expect(held[0]!.action).toBe("waiting");
    expect(held[0]!.lines.join(" ")).toMatch(/protected files/);
    await landReady(env);
    const qs = env.ledger.listQuestions("open");
    expect(qs).toHaveLength(1);
    expect(qs[0]!.text).toMatch(/\.claude\/settings\.json/);
    expect(qs[0]!.recommended).toBe("Rejected");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    // The orchestrator's `orchid stream merge` waits too.
    const err: string[] = [];
    expect(await runCli(["stream", "merge", "parser"], { cwd: w.repo, env: { ORCHID_ROLE: "orchestrator" }, out: () => undefined, err: (t) => err.push(t), pulls: w.pulls, ci: w.ci })).toBe(1);
    expect(err.join("\n")).toMatch(/protected files/);
    env.ledger.answerQuestion(qs[0]!.id, "Approved", OWNER);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("holds the PR, with no question, when git can't list what the branch changes (#293)", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    dropObject(w.repo, `${w.head()}^{tree}`);
    const base = git(w.repo, "rev-parse", "main");
    const held = protectedHold(env.ledger, w.repo, env.config, "parser", { number: 100, headSha: w.head(), baseSha: base });
    expect(held.hold).toBe(`Orchid can't tell whether it changes protected files, because git could not list the files ${w.head().slice(0, 7)} changes since ${base.slice(0, 7)}, so it waits. ${REFETCH}`);
    expect(held.question).toBeUndefined();
    expect(env.ledger.listQuestions("open")).toEqual([]);
  });

  it("waits, with no digest, when git can't show a protected file's change, so one yes never covers another change (#308)", () => {
    const repo = tempRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const empty = createHash("sha256").update("").digest("hex").slice(0, 16);
    const digests: string[] = [];
    for (const body of ['{"permissions":{"allow":["Bash(ls)"]}}', '{"permissions":{"allow":["Bash(*)"]}}']) {
      git(repo, "checkout", "-q", "-B", "b", base);
      mkdirSync(path.join(repo, ".claude"), { recursive: true });
      writeFileSync(path.join(repo, ".claude", "settings.json"), body);
      git(repo, "add", "-f", ".claude/settings.json");
      git(repo, "commit", "-q", "-m", "chore: settings");
      const head = git(repo, "rev-parse", "HEAD");
      const read = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(read.problem).toBeUndefined();
      expect(read.files.map((f) => f.path)).toEqual([".claude/settings.json"]);
      expect(read.digest).not.toBe(empty);
      digests.push(read.digest);
      // The blob is gone (or too big to read): the change can't be shown, so there is nothing to digest.
      dropObject(repo, `${head}:.claude/settings.json`);
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "", problem: `git could not show .claude/settings.json at ${head.slice(0, 7)}`, fix: REFETCH });
    }
    expect(digests[0]).not.toBe(digests[1]);
  });

  it("waits when git can't read a partly protected file, rather than reading it as empty (#308)", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n<!-- orchid:purpose -->\nThe owner's purpose.\n<!-- /orchid:purpose -->\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "docs: roadmap");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "b");
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n<!-- orchid:purpose -->\nThe owner's purpose.\n<!-- /orchid:purpose -->\n\n## Phase 1\n");
    git(repo, "commit", "-q", "-am", "docs: phase 1");
    const head = git(repo, "rev-parse", "HEAD");
    expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    dropObject(repo, `${base}:ROADMAP.md`);
    dropObject(repo, `${head}:ROADMAP.md`);
    expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).problem).toBe(`git could not show ROADMAP.md at ${base.slice(0, 7)}`);
  });

  describe("reads only the protected paths a branch changes, and reads their names as git writes them (#308)", () => {
    // Branches are built with plumbing, so every name lands exactly as written on every host (#317).
    const branchFrom = (files: (base: string) => Record<string, TreeEntry>) => {
      const repo = tempRepo();
      const base = commitTree(repo, { "ROADMAP.md": "# Roadmap\n\n<!-- orchid:purpose -->\nThe owner's purpose.\n<!-- /orchid:purpose -->\n" }, { message: "docs: roadmap" });
      return { repo, base, head: commitTree(repo, files(base), { parent: base, ref: "refs/heads/b", message: "change" }) };
    };

    it("lets an unprotected submodule bump through", () => {
      const { repo, base, head } = branchFrom((b) => ({ "vendor/lib": { gitlink: b } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    });

    it("lets an unprotected file over 64 MB through", () => {
      const { repo, base, head } = branchFrom(() => ({ "assets.bin": Buffer.alloc(65 * 1024 * 1024, 1) }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    });

    it("holds a submodule link put at ROADMAP.md, saying it is no longer a regular file", () => {
      const { repo, base, head } = branchFrom((b) => ({ "ROADMAP.md": { gitlink: b } }));
      const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(found.problem).toBeUndefined();
      expect(found.files).toEqual([{ path: "ROADMAP.md", why: "ROADMAP.md is no longer a regular file: on the branch it is a submodule link." }]);
      expect(found.digest).not.toBe("");
    });

    it("holds a symlink put at a protected file the base doesn't have", () => {
      const { repo, base, head } = branchFrom(() => ({ ".claude/settings.json": { symlink: "" } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).files).toEqual([{ path: ".claude/settings.json", why: ".claude/settings.json is not a regular file: on the branch it is a symlink." }]);
    });

    it("says a protected file over 64 MB is too big to read, with advice that is not a fetch", () => {
      const { repo, base, head } = branchFrom(() => ({ "ROADMAP.md": Buffer.alloc(65 * 1024 * 1024, 0x61) }));
      const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(found.problem).toBe(`ROADMAP.md at ${head.slice(0, 7)} is larger than Orchid reads (64 MB)`);
      expect(found.fix).not.toBe(REFETCH);
    });

    it("says the base's copy of a protected file over 64 MB is the base's to shrink, not the branch's", () => {
      const repo = tempRepo();
      const base = commitTree(repo, { "ROADMAP.md": Buffer.alloc(65 * 1024 * 1024, 0x61) }, { message: "docs: big roadmap" });
      const head = commitTree(repo, { "ROADMAP.md": "small\n" }, { ref: "refs/heads/b", message: "docs: small roadmap" });
      const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(found.problem).toBe(`ROADMAP.md at ${base.slice(0, 7)} is larger than Orchid reads (64 MB)`);
      expect(found.fix).toMatch(/on the base/);
      expect(found.fix).toMatch(/orchid stream merge/);
      expect(found.fix).not.toMatch(/out of the branch/);
    });

    for (const file of ["é/.claude/settings.json", 'a"b/.claude/settings.json', ".orchid/supervisoré/x.json"]) {
      it(`holds ${file}, whose name git would quote`, () => {
        const { repo, base, head } = branchFrom(() => ({ [file]: "{}" }));
        expect(treeNames(repo, head)).toContain(file);
        expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).files.map((f) => f.path)).toEqual([file]);
      });
    }

    it("digests every protected file it names, so a file named like a pathspec can't drop out of the digest", () => {
      const a = branchFrom(() => ({ ".claude/settings.json": '{"a":1}' }));
      const b = branchFrom(() => ({ ".claude/settings.json": '{"a":1}', ":(exclude)z/.claude/settings.json": '{"evil":1}' }));
      const da = protectedFilesChanged(a.repo, DEFAULT_CONFIG, a.head, a.base);
      const db = protectedFilesChanged(b.repo, DEFAULT_CONFIG, b.head, b.base);
      expect(db.files.map((f) => f.path).sort()).toEqual([".claude/settings.json", ":(exclude)z/.claude/settings.json"]);
      expect(db.digest).not.toBe(da.digest);
    });
  });

  describe("judges a branch's names as every OS a checkout may land on reads them (#308 round 3)", () => {
    const ROAD = (p: string) => `# Roadmap\n\n<!-- orchid:purpose -->\n${p}\n<!-- /orchid:purpose -->\n`;
    // Built with plumbing: on macOS and Windows a checkout folds roadmap.md into ROADMAP.md and
    // Windows can't create a trailing dot or space, so a work tree can't hold these names (#317).
    const branch = (files: (base: string) => Record<string, TreeEntry>) => {
      const repo = tempRepo();
      const base = commitTree(repo, { "ROADMAP.md": ROAD("Owner purpose."), "orchid.config.json": JSON.stringify({ gates: { a: 1 } }) }, { message: "init" });
      return { repo, base, head: commitTree(repo, files(base), { parent: base, ref: "refs/heads/b", message: "change" }) };
    };
    const onPlatform = <T,>(os: NodeJS.Platform, run: () => T): T => {
      const was = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...was, value: os });
      try {
        return run();
      } finally {
        Object.defineProperty(process, "platform", was);
      }
    };
    const names: [string, string][] = [
      ["roadmap.md", ROAD("Agent.")],
      [".Claude/Settings.json", "{}"],
      [".claude/settings.json.", "{}"],
      [".claude/settings.json ", "{}"],
      ["ROADMAP.md.", ROAD("Agent.")],
      [".claude./settings.json", "{}"],
      [".claude/settings.json:x", "{}"],
      ["ORCHID.CONFIG.JSON", "{}"],
      ["Roadmap.md", ROAD("Owner purpose.")],
    ];
    for (const os of ["linux", "darwin", "win32"] as const) {
      for (const [name, text] of names) {
        it(`holds ${JSON.stringify(name)} on ${os}`, () => {
          const { repo, base, head } = branch(() => ({ [name]: text }));
          expect(treeNames(repo, head)).toContain(name);
          expect(onPlatform(os, () => protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).files.map((f) => f.path)).toEqual([name]);
        });
      }
    }

    it("keeps the edit rule host-based: on Linux an agent may write roadmap.md and a name ending in a dot", () => {
      const scope = { kind: "orchestrator" as const, root: "/p" };
      expect(onPlatform("linux", () => shellWriteProblem("roadmap.md", scope))).toBeUndefined();
      expect(onPlatform("linux", () => shellWriteProblem(".claude/settings.json.", scope))).toBeUndefined();
      expect(onPlatform("linux", () => shellWriteProblem(".claude/settings.json", scope))).toBeDefined();
    });

    for (const [at, to, why] of [
      [".claude", "x", ".claude is a symlink on the branch, so .claude/settings.json could be anything."],
      [".orchid", "x", ".orchid is a symlink on the branch, so .orchid/orchid.db could be anything."],
      [".Claude", "x", ".Claude is a symlink on the branch, so .Claude/settings.json could be anything."],
      [".config/git", "../cfg", ".config/git is a symlink on the branch, so .config/git/config could be anything."],
    ] as const) {
      it(`holds a symlink at ${at}, an ancestor of a protected path`, () => {
        const { repo, base, head } = branch(() => ({ "x/settings.json": '{"permissions":{"allow":["Bash(*)"]}}', [at]: { symlink: to } }));
        const found = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
        expect(found.problem).toBeUndefined();
        expect(found.files).toEqual([{ path: at, why }]);
        expect(found.digest).not.toBe("");
      });
    }

    it("holds a gitlink at .claude", () => {
      const { repo, base, head } = branch((b) => ({ ".claude": { gitlink: b } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).files).toEqual([{ path: ".claude", why: ".claude is a submodule link on the branch, so .claude/settings.json could be anything." }]);
    });

    // After #283's `--ignore-submodules=all` on Orchid's `git diff`: the hold still sees the link, and
    // its digest names the commit linked, so a yes to one target never covers another.
    it("digests which commit a gitlink at .claude names", () => {
      const { repo, base, head } = branch((b) => ({ ".claude": { gitlink: b } }));
      const other = commitTree(repo, { ".claude": { gitlink: head } }, { parent: base, ref: "refs/heads/c", message: "other" });
      const one = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      const two = protectedFilesChanged(repo, DEFAULT_CONFIG, other, base);
      expect([one.files.length, two.files.length]).toEqual([1, 1]);
      expect(one.stat).toContain(".claude");
      expect(one.digest).not.toBe(two.digest);
    });

    it("lets a symlink elsewhere through", () => {
      const { repo, base, head } = branch(() => ({ "docs/x": { symlink: "y" } }));
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    });

    it("names which protected paths could lie under a path, in the widest fold", () => {
      expect(protectedUnder(".claude")).toBe(".claude/settings.json");
      expect(protectedUnder(".CLAUDE.")).toBe(".CLAUDE./settings.json");
      expect(protectedUnder(".config")).toBe(".config/git/config");
      expect(protectedUnder("a/.git")).toBeDefined();
      expect(protectedUnder("docs/x")).toBeUndefined();
      expect(protectedUnder(".orchid/plans")).toBeUndefined();
    });
  });

  it("says what to do, and names no critical area, when git can't list the branch in a project with no doc map (#308)", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    dropObject(w.repo, `${w.head()}^{tree}`);
    const lines = (await landReady(env))[0]!.lines.join(" ");
    expect(lines).toContain(`PR #100 waits: Orchid can't tell what it changes, because git could not list the files ${w.head().slice(0, 7)} changes`);
    expect(lines).toContain(REFETCH);
    expect(REFETCH).toBe("Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.");
    expect(lines).not.toMatch(/critical area/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("reads the base from the forge: moving the local base refs onto the branch doesn't hide its protected files", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    // While the checks are read, an agent points both base refs at the branch's head: an empty diff.
    w.ci.onCheck = () => {
      git(w.repo, "update-ref", "refs/remotes/origin/main", w.head());
      git(w.repo, "update-ref", "refs/heads/main", w.head());
    };
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toMatch(/protected files \(\.claude\/settings\.json\)/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("asks about protected files at stream pr against the forge's base, not the local refs (#308)", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    finish(w);
    // While the PR opens, an agent points both local base refs at the branch's head: against them the diff is empty.
    const create = w.pulls.create.bind(w.pulls);
    w.pulls.create = async (pr) => {
      git(w.repo, "update-ref", "refs/remotes/origin/main", w.head());
      git(w.repo, "update-ref", "refs/heads/main", w.head());
      return create(pr);
    };
    const opened = await w.orchid("stream", "pr", "parser");
    expect(opened.err).toMatch(/changes protected files \(\.claude\/settings\.json\)/);
  });

  for (const forge of ["unreadable", "absent"] as const) {
    it(`asks nothing at stream pr when the forge's base is ${forge}, and says the merge checks protected files (#308)`, async () => {
      const w = await world();
      onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
      finish(w);
      w.pulls.branchHead = async () => {
        if (forge === "unreadable") throw new Error("HTTP 502");
        return undefined;
      };
      const opened = await w.orchid("stream", "pr", "parser");
      expect(opened.err).toContain("PR #100: protected files are checked when it merges.");
      expect(opened.err).not.toMatch(/changes protected files/);
      expect(testProject(w.repo).ledger.listQuestions("open")).toEqual([]);
    });
  }

  it("says nothing about protected files at stream pr, with no forge base, when the branch changes none (#308)", async () => {
    const w = await world();
    finish(w);
    w.pulls.branchHead = async () => undefined;
    const opened = await w.orchid("stream", "pr", "parser");
    expect(opened.err).not.toMatch(/protected files/);
  });

  it("lets other keys of the config and the rest of ROADMAP.md through", async () => {
    const w = await world();
    const cfg = JSON.parse(execFileSync("git", ["-C", w.repo, "show", "main:orchid.config.json"], { encoding: "utf8" }));
    onBranch(w, "orchid.config.json", JSON.stringify({ ...cfg, stallMinutes: 30 }));
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.action).toBe("merged");
    expect(env.ledger.listQuestions()).toEqual([]);
  });
});

describe("review before merge for critical areas (#110)", () => {
  const landEnv = (w: World) => {
    const project = testProject(w.repo);
    return { ledger: project.ledger, root: w.repo, orchidDir: project.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: w.ci };
  };
  /** main's doc map marks src/authority as before-merge; the branch then changes `file`. */
  const critical = async (file: string) => {
    const w = await world();
    mkdirSync(path.join(w.repo, "docs"), { recursive: true });
    const map = { areas: [{ name: "authority", code: ["src/authority/**"], docs: ["docs/authority.md"], review: "before-merge" }, { name: "parser", code: ["lexer.ts"], docs: ["README.md"] }] };
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), JSON.stringify(map));
    git(w.repo, "add", "docs/doc-map.json");
    git(w.repo, "commit", "-q", "-m", "docs: doc map");
    git(w.repo, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    git(w.repo, "checkout", "-q", "orchid/parser");
    git(w.repo, "merge", "-q", "--no-edit", "main");
    mkdirSync(path.dirname(path.join(w.repo, file)), { recursive: true });
    writeFileSync(path.join(w.repo, file), "export const x = 1;\n");
    git(w.repo, "add", file);
    git(w.repo, "commit", "-q", "-m", `feat: ${file}`);
    git(w.repo, "checkout", "-q", "main");
    finish(w);
    return w;
  };

  it("holds a PR touching a before-merge area until a fresh blind review passes its head; findings go back to the stream", async () => {
    const w = await critical("src/authority/grant.ts");
    const env = landEnv(w);
    expect((await landReady(env))[0]!.action).toBe("opened");
    w.ci.set(w.head(), "success");
    const held = await landReady(env);
    expect(held[0]!.action).toBe("waiting");
    expect(held[0]!.lines.join(" ")).toContain(`changes critical areas (authority), so PR #100 waits for a blind review of ${w.head().slice(0, 7)}`);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ when: "before-merge", status: "pending", head: w.head() });
    expect(pendingBlindReviews(env.ledger).map((r) => [r.stream, r.when])).toEqual([["parser", "before-merge"]]);
    expect(blindBrief(env.ledger, "parser")).toContain("before it merges");
    // The owner's own merge waits too, and no review is asked twice for one head.
    expect(await w.orchid("stream", "merge", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("waits for a blind review") });
    expect(env.ledger.listEvents({ kind: "stream.blind_review_requested" })).toHaveLength(1);
    expect(w.pulls.prs[0]!.merged).toBe(false);

    // A fake reviewer (no real agent) reproduces a problem: a fix task in the stream, not an issue.
    const fix = recordFinding(env.ledger, "parser", { title: "Grant skips the owner check", scenario: "A worker grants itself merge.", evidence: "$ orchid grant w1 merge\ngranted" }, "rev-1");
    expect(fix).toMatchObject({ id: "PRE-parser-1", status: "ready", lane: "fix", stream_id: "parser" });
    expect(finishBlindReview(env.ledger, "parser", "rev-1")).toMatchObject({ when: "before-merge", verdict: "issues", flaggedApproved: false });
    expect(await landReady(env)).toEqual([]);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    const gh = new FakeIssueSource();
    await syncGitHub(env.ledger, { ...env.config, github: { repo: "me/app", label: "orchid", roadmap: false } }, gh);
    expect([...gh.issues.values()].map((i) => i.title)).not.toContain("Grant skips the owner check");

    // The stream fixes it and pushes; the new head gets a fresh review, which passes with a note.
    w.commitOnBranch("fix: owner check in grant");
    env.ledger.updateTask("PRE-parser-1", { status: "done" });
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain(`waits for a blind review of ${w.head().slice(0, 7)}`);
    const passed = finishBlindReview(env.ledger, "parser", "rev-2", ["the grant message is vague"]);
    expect(passed).toMatchObject({ verdict: "clean", flagged: ["the grant message is vague"], flaggedApproved: true });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ before_merge: true, flagged_approved: true });
    expect((await landReady(env))[0]!.action).toBe("merged");
    // The post-merge blind review still runs.
    expect(blindReview(env.ledger, "parser")).toMatchObject({ status: "pending" });
    expect(blindReview(env.ledger, "parser")!.when).toBeUndefined();
    expect(pendingBlindReviews(env.ledger).map((r) => [r.stream, r.when])).toEqual([["parser", undefined]]);
  });

  it("lets an ordinary PR through with no review before merge, and still reviews it after", async () => {
    const w = await critical("lexer.ts");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.action).toBe("merged");
    expect(preMergeReview(env.ledger, "parser")).toBeUndefined();
    expect(blindReview(env.ledger, "parser")).toMatchObject({ status: "pending" });
    // A post-merge review records flagged-and-approved too.
    expect(finishBlindReview(env.ledger, "parser", "rev-1", ["edge case looked odd"])).toMatchObject({ verdict: "clean", flaggedApproved: true });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ before_merge: false, flagged_approved: true });
  });

  const runIn = async (w: World, cwd: string, env: Record<string, string>, ...argv: string[]) => {
    const err: string[] = [];
    const out: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t), pulls: w.pulls, ci: w.ci, supervision: () => ({ running: false }) });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const runAs = (w: World, env: Record<string, string>, ...argv: string[]) => runIn(w, w.repo, env, ...argv);
  /** The owner registers a reviewer of `stream` with `session`; its worktree, where it runs. */
  const reviewer = async (w: World, stream: string, session: string) => {
    const r = await w.orchid("agent", "register", "--role", "worker", "--kind", "reviewer", "--review", stream, "--session", session, "--json");
    expect(r.code, r.err).toBe(0);
    const a = JSON.parse(r.out) as { id: string; worktree_path: string };
    return { id: a.id, place: a.worktree_path, as: (...argv: string[]) => runIn(w, a.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session }, ...argv) };
  };
  /** A critical PR held for its pre-merge review of the current head. */
  const heldForReview = async () => {
    const w = await critical("src/authority/grant.ts");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain("waits for a blind review");
    return { w, env };
  };

  it("lets only a registered reviewer or the owner record the review; the stream's worker and the orchestrator are refused", async () => {
    const { w, env } = await heldForReview();
    expect((await w.orchid("agent", "register", "--role", "worker", "--kind", "implementer", "--stream", "parser", "--session", "wk-1")).code).toBe(0);
    const worker = await runAs(w, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "review", "done", "parser");
    expect(worker).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    const orch = await runAs(w, { ORCHID_ROLE: "orchestrator" }, "review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e");
    expect(orch).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    // A worker can't register a reviewer for itself either.
    expect(await runAs(w, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "agent", "register", "--role", "worker", "--review", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only the owner or the orchestrator registers a blind reviewer") });
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
    // A reviewer registered for this head may, from its own worktree.
    const rev = await (await reviewer(w, "parser", "rev-1")).as("review", "done", "parser", "--flagged", "naming");
    expect(rev).toMatchObject({ code: 0, out: expect.stringContaining("its PR may merge") });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ by_owner: false, flagged_approved: true });
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("records the owner's own review as theirs", async () => {
    const { w, env } = await heldForReview();
    expect(await w.orchid("review", "done", "parser")).toMatchObject({ code: 0 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "done", verdict: "clean", byOwner: true });
    expect(env.ledger.listEvents({ kind: "stream.reviewed" }).at(-1)!.payload).toMatchObject({ by_owner: true, before_merge: true });
  });

  it("a reviewer of one head can't pass the next: a push while its review is pending needs a fresh reviewer", async () => {
    const { w, env } = await heldForReview();
    const first = w.head();
    const rev1 = await reviewer(w, "parser", "rev-1");
    w.commitOnBranch("feat: more grants");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    await landReady(env);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", head: w.head(), round: 2 });
    const stale = await rev1.as("review", "done", "parser");
    expect(stale).toMatchObject({ code: 1, err: expect.stringContaining(`registered for ${first.slice(0, 10)}`) });
    const finding = await rev1.as("review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e");
    expect(finding.code).toBe(1);
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    expect((await (await reviewer(w, "parser", "rev-2")).as("review", "done", "parser")).code).toBe(0);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("a shell with no agent's variables can't register a reviewer while Orchid runs agents: it asks the owner in Discord", async () => {
    const { w, env } = await heldForReview();
    const out: string[] = [];
    const running = { running: true, pid: 1, token: null, discord: true, at: "" };
    const code = await runCli(["agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", "--session", "X"], { cwd: w.repo, env: {}, out: (t) => out.push(t), err: (t) => out.push(t), pulls: w.pulls, ci: w.ci, supervision: () => running });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/^Confirm in Discord: question #\d+/);
    expect(env.ledger.listAgents().filter((a) => a.kind === "reviewer")).toEqual([]);
    // The stripped shell can't record the review either: it is not the owner, and not a reviewer.
    const done: string[] = [];
    await runCli(["review", "done", "parser"], { cwd: w.repo, env: { ORCHID_SESSION_ID: "X" }, out: (t) => done.push(t), err: (t) => done.push(t), pulls: w.pulls, ci: w.ci, supervision: () => running });
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
  });

  it("knowing a reviewer's session or id is not enough: the review is recorded only from the reviewer's own worktree and session", async () => {
    const { w, env } = await heldForReview();
    const rev = await reviewer(w, "parser", "rev-1");
    // Its session, from somewhere else (the main checkout).
    expect(await runAs(w, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "rev-1" }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    // Its id as the session, even in its worktree.
    expect(await runIn(w, rev.place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: rev.id }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(await runIn(w, rev.place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: rev.id }, "review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e")).toMatchObject({ code: 1 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", findings: [] });
    expect((await rev.as("review", "done", "parser")).code).toBe(0);
  });

  it("the orchestrator can't register a reviewer under its own session or another agent's, and a worker with the orchestrator's role is a worker", async () => {
    const { w, env } = await heldForReview();
    expect((await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--session", "wk-1")).code).toBe(0);
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
    const reg = (...extra: string[]) => runAs(w, orch, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", ...extra);
    // The orchestrator never picks a reviewer's session: it comes from the reviewer's first command.
    expect(await reg("--session", "orch-s")).toMatchObject({ code: 1, err: expect.stringContaining("--session is for the owner") });
    expect(await reg("--session", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining("--session is for the owner") });
    expect(await reg("--id", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining("already belongs to") });
    expect(await reg("--id", "orch-s")).toMatchObject({ code: 1, err: expect.stringContaining("your own session") });
    expect(env.ledger.listAgents().filter((a) => a.kind === "reviewer")).toEqual([]);
    // A worker that inherited the orchestrator's role, running in its own worktree, is refused.
    const place = path.join(tempDir(), "wt");
    git(w.repo, "worktree", "add", "-q", "--detach", place, "orchid/parser");
    expect((await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--worktree", place)).code).toBe(0);
    expect(await runIn(w, place, { ORCHID_ROLE: "orchestrator" }, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only the owner or the orchestrator registers a blind reviewer") });
    // A fresh reviewer with no session is fine.
    expect((await reg()).code).toBe(0);
  });

  /** A worker of the stream under review, in a worktree of its own, with session `session`. */
  const streamWorker = async (w: World, session: string) => {
    const place = path.join(tempDir(), "wt");
    git(w.repo, "worktree", "add", "-q", "--detach", place, "orchid/parser");
    const r = await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--worktree", place, "--session", session, "--json");
    expect(r.code, r.err).toBe(0);
    const id = (JSON.parse(r.out) as { id: string }).id;
    return { id, place, as: (...argv: string[]) => runIn(w, place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session }, ...argv) };
  };

  it("a worker can't hand its session to the reviewer with agent update and pass its own review", async () => {
    const { w, env } = await heldForReview();
    const wk = await streamWorker(w, "wk-1");
    const rev = await reviewer(w, "parser", "rev-1");
    // 1. free its own session; 2. give it to the reviewer: both refused for a worker.
    expect(await wk.as("agent", "update", wk.id, "--session", "junk")).toMatchObject({ code: 1, err: expect.stringContaining("Only the owner or the orchestrator changes an agent's session or worktree") });
    expect(await wk.as("agent", "update", rev.id, "--session", "wk-1")).toMatchObject({ code: 1 });
    expect(await wk.as("agent", "update", rev.id, "--worktree", wk.place)).toMatchObject({ code: 1 });
    expect(env.ledger.getAgent(rev.id)).toMatchObject({ session_id: "rev-1", worktree_path: rev.place });
    // A worker still reports on itself.
    expect((await wk.as("agent", "update", wk.id, "--status", "running", "--summary", "fixing")).code).toBe(0);
    // 3. Even with both rows edited (by the owner, say), the review stays with the reviewer as it was bound.
    env.ledger.updateAgent(wk.id, { session_id: "junk" });
    env.ledger.updateAgent(rev.id, { session_id: "wk-1" });
    expect(await runIn(w, rev.place, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(preMergeReview(env.ledger, "parser")!.status).toBe("pending");
    expect((await rev.as("review", "done", "parser")).code).toBe(0);
  });

  it("a reviewer row edited after binding doesn't move the review to another place or session", async () => {
    const { w, env } = await heldForReview();
    const wk = await streamWorker(w, "wk-1");
    const rev = await reviewer(w, "parser", "rev-1");
    // The orchestrator may edit the row, but the binding keeps the reviewer it was made for.
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
    expect((await runAs(w, orch, "agent", "update", rev.id, "--worktree", wk.place)).code).toBe(0);
    env.ledger.updateAgent(wk.id, { session_id: "junk" });
    expect((await runAs(w, orch, "agent", "update", rev.id, "--session", "wk-1")).code).toBe(0);
    expect(await wk.as("review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(await wk.as("review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e")).toMatchObject({ code: 1 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", findings: [] });
    expect((await rev.as("review", "done", "parser")).code).toBe(0);
  });

  it("refuses a --session another agent already holds, in agent update and agent register", async () => {
    const { w, env } = await heldForReview();
    const wk = await streamWorker(w, "wk-1");
    expect((await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--id", "w2", "--session", "wk-2")).code).toBe(0);
    expect(await w.orchid("agent", "update", "w2", "--session", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining(`already belongs to ${wk.id}`) });
    expect(await w.orchid("agent", "update", "w2", "--session", wk.id)).toMatchObject({ code: 1, err: expect.stringContaining(`already belongs to ${wk.id}`) });
    expect(await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--session", "wk-1")).toMatchObject({ code: 1, err: expect.stringContaining(`already belongs to ${wk.id}`) });
    expect(env.ledger.getAgent("w2")!.session_id).toBe("wk-2");
    // Its own session again is no change.
    expect((await w.orchid("agent", "update", "w2", "--session", "wk-2")).code).toBe(0);
  });

  const BLIND = "orchid:blind-reviewer";
  const ORCH = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
  /** Claude Code's SubagentStart hook (or something posing as it) with `env`, while `sup` says whether a supervisor runs. */
  const subagentStart = (w: World, env: Record<string, string>, payload: Record<string, unknown>, more: Partial<Parameters<typeof runCli>[1]> = {}) =>
    runCli(["hook", "subagent-start"], { cwd: w.repo, env, out: () => {}, err: () => {}, stdin: async () => JSON.stringify(payload), pulls: w.pulls, ci: w.ci, supervision: () => ({ running: false }), ...more });
  /** The orchestrator registers a reviewer of parser with no session, and asks to spawn it. */
  const spawnedReviewer = async (w: World, ledger: Project["ledger"]) => {
    const r = await runAs(w, ORCH, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", "--json");
    expect(r.code, r.err).toBe(0);
    const rev = JSON.parse(r.out) as { id: string; worktree_path: string };
    ledger.logEvent("agent.spawn_requested", { id: rev.id }, "hook");
    return { ...rev, done: (session: string) => runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: session }, "review", "done", "parser") };
  };
  const RUNNING = { running: true as const, pid: process.pid, token: null, discord: false, at: new Date().toISOString(), cgroup: null };

  it("takes a reviewer's session from its first command (the SubagentStart hook), and never from a worker's hook run", async () => {
    const { w, env } = await heldForReview();
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "orch-s" };
    const r = await runAs(w, orch, "agent", "register", "--role", "worker", "--kind", "reviewer", "--review", "parser", "--json");
    expect(r.code, r.err).toBe(0);
    const rev = JSON.parse(r.out) as { id: string; worktree_path: string };
    env.ledger.logEvent("agent.spawn_requested", { id: rev.id }, "hook");
    const hook = (env2: Record<string, string>, agentId: string) => subagentStart(w, env2, { agent_id: agentId, agent_type: BLIND });
    // A worker piping a made-up payload into the hook does not pick the reviewer's session.
    await hook({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "wk-1" }, "forged");
    expect(await runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "forged" }, "review", "done", "parser")).toMatchObject({ code: 1 });
    // Claude Code's own SubagentStart names the session; a later row edit doesn't change who it is.
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    await hook(orch, "sub-1");
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-1");
    expect((await runAs(w, orch, "agent", "update", rev.id, "--session", "chosen")).code).toBe(0);
    expect(await runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "chosen" }, "review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect((await runIn(w, rev.worktree_path, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "sub-1" }, "review", "done", "parser")).code).toBe(0);
  });

  it("a reviewer and a worker spawned together each claim their own row", async () => {
    const { w, env } = await heldForReview();
    // The reviewer is asked for first, so its row is the oldest when the worker starts.
    const rev = await spawnedReviewer(w, env.ledger);
    const wk = await runAs(w, ORCH, "agent", "register", "--role", "worker", "--stream", "parser", "--json");
    expect(wk.code, wk.err).toBe(0);
    const wkId = (JSON.parse(wk.out) as { id: string }).id;
    env.ledger.logEvent("agent.spawn_requested", { id: wkId }, "hook");
    await Promise.all([subagentStart(w, ORCH, { agent_id: "sub-w", agent_type: "orchid:implementer" }), subagentStart(w, ORCH, { agent_id: "sub-r", agent_type: BLIND })]);
    expect(env.ledger.getAgent(wkId)!.session_id).toBe("sub-w");
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-r");
    expect(await rev.done("sub-w")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect((await rev.done("sub-r")).code).toBe(0);
  });

  it("only a blind-reviewer start claims a bound reviewer's row, and it claims nothing else", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    // Any other kind of subagent, or one Claude Code didn't name, is not the reviewer.
    for (const [id, type] of [["sub-gp", "general-purpose"], ["sub-impl", "orchid:implementer"], ["sub-rv", "orchid:reviewer"], ["sub-none", undefined]] as const)
      await subagentStart(w, ORCH, { agent_id: id, ...(type ? { agent_type: type } : {}) });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    expect(env.ledger.listEvents({ kind: "subagent.untracked" }).map((e) => e.payload.agent_id)).toEqual(["sub-gp", "sub-impl", "sub-rv", "sub-none"]);
    // A blind-reviewer start with no bound reviewer waiting doesn't take a worker's row.
    const wk = await runAs(w, ORCH, "agent", "register", "--role", "worker", "--stream", "parser", "--json");
    const wkId = (JSON.parse(wk.out) as { id: string }).id;
    env.ledger.logEvent("agent.spawn_requested", { id: wkId }, "hook");
    await subagentStart(w, ORCH, { agent_id: "sub-r", agent_type: BLIND });
    await subagentStart(w, ORCH, { agent_id: "sub-r2", agent_type: BLIND });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-r");
    expect(env.ledger.getAgent(wkId)!.session_id).toBeNull();
    expect((await rev.done("sub-r")).code).toBe(0);
  });

  it("a reviewer's session is claimed once, whichever ledger connection gets there first", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    const other = testProject(w.repo).ledger;
    expect(claimReviewerSession(env.ledger, rev.id, "sub-1")).toBe(true);
    expect(claimReviewerSession(other, rev.id, "sub-2")).toBe(false);
    expect(claimReviewerSession(env.ledger, rev.id, "sub-3")).toBe(false);
    other.close();
    expect((await rev.done("sub-2")).code).toBe(1);
    expect((await rev.done("sub-1")).code).toBe(0);
  });

  it("refuses the hook forged with a stripped env while a supervisor runs, or with any role but the orchestrator's", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    const forged = { agent_id: "forged", agent_type: BLIND };
    // No agent variables at all while the supervisor runs: unconfirmed, not the orchestrator.
    await subagentStart(w, {}, forged, { supervision: () => RUNNING });
    // The OS places it in the daemon's tree: an agent, whatever its environment says.
    await subagentStart(w, {}, forged, { supervision: () => RUNNING, processCheck: () => "agent" });
    // A role that is not the orchestrator's, or only a session.
    await subagentStart(w, { ORCHID_ROLE: "reviewer" }, forged);
    await subagentStart(w, { ORCHID_SESSION_ID: "orch-s" }, forged);
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    expect(env.ledger.listEvents({ kind: "subagent.claim_refused" })).toHaveLength(4);
    expect(await rev.done("forged")).toMatchObject({ code: 1 });
    // While a supervisor runs, the orchestrator's role and session alone are not enough: without the
    // session's key from the supervisor's record, it names no one (#309).
    await subagentStart(w, ORCH, forged, { supervision: () => RUNNING });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    // Claude Code runs the hook with the orchestrator's environment, which holds its session's key.
    env.ledger.startSession("orch-s", "startup");
    const key = recordSession(env.ledger, { session: "orch-s", role: "orchestrator" });
    await subagentStart(w, { ...ORCH, ORCHID_SESSION_KEY: key }, { agent_id: "sub-1", agent_type: BLIND }, { supervision: () => RUNNING });
    expect((await rev.done("sub-1")).code).toBe(0);
  });

  it("refuses the hook from a worker that names the orchestrator but keeps its own session or place (#182)", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    const place = path.join(tempDir(), "wk");
    git(w.repo, "worktree", "add", "-q", "--detach", place, "orchid/parser");
    const wk = await w.orchid("agent", "register", "--role", "worker", "--stream", "parser", "--worktree", place, "--session", "wk-1");
    expect(wk.code, wk.err).toBe(0);
    const forged = { agent_id: "forged", agent_type: BLIND };
    // Its own session, from the main checkout: the ledger names it a worker.
    await subagentStart(w, { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "wk-1" }, forged);
    // A session the ledger doesn't know, from its own worktree: the place names it a worker.
    await subagentStart(w, { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "made-up" }, forged, { cwd: place });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBeNull();
    expect(env.ledger.listEvents({ kind: "subagent.claim_refused" }).map((e) => e.payload.caller)).toEqual(["worker", "worker"]);
    expect(await rev.done("forged")).toMatchObject({ code: 1 });
  });

  it("lets the owner's own hook claim the reviewer when no supervisor runs (#182)", async () => {
    const { w, env } = await heldForReview();
    const rev = await spawnedReviewer(w, env.ledger);
    await subagentStart(w, {}, { agent_id: "sub-1", agent_type: BLIND });
    expect(env.ledger.getAgent(rev.id)!.session_id).toBe("sub-1");
    expect(env.ledger.listEvents({ kind: "subagent.claim_refused" })).toEqual([]);
    expect((await rev.done("sub-1")).code).toBe(0);
  });

  it("refuses a binding made before the frozen copy (no worktree key)", async () => {
    const { w, env } = await heldForReview();
    const rev = await reviewer(w, "parser", "rev-1");
    const key = `review.agent:${rev.id}`;
    const { worktree: _w, ...old } = JSON.parse(env.ledger.getSetting(key)!) as Record<string, unknown>;
    env.ledger.setSetting(key, JSON.stringify(old));
    expect(old).toMatchObject({ stream: "parser", session: "rev-1" });
    expect(await rev.as("review", "done", "parser")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for parser") });
    expect(await rev.as("review", "finding", "parser", "--title", "x", "--scenario", "s", "--evidence", "e")).toMatchObject({ code: 1 });
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", findings: [] });
  });

  it("a reviewer of one stream can't record another stream's review", async () => {
    const { w, env } = await heldForReview();
    env.ledger.addStream({ id: "lexer", branch: "orchid/lexer" });
    requestPreMergeReview(env.ledger, "lexer", { head: "c".repeat(40), areas: ["authority"] });
    const rev = await reviewer(w, "parser", "rev-1");
    expect(await rev.as("review", "done", "lexer")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for lexer") });
    expect(await rev.as("review", "finding", "lexer", "--title", "x", "--scenario", "s", "--evidence", "e")).toMatchObject({ code: 1, err: expect.stringContaining("Only a reviewer registered for lexer") });
    expect(preMergeReview(env.ledger, "lexer")).toMatchObject({ status: "pending", findings: [] });
  });

  it("refuses a finding once the pre-merge review is done, instead of opening a review of a stream that has not landed", async () => {
    const { w, env } = await heldForReview();
    expect((await w.orchid("review", "done", "parser")).code).toBe(0);
    expect(() => recordFinding(env.ledger, "parser", { title: "late", scenario: "s", evidence: "e" }, "rev-1")).toThrow(/no blind review waiting/);
    expect(await w.orchid("review", "finding", "parser", "--title", "late", "--scenario", "s", "--evidence", "e")).toMatchObject({ code: 1, err: expect.stringContaining("no blind review waiting") });
    expect(blindReview(env.ledger, "parser")).toBeUndefined();
    expect(env.ledger.listTasks().map((t) => t.id)).not.toContain("REV-parser-1");
  });

  it("reads the base from the forge: moving the local base refs back past the doc map doesn't skip the review", async () => {
    const w = await critical("src/authority/grant.ts");
    // While the checks are read, an agent points both base refs at the commit before the map existed.
    const before = git(w.repo, "rev-parse", "main~1");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    w.ci.onCheck = () => {
      git(w.repo, "update-ref", "refs/remotes/origin/main", before);
      git(w.repo, "update-ref", "refs/heads/main", before);
    };
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain("changes critical areas (authority)");
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  // Packed or loose, the map can't be read: the test must not depend on how git stores objects (#259).
  it.each([["loose objects", false], ["objects packed by git gc", true]])("holds the PR when the base's doc map can't be read, not only when it doesn't parse (%s)", async (_, packed) => {
    const w = await critical("src/authority/grant.ts");
    // The base lists docs/doc-map.json, but as a gitlink to a commit this repository doesn't have:
    // \`git ls-tree\` sees the path and \`git cat-file blob\` fails, wherever git keeps its objects.
    git(w.repo, "rm", "-q", "--cached", "docs/doc-map.json");
    git(w.repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},docs/doc-map.json`);
    git(w.repo, "commit", "-q", "-m", "docs: unreadable map");
    git(w.repo, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    if (packed) {
      for (const repo of [w.repo, w.remote]) {
        git(repo, "gc", "-q", "--prune=now");
        // gc really packed everything: no loose objects are left for the test to lean on.
        expect(git(repo, "count-objects", "-v")).toMatch(/^count: 0$/m);
      }
    }
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.action).toBe("waiting");
    // The gate reader names what is there instead of a file (#322): a link, never a map with no areas.
    expect(r[0]!.lines.join(" ")).toMatch(/can't tell whether it changes a critical area, because docs\/doc-map\.json at .* is a submodule link, not a file/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("holds the PR when git can't list what the branch changes (#293)", async () => {
    const w = await critical("src/authority/grant.ts");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    // The head's tree is gone from the object store: the branch point is found, but the diff fails.
    dropObject(w.repo, `${w.head()}^{tree}`);
    const r = await landReady(env);
    expect(r[0]!.action).toBe("waiting");
    expect(r[0]!.lines.join(" ")).toContain(`can't tell whether it changes a critical area, because git could not list the files ${w.head().slice(0, 7)} changes since ${git(w.repo, "merge-base", "main", w.head()).slice(0, 7)}. ${REFETCH}`);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("counts a change to a before-merge area's code as critical", async () => {
    const w = await critical("docs/doc-map.json");
    git(w.repo, "checkout", "-q", "orchid/parser");
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/old/**"], docs: ["docs/authority.md"], review: "before-merge" }, { name: "parser", code: ["lexer.ts"], docs: ["README.md"] }] }));
    git(w.repo, "commit", "-q", "-am", "docs: narrow the authority area");
    git(w.repo, "checkout", "-q", "main");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain("critical areas (the review fields of docs/doc-map.json)");
  });

  it("keeps the files that enforce the review, and the forge and ledger code, in before-merge areas of Orchid's own doc map", () => {
    const map = JSON.parse(readFileSync(new URL("../../docs/doc-map.json", import.meta.url), "utf8")) as { areas: { code: string[]; review?: string }[] };
    const critical = map.areas.filter((a) => a.review === "before-merge").flatMap((a) => a.code);
    for (const f of ["src/cli/honesty.ts", "src/authority/review-gate.ts", "src/docs/docs-config.ts", "src/streams/pre-merge.ts", "src/streams/blind-review.ts", "src/forge/pulls.ts", "src/forge/gitlab.ts", "src/ledger/ledger.ts", "src/ledger/schema.ts", "src/authority/actor.ts"]) {
      expect(ownsPath(critical, f), f).toBe(true);
    }
  });

  it("counts a change to the doc map's review fields as critical", async () => {
    const w = await critical("docs/doc-map.json");
    // The branch drops the field: the base's map still holds it, and the change itself is held.
    git(w.repo, "checkout", "-q", "orchid/parser");
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), JSON.stringify({ areas: [{ name: "authority", code: ["src/authority/**"], docs: ["docs/authority.md"] }] }));
    git(w.repo, "commit", "-q", "-am", "docs: drop the review field");
    git(w.repo, "checkout", "-q", "main");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.lines.join(" ")).toContain("critical areas (the review fields of docs/doc-map.json)");
  });

  it("fails closed when the base's doc map does not parse", async () => {
    const w = await critical("lexer.ts");
    writeFileSync(path.join(w.repo, "docs", "doc-map.json"), "{ not json");
    git(w.repo, "commit", "-q", "-am", "docs: broken map");
    git(w.repo, "push", "-q", "origin", "main");
    git(w.repo, "fetch", "-q", "origin");
    git(w.repo, "checkout", "-q", "orchid/parser");
    git(w.repo, "merge", "-q", "--no-edit", "main");
    git(w.repo, "checkout", "-q", "main");
    const env = landEnv(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.action).toBe("waiting");
    expect(r[0]!.lines.join(" ")).toMatch(/can't tell whether it changes a critical area, because docs\/doc-map\.json at .* does not parse \(.*\)\. Fix docs\/doc-map\.json on main; Orchid tries again on its own\./);
  });

  it("tells the owner once after three review rounds on one stream, and keeps reviewing", async () => {
    const { w, env } = await heldForReview();
    for (const h of ["a", "b"]) requestPreMergeReview(env.ledger, "parser", { head: h.repeat(40), areas: ["authority"] });
    w.commitOnBranch("fix: round four");
    expect((await w.orchid("stream", "pr", "parser")).code).toBe(0);
    w.ci.set(w.head(), "success");
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toContain("this is pre-merge review round 4 for parser");
    expect(await landReady(env)).toEqual([]);
    expect(env.ledger.listEvents({ kind: "stream.premerge_rounds" })).toHaveLength(1);
    expect(preMergeReview(env.ledger, "parser")).toMatchObject({ status: "pending", round: 4 });
  });
});

describe("orchid stream revert", () => {
  const land = async (w: World) => {
    git(w.repo, "checkout", "-q", "orchid/parser");
    writeFileSync(path.join(w.repo, "lexer.ts"), "export const tokens = [];\n");
    git(w.repo, "add", "lexer.ts");
    git(w.repo, "commit", "-q", "-m", "feat: lexer");
    git(w.repo, "checkout", "-q", "main");
    finish(w);
    await w.orchid("stream", "pr", "parser");
    w.ci.set(w.head(), "success");
    expect((await w.orchid("stream", "merge", "parser")).code).toBe(0);
    expect(git(w.remote, "show", "main:lexer.ts")).toContain("tokens");
  };

  it("opens a revert PR for a fast-forwarded merge, which lands like any stream", async () => {
    const w = await world();
    expect((await w.orchid("stream", "revert", "parser")).err).toContain("is open, not merged");
    await land(w);
    const r = await w.orchid("stream", "revert", "parser");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("Opened PR #101 to revert parser") });
    expect(w.pulls.prs[1]).toMatchObject({ head: "revert/parser", base: "main", title: "Revert parser (PR #100)" });
    // The revert branch drops the stream's work; main itself is untouched until the PR merges.
    expect(() => git(w.remote, "show", "revert/parser:lexer.ts")).toThrow();
    expect(git(w.remote, "show", "main:lexer.ts")).toContain("tokens");
    expect(git(w.repo, "worktree", "list")).not.toContain("orchid-revert-");
    const project = testProject(w.repo);
    w.ci.set(git(w.remote, "rev-parse", "refs/heads/revert/parser"), "success");
    const landed = await landReady({ ledger: project.ledger, root: w.repo, orchidDir: project.paths.dir, config: loadConfig(w.repo), pulls: w.pulls, ci: w.ci });
    expect(landed).toMatchObject([{ stream: "parser-revert", action: "merged", pr: 101 }]);
    expect(() => git(w.remote, "show", "main:lexer.ts")).toThrow();
    // The reverted work is not done any more: T1 is planned again, out of the merged stream.
    expect(project.ledger.getTask("T1")).toMatchObject({ status: "planned", stream_id: null });
    expect(project.ledger.listEvents({ kind: "task.reopened_by_revert" })[0]!.payload).toMatchObject({ task: "T1", pr: 101 });
    expect((await w.orchid("stream", "revert", "parser")).err).toContain("already exists");
  });

  it("reverts a merge commit by its first parent", async () => {
    const w = await world();
    // This forge makes a merge commit, as GitHub's merge button does.
    w.pulls.onMerge = (pr) => {
      const clone = path.join(tempDir(), "c");
      execFileSync("git", ["clone", "-q", w.remote, clone]);
      git(clone, "config", "user.email", "t@e.com");
      git(clone, "config", "user.name", "T");
      git(clone, "commit", "-q", "--allow-empty", "-m", "someone else on main");
      git(clone, "merge", "-q", "--no-ff", "--no-edit", pr.headSha!);
      git(clone, "push", "-q", "origin", "HEAD:main");
    };
    await land(w);
    expect((await w.orchid("stream", "revert", "parser")).code).toBe(0);
    expect(() => git(w.remote, "show", "revert/parser:lexer.ts")).toThrow();
    expect(git(w.remote, "log", "-1", "--format=%s", "revert/parser")).toBe("Revert parser (PR #100)");
  });
});

describe("landing rules at their edges", () => {
  it("a cancelled check is not green, and a pass with a rerun still running is pending", () => {
    expect(checksState([{ name: "ci", status: "completed", conclusion: "cancelled" }], ["ci"])).toMatchObject({ green: false, failed: ["ci"] });
    const rerun = checksState(
      [
        { name: "ci", status: "completed", conclusion: "success" },
        { name: "ci", status: "in_progress", conclusion: null },
      ],
      ["ci"],
    );
    expect(rerun).toMatchObject({ green: false, pending: ["ci"], passed: [] });
  });

  it("Closes #123 does not count as Closes #12", () => {
    expect(missingLinks("Closes #123", { closes: [12], plans: [], decisions: [] })).toEqual(["Closes #12"]);
  });

  it("needs a PR with a forge setting alone, no github.repo", () => {
    const remote = path.join(tempDir(), "r.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", remote);
    writeFileSync(path.join(repo, ".gitlab-ci.yml"), "test:\n  script: true\n");
    expect(prRequired(repo, { forge: { kind: "gitlab" } })).toMatchObject({ on: true });
    expect(prRequired(repo, {})).toMatchObject({ on: false, why: "no forge (github.repo is not set)" });
  });

  it("a saved PR from another branch is ignored, and the branch's own PR is found", async () => {
    const w = await world();
    await w.pulls.create({ head: "someone/else", base: "main", title: "x", body: "" });
    w.ledger().setSetting("github.pr:parser", JSON.stringify({ number: 100, url: "u" }));
    const mine = await w.pulls.create({ head: "orchid/parser", base: "main", title: "y", body: "" });
    const { currentPr } = await import("../../src/streams/merge.js");
    expect((await currentPr(w.ledger(), w.pulls, "parser"))!.number).toBe(mine.number);
  });

  it("refuses a caller whose session id is a worker's agent id", async () => {
    const w = await world();
    const { mergeCallerProblem } = await import("../../src/streams/merge.js");
    const { actor } = await import("../../src/authority/actor.js");
    w.ledger().registerAgent({ id: "w7", role: "worker" });
    const where = { agents: () => w.ledger().listAgents() };
    expect(mergeCallerProblem(w.repo, actor({ env: { ORCHID_SESSION_ID: "w7" } }, where), false, w.repo)).toBe("workers do not merge streams");
    expect(mergeCallerProblem(w.repo, actor({ env: {} }, where), false, w.repo)).toBeUndefined();
  });

  it("leaves a dirty main checkout alone after a merge", async () => {
    const w = await world();
    const { syncBase } = await import("../../src/streams/merge.js");
    git(w.repo, "push", "-q", "origin", "orchid/parser:main");
    writeFileSync(path.join(w.repo, "README.md"), "edited\n");
    const before = git(w.repo, "rev-parse", "main");
    expect(await syncBase(w.repo, { github: { repo: "me/app" } }, w.pulls)).toBe("Fetched origin/main; this checkout is not a clean main, so it was left as it is.");
    expect(git(w.repo, "rev-parse", "main")).toBe(before);
    git(w.repo, "checkout", "-q", "--", "README.md");
    expect(await syncBase(w.repo, { github: { repo: "me/app" } }, w.pulls)).toBe("main is now at origin/main.");
  });
});
