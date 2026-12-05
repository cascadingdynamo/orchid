import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, OWNER, requestApproval, saveUndoPoint } from "../../src/authority/index.js";
import { backupNow } from "../../src/backup/index.js";
import { runCli } from "../../src/cli/app.js";
import { parseWhen } from "../../src/cli/undo.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { addWorktree, FakeSessionProbe, git, tempRepo } from "../helpers.js";

async function orchid(cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t) }).catch((e: Error) => {
    err.push(e.message);
    return 1;
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("orchid undo and orchid restore", () => {
  it("git commit --amend: one question naming the snapshot, and the undo point brings the old commit back", async () => {
    const repo = tempRepo();
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const wt = addWorktree(repo, "amend");
    writeFileSync(path.join(wt, "a.txt"), "one\n");
    git(wt, "add", "a.txt");
    git(wt, "commit", "-qm", "first");
    const before = git(wt, "rev-parse", "HEAD").trim();
    const snap = backupNow(repo, wt, {});
    const ask = { kind: "destructive" as const, command: "git commit --amend -m second", cwd: wt, agent: "w1", what: "rewrites the last commit", risk: "rewrites git history", recommend: ALLOW as typeof ALLOW, why: "own unpushed work", snapshot: snap?.ref };
    const q = requestApproval(project.ledger, ask).question;
    expect(q.text).toContain("Latest snapshot: refs/snapshots/");
    project.ledger.answerQuestion(q.id, ALLOW, OWNER);
    expect(requestApproval(project.ledger, ask).status).toBe("approved");
    saveUndoPoint(project.ledger, repo, { id: q.id, command: ask.command, cwd: wt, agent: "w1", place: wt });
    git(wt, "commit", "-q", "--amend", "-m", "second");
    git(wt, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    // An agent may not undo; the owner may.
    expect((await orchid(repo, { ORCHID_ROLE: "worker" }, "undo", String(q.id))).code).not.toBe(0);
    const r = await orchid(repo, {}, "undo", String(q.id));
    expect(r.err).toBe("");
    expect(git(repo, "rev-parse", "feat/amend").trim()).toBe(before);
  });

  it("restores a worktree's files as they were at a time", async () => {
    const repo = tempRepo();
    new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const wt = addWorktree(repo, "gone");
    writeFileSync(path.join(wt, "notes.md"), "keep me\n");
    backupNow(repo, wt, {});
    rmSync(path.join(wt, "notes.md"));
    const r = await orchid(repo, {}, "restore", "--worktree", wt, "--at", new Date(Date.now() + 1000).toISOString());
    expect(r.err).toBe("");
    expect(readFileSync(path.join(wt, "notes.md"), "utf8")).toBe("keep me\n");
  });

  it("reads ages and ISO times", () => {
    expect(parseWhen("10m", 1_000_000)).toBe(400_000);
    expect(() => parseWhen("yesterday-ish")).toThrow(/Not a time/);
  });
});
