import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliDeps } from "../../src/cli/app.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, extra: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false, ...extra });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repoWith(config: Record<string, unknown>) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "config");
  return repo;
}

describe("orchid gates report", () => {
  it("counts would-be refusals per gate and says which gates are ready for block", async () => {
    const repo = repoWith({ enforcement: "warn", gates: { deps: "block" } });
    await orchid(repo, ["task", "add", "T1", "x", "--status", "verifying"]);
    await orchid(repo, ["task", "done", "T1"]); // evidence: would block
    await orchid(repo, ["task", "add", "T2", "y", "--status", "verifying"]);
    await orchid(repo, ["task", "done", "T2"]);
    await orchid(repo, ["task", "add", "T3", "z", "--status", "ready", "--depends", "T9"]);
    const refused = await orchid(repo, ["task", "update", "T3", "--status", "running"]); // deps: in block mode
    expect(refused.code).toBe(1);
    const r = await orchid(repo, ["gates", "report"]);
    expect(r.out).toMatch(/^Gates, last 7 days:\n- evidence \(warn\): keep warning: block mode would have refused 2 times\./);
    expect(r.out).toContain("2× <task> has no passing run on <sha>");
    // Ids of any shape group together (round 4: BUG-1 and QE did not).
    await orchid(repo, ["task", "add", "BUG-1", "a", "--status", "planned"]);
    await orchid(repo, ["task", "add", "QE", "b", "--status", "planned"]);
    await orchid(repo, ["task", "update", "BUG-1", "--status", "running"]);
    await orchid(repo, ["task", "update", "QE", "--status", "running"]);
    expect((await orchid(repo, ["gates", "report"])).out).toContain("2× <task> is planned. It must be ready");
    // inbox straight to running is the promote gate's business, not order's.
    await orchid(repo, ["task", "add", "I1", "c", "--status", "inbox"]);
    await orchid(repo, ["task", "update", "I1", "--status", "running"]);
    expect((await orchid(repo, ["gates", "report"])).out).toMatch(/- promote \(warn\): keep warning: block mode would have refused 1 time/);
    expect(r.out).toContain("- deps (block): in block mode. Refused 1.");
    expect(r.out).toContain(`- patterns (warn): ready for block: nothing would have been refused in 7 days (set "gates": { "patterns": "block" })`);
    // A gate that warns by default informs; a quiet week does not make it a block candidate (#140).
    expect(r.out).toMatch(/- docs \(warn\): quiet for 7 days; it warns by default/);
    expect(r.out).not.toMatch(/- docs \(warn\): ready for block/);
  });
});

class FakeCi implements CiSource {
  runs: CheckRun[] = [];
  async checkRuns(): Promise<CheckRun[]> {
    return this.runs;
  }
}

describe("orchid ci sync", () => {
  it("records GitHub checks on the head commit as a ci run that the done gate can require", async () => {
    const repo = repoWith({ enforcement: "block", gates: { selfcheck: "off" }, checks: { requiredKinds: ["ci"] } });
    const ci = new FakeCi();
    await orchid(repo, ["task", "add", "T1", "x", "--status", "verifying"]);
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    expect((await orchid(repo, ["task", "done", "T1"])).err).toMatch(/also needs a passing ci run/);

    expect((await orchid(repo, ["ci", "sync", "--task", "T1"], {}, { ci })).out).toMatch(/No checks on [0-9a-f]{10} yet/);
    ci.runs = [{ name: "test", status: "in_progress", conclusion: null }];
    expect((await orchid(repo, ["ci", "sync", "--task", "T1"], {}, { ci })).out).toMatch(/still running: test/);
    ci.runs = [{ name: "test", status: "completed", conclusion: "failure", url: "https://example.invalid/1" }];
    const failed = await orchid(repo, ["ci", "sync", "--task", "T1"], {}, { ci });
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/CI failed on [0-9a-f]{10}: test \(failure\) https:\/\/example.invalid\/1/);
    expect((await orchid(repo, ["task", "done", "T1"])).code).toBe(1);
    ci.runs = [
      { name: "test", status: "completed", conclusion: "success" },
      { name: "lint", status: "completed", conclusion: "skipped" },
    ];
    expect((await orchid(repo, ["ci", "sync", "--task", "T1"], {}, { ci })).out).toMatch(/CI passed on [0-9a-f]{10} \(2 checks\)/);
    await orchid(repo, ["ci", "sync", "--task", "T1"], {}, { ci }); // no duplicate row
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listRuns({ task_id: "T1" }).filter((r) => r.kind === "ci").map((r) => r.exit_code)).toEqual([1, 0]);
    l.close();
    expect((await orchid(repo, ["task", "done", "T1"])).out).toBe("T1: built");
  });
});
