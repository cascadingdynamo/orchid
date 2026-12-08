import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, gateMode } from "../../src/config.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { configuredTestCommands } from "../../src/ledger/evidence-command.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempDir, tempRepo } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function project(config: object): string {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ gates: { selfcheck: "off" }, ...config }));
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e 0" } }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: x");
  const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
  l.addTask({ id: "T1", title: "X", status: "verifying" });
  l.close();
  return repo;
}

const agent = { ORCHID_ROLE: "worker", ORCHID_ACTOR: "w1" };

describe("the done gate and the evidence command (#250)", () => {
  it("is a warn-by-default gate, even in block mode", () => {
    expect(gateMode({ ...DEFAULT_CONFIG, enforcement: "block" }, "evidence_command")).toBe("warn");
  });

  it("notes a passing run whose command is not the configured test command", async () => {
    const repo = project({ release: { enabled: false, checks: ["npm run typecheck", "npm test"] } });
    await orchid(repo, ["run", "test", "--task", "T1", "--", "true"]);
    const held = await orchid(repo, ["task", "done", "T1"], agent);
    expect(held.err).toMatch(/\[evidence_command\]/);
    expect(held.err).toMatch(/`true`/);
    expect(held.err).toMatch(/`npm test`/);
  });

  it("accepts the configured command, with extra arguments, or the script it runs", async () => {
    for (const command of [["npm", "test"], ["npm", "test", "--", "extra"], ["node", "-e", "0"], ["npx", "node", "-e", "0"]]) {
      const repo = project({ release: { enabled: false, checks: ["npm test"] } });
      await orchid(repo, ["run", "test", "--task", "T1", "--", ...command]);
      const done = await orchid(repo, ["task", "done", "T1"], agent);
      expect(done.err, command.join(" ")).not.toMatch(/evidence_command/);
      expect(done.out, command.join(" ")).toBe("T1: built");
    }
  });

  it("accepts either way of running the package's test script (npm test, npm run test)", async () => {
    for (const [checks, command] of [[["npm test"], ["npm", "run", "test"]], [["npm run test"], ["npm", "test"]], [["pnpm test"], ["pnpm", "run", "test"]]] as const) {
      const repo = project({ release: { enabled: false, checks } });
      await orchid(repo, ["run", "test", "--task", "T1", "--", ...command]);
      const done = await orchid(repo, ["task", "done", "T1"], agent);
      expect(done.err, command.join(" ")).not.toMatch(/evidence_command/);
    }
  });

  it("does not count the test command followed by shell operators, since the shell's exit is the last command's", async () => {
    for (const command of ["npm test || true", "npm test && true", "npm test; true", "npm test | cat", "npm test & wait", "npm test\ntrue", "npm test $(true)", "npm test `true`", "npm test \"$(true)\"", "(npm test)"]) {
      const repo = project({ release: { enabled: false, checks: ["npm test"] } });
      await orchid(repo, ["run", "test", "--task", "T1", "--", command]);
      const held = await orchid(repo, ["task", "done", "T1"], agent);
      expect(held.err, command).toMatch(/\[evidence_command\]/);
    }
  });

  it("counts operators inside quoted arguments as arguments", async () => {
    for (const command of ["npm test -- 'a|b'", 'npm test -- "x && y; z"', "npm test -- 'a (b)'"]) {
      const repo = project({ release: { enabled: false, checks: ["npm test"] } });
      await orchid(repo, ["run", "test", "--task", "T1", "--", command]);
      const done = await orchid(repo, ["task", "done", "T1"], agent);
      expect(done.err, command).not.toMatch(/evidence_command/);
      expect(done.out, command).toBe("T1: built");
    }
  });

  it("recognises pnpm run test and yarn run test as the test command", async () => {
    expect(configuredTestCommands({ ...DEFAULT_CONFIG, release: { ...DEFAULT_CONFIG.release, checks: ["pnpm run test", "yarn run test", "npm run lint"] } })).toEqual(["pnpm run test", "yarn run test"]);
  });

  it("says nothing when no test command is configured", async () => {
    const repo = project({});
    await orchid(repo, ["run", "test", "--task", "T1", "--", "true"]);
    const done = await orchid(repo, ["task", "done", "T1"], agent);
    expect(done.err).not.toMatch(/evidence_command/);
    expect(done.out).toBe("T1: built");
  });
});
