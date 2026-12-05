import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, OWNER, requestApproval, saveUndoPoint } from "../../src/authority/index.js";
import { backupNow, latestSnapshot, restoreFiles, worktreeKey } from "../../src/backup/index.js";
import { runCli } from "../../src/cli/app.js";
import { addStreamWorktree } from "../../src/git/admin.js";
import { checkWorktree } from "../../src/git/check-worktree.js";
import { makePlace } from "../../src/git/daemon-git.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

/** The agent's own git in its clone. */
const agit = (place: string, ...args: string[]) => git(place, "-c", "user.name=a", "-c", "user.email=a@x", ...args).trim();

async function orchid(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: {}, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** An agent's clone with a committed, an uncommitted (changed, tracked) and an untracked file. */
function place() {
  const repo = tempRepo();
  const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  const wt = addStreamWorktree(repo, "s1", "orchid/s1", "HEAD");
  writeFileSync(path.join(wt, "committed.txt"), "committed\n");
  writeFileSync(path.join(wt, "tracked.txt"), "v1\n");
  agit(wt, "add", ".");
  agit(wt, "commit", "-qm", "work");
  const tip = agit(wt, "rev-parse", "HEAD");
  writeFileSync(path.join(wt, "tracked.txt"), "v2, not committed\n");
  writeFileSync(path.join(wt, "untracked.txt"), "untracked\n");
  return { repo, project, wt, tip };
}

/** What an agent's destructive command did: deleted files, amended, then reset --hard back past its work. */
function wreck(wt: string) {
  rmSync(path.join(wt, "untracked.txt"));
  agit(wt, "commit", "-q", "--amend", "-m", "rewritten");
  agit(wt, "reset", "-q", "--hard", "HEAD~1");
  agit(wt, "reflog", "expire", "--expire=now", "--all");
  agit(wt, "gc", "-q", "--prune=now");
  expect(existsSync(path.join(wt, "committed.txt"))).toBe(false);
}

function expectAllBack(wt: string, tip: string) {
  expect(readFileSync(path.join(wt, "committed.txt"), "utf8")).toBe("committed\n");
  expect(readFileSync(path.join(wt, "tracked.txt"), "utf8")).toBe("v2, not committed\n");
  expect(readFileSync(path.join(wt, "untracked.txt"), "utf8")).toBe("untracked\n");
  expect(git(wt, "-c", "core.hooksPath=/dev/null", "rev-parse", "refs/heads/orchid/s1").trim()).toBe(tip);
}

describe("undo and restore of an agent's clone, end to end with real git", () => {
  it("orchid undo puts back the files and the branch an approved destructive command wrecked", async () => {
    const { repo, project, wt, tip } = place();
    const ask = { kind: "destructive" as const, command: "git reset --hard HEAD~1", cwd: wt, agent: "w1", what: "moves the branch back", risk: "rewrites git history", recommend: ALLOW as typeof ALLOW, why: "test" };
    const q = requestApproval(project.ledger, ask).question;
    project.ledger.answerQuestion(q.id, ALLOW, OWNER);
    saveUndoPoint(project.ledger, repo, { id: q.id, command: ask.command, cwd: wt, agent: "w1", place: wt });
    wreck(wt);
    const r = await orchid(repo, "undo", String(q.id));
    expect(r.err).toBe("");
    expectAllBack(wt, tip);
  });

  it("orchid restore puts back the files and, with --ref, the branch, as they were at a time", async () => {
    const { repo, wt, tip } = place();
    backupNow(repo, wt, {});
    const at = new Date(Date.now() + 1000).toISOString();
    wreck(wt);
    const r = await orchid(repo, "restore", "--worktree", "s1", "--at", at, "--ref", `refs/places/${worktreeKey(wt)}/heads/orchid/s1`);
    expect(r.err).toBe("");
    expectAllBack(wt, tip);
  });

  it("snapshots a place right before Orchid makes it again, and keeps it when the snapshot fails", () => {
    const repo = tempRepo();
    new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const v = checkWorktree(repo, "verify-T1", "HEAD");
    writeFileSync(path.join(v, "failing.test.js"), "only copy\n");
    expect(() => makePlace(repo, "checks", "verify-T1", { from: "HEAD", snapshot: () => { throw new Error("disk full"); } })).toThrow(/left as it is/);
    expect(readFileSync(path.join(v, "failing.test.js"), "utf8")).toBe("only copy\n");
    expect(() => makePlace(repo, "checks", "verify-T1", { from: "HEAD" })).toThrow(/only after snapshotting/);
    checkWorktree(repo, "verify-T1", "HEAD");
    expect(existsSync(path.join(v, "failing.test.js"))).toBe(false);
    restoreFiles(repo, latestSnapshot(repo, worktreeKey(v))!.commit, v);
    expect(readFileSync(path.join(v, "failing.test.js"), "utf8")).toBe("only copy\n");
  });
});
