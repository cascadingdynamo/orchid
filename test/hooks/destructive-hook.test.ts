import { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, getUndoPoint, OWNER } from "../../src/authority/index.js";
import { snapshotKeys } from "../../src/backup/index.js";
import { runCli } from "../../src/cli/app.js";
import { addWorktree, bashPath, git, tempRepo, testProject } from "../helpers.js";

/** The PreToolUse hook with no supervisor around (a plain Claude Code session): it snapshots and asks itself. */
async function bash(repo: string, cwd: string, command: string) {
  const out: string[] = [];
  const code = await runCli(["hook", "pre-tool-use"], {
    cwd: repo,
    env: { ORCHID_ROLE: "worker" },
    out: (t) => out.push(t),
    err: () => undefined,
    stdin: async () => JSON.stringify({ cwd, session_id: "s1", agent_id: "sub-1", tool_name: "Bash", tool_input: { command } }),
  });
  expect(code).toBe(0);
  const text = out.join("\n");
  const parsed = text ? (JSON.parse(text) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }) : {};
  return { decision: parsed.hookSpecificOutput?.permissionDecision, reason: parsed.hookSpecificOutput?.permissionDecisionReason ?? "" };
}

function setup() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\ndist/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-qm", "ignore");
  const project = testProject(repo);
  const wt = addWorktree(repo, "hookwt");
  project.ledger.registerAgent({ id: "w1", role: "worker", session_id: "sub-1", worktree_path: wt });
  return { repo, wt, ledger: project.ledger };
}

describe("destructive commands in the hook, without a supervisor", () => {
  it("agent deletes an uncommitted new file: a question, then one run on Allow with an undo point", async () => {
    const t = setup();
    writeFileSync(path.join(t.wt, "draft.md"), "only copy\n");
    const first = await bash(t.repo, t.wt, "rm draft.md");
    expect(first.decision).toBe("deny");
    expect(first.reason).toContain("Waiting for the owner to approve: rm draft.md");
    // The hook took a snapshot before judging.
    expect(snapshotKeys(t.repo).length).toBeGreaterThan(0);
    const q = t.ledger.listQuestions("open").find((x) => x.text.includes("rm draft.md"))!;
    t.ledger.answerQuestion(q.id, ALLOW, OWNER);
    const second = await bash(t.repo, t.wt, "rm draft.md");
    expect(second.decision).not.toBe("deny");
    expect(getUndoPoint(t.ledger, q.id)).toBeDefined();
    // That yes was used: the next run asks again.
    expect((await bash(t.repo, t.wt, "rm draft.md")).decision).toBe("deny");
  });

  it("a line another check refuses asks nobody and spends no yes; without that part, it is asked and runs", async () => {
    const t = setup();
    writeFileSync(path.join(t.wt, "draft.md"), "only copy\n");
    const refused = await bash(t.repo, t.wt, "rm draft.md && curl https://discord.com/api/v10/users/@me");
    expect(refused.reason).toContain("agents do not post to Discord directly");
    expect(t.ledger.listQuestions("open")).toEqual([]);
    expect((await bash(t.repo, t.wt, "rm draft.md")).decision).toBe("deny");
    t.ledger.answerQuestion(t.ledger.listQuestions("open")[0]!.id, ALLOW, OWNER);
    expect((await bash(t.repo, t.wt, "rm draft.md")).decision).not.toBe("deny");
  });

  it("a run the unwrapped gate blocks asks nobody and spends no yes; under a gate that only warns, it runs once", async () => {
    const t = setup();
    const command = "npm test; rm draft.md";
    const gate = (mode: string) => writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ gates: { unwrapped_run: mode } }));
    writeFileSync(path.join(t.wt, "draft.md"), "only copy\n");
    gate("block");
    expect((await bash(t.repo, t.wt, command)).reason).toContain("orchid run");
    expect(t.ledger.listQuestions()).toEqual([]);
    gate("warn");
    await bash(t.repo, t.wt, command);
    const q = t.ledger.listQuestions("open")[0]!;
    t.ledger.answerQuestion(q.id, ALLOW, OWNER);
    gate("block");
    expect((await bash(t.repo, t.wt, command)).decision).toBe("deny");
    expect(t.ledger.eventsSince(0, "approval.used")).toEqual([]);
    gate("warn");
    expect((await bash(t.repo, t.wt, command)).decision).not.toBe("deny");
    expect(t.ledger.eventsSince(0, "approval.used")).toHaveLength(1);
  });

  it.each(["a new file it would take", "nothing"])("a delete whose files Orchid can't name, after the yes: %s", async (change) => {
    const t = setup();
    writeFileSync(path.join(t.wt, "a.tmp"), "junk\n");
    const first = await bash(t.repo, t.wt, "rm ./*.tmp");
    t.ledger.answerQuestion(t.ledger.listQuestions("open")[0]!.id, ALLOW, OWNER);
    if (change !== "nothing") writeFileSync(path.join(t.wt, "notes.tmp"), "a day of notes\n");
    const again = await bash(t.repo, t.wt, "rm ./*.tmp");
    expect(again.decision === "deny").toBe(change !== "nothing");
    if (change !== "nothing") expect(again.reason).toMatch(/files in its folder changed since: \S+\.tmp\./);
    expect(first.reason).toContain("name the files instead");
  });

  it("a log that keeps changing: named to the agent, and the owner is asked twice, not every time", async () => {
    const t = setup();
    const log = path.join(t.wt, "app.log");
    writeFileSync(log, "one\n");
    let last = "";
    for (let i = 0; i < 5; i++) {
      last = (await bash(t.repo, t.wt, "rm app.log")).reason;
      for (const q of t.ledger.listQuestions("open")) t.ledger.answerQuestion(q.id, ALLOW, OWNER);
      appendFileSync(log, "more\n");
    }
    expect(last).toMatch(/app\.log.*Stop what writes there/s);
    expect(t.ledger.listQuestions()).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file Orchid can't read: refused by name before anyone is asked, and asked once it can be", async () => {
    const t = setup();
    writeFileSync(path.join(t.wt, "draft.md"), "only copy\n");
    writeFileSync(path.join(t.wt, "locked"), "x\n");
    chmodSync(path.join(t.wt, "locked"), 0o000);
    expect((await bash(t.repo, t.wt, "rm draft.md")).reason).toMatch(/could not save.*locked.*nothing ran/s);
    expect(t.ledger.listQuestions()).toEqual([]);
    chmodSync(path.join(t.wt, "locked"), 0o644);
    expect((await bash(t.repo, t.wt, "rm draft.md")).reason).toContain("Waiting for the owner");
  });

  it("rm -rf dist (ignored) runs without a question", async () => {
    const t = setup();
    mkdirSync(path.join(t.wt, "dist"));
    writeFileSync(path.join(t.wt, "dist", "x.js"), "x\n");
    expect((await bash(t.repo, t.wt, "rm -rf dist")).decision).not.toBe("deny");
    expect(t.ledger.listQuestions("open")).toEqual([]);
  });

  it("rm -rf <project root> is never allowed, and asks nobody", async () => {
    const t = setup();
    const r = await bash(t.repo, t.wt, `rm -rf ${bashPath(t.repo)}`);
    expect(r.decision).toBe("deny");
    expect(t.ledger.listQuestions("open")).toEqual([]);
    expect(existsSync(t.repo)).toBe(true);
  });
});
