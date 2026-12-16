import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, gateMode } from "../../src/config.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { configuredTestCommands, evidenceCommandGate } from "../../src/ledger/evidence-command.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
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

  it("distinguishes test commands even when their previews hide the only difference", () => {
    const checks = ["npm test -- --token=firstValue"];
    expect(judged(checks[0]!, checks)).toBe(true);
    expect(judged("npm test -- --token=otherValue", checks)).toBe(false);
  });

  it("notes a passing run whose command is not the configured test command", async () => {
    const repo = project({ release: { enabled: false, checks: ["npm run typecheck", "npm test"] } });
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    const held = await orchid(repo, ["task", "done", "T1"], agent);
    expect(held.err).toMatch(/\[evidence_command\]/);
    expect(held.err).toMatch(/`true`/);
    expect(held.err).toMatch(/`npm test`/);
  });

  it("accepts the configured command, with extra arguments, or the script it runs", async () => {
    // `npx node` is judged, not run: on Windows npx finds no local bin called `node` and fetches the
    // registry's `node` package (#454). The commands run end to end here all run locally.
    expect(judged("npx node -e 0")).toBe(true);
    for (const command of [["npm", "test"], ["npm", "test", "--", "extra"], ["node", "-e", "0"]]) {
      const repo = project({ release: { enabled: false, checks: ["npm test"] } });
      await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", ...command]));
      const done = await orchid(repo, ["task", "done", "T1"], agent);
      expect(done.err, command.join(" ")).not.toMatch(/evidence_command/);
      expect(done.out, command.join(" ")).toBe("T1: built");
    }
  });

  it("accepts either way of running the package's test script (npm test, npm run test)", async () => {
    // pnpm is not on every host, and a run that cannot start would pass this case untested: judged.
    expect(judged("pnpm run test", ["pnpm test"])).toBe(true);
    for (const [checks, command] of [[["npm test"], ["npm", "run", "test"]], [["npm run test"], ["npm", "test"]]] as const) {
      const repo = project({ release: { enabled: false, checks } });
      await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", ...command]));
      const done = await orchid(repo, ["task", "done", "T1"], agent);
      expect(done.err, command.join(" ")).not.toMatch(/evidence_command/);
    }
  });

  // One passing run of `command` on a commit, judged against `checks`, with no CLI or npm spawned:
  // a real run each made the loop slower than the test timeout under a full suite's load.
  function judged(command: string, checks = ["npm test"]): boolean {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e 0" } }));
    const ledger = new Ledger(path.join(cwd, "orchid.db"));
    try {
      const task = ledger.addTask({ id: "T1", title: "X", status: "verifying" });
      const run = ledger.startRun({ task_id: "T1", kind: "test", command, cwd, commit_sha: "abc", clean: true });
      ledger.finishRun(run.id, 0, 1);
      const config = { ...DEFAULT_CONFIG, release: { ...DEFAULT_CONFIG.release, checks } };
      return evidenceCommandGate(ledger, config, task, "abc", cwd) === undefined;
    } finally {
      ledger.close();
    }
  }

  it("does not count the test command followed by shell operators, since the shell's exit is the last command's", async () => {
    for (const command of ["npm test || true", "npm test && true", "npm test; true", "npm test | cat", "npm test & wait", "npm test &", "npm test\ntrue", "npm test $(true)", "npm test `true`", "npm test \"$(true)\"", "(npm test)", "node -e 0 || true", "npm test $'\\'' || true #'", "npm test #'\ntrue #'"]) {
      expect(judged(command), command).toBe(false);
    }
    // And end to end, through orchid run and task done.
    const repo = project({ release: { enabled: false, checks: ["npm test"] } });
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "npm test || true"]));
    const held = await orchid(repo, ["task", "done", "T1"], agent);
    expect(held.err).toMatch(/\[evidence_command\]/);
  });

  it("does not count a comment, or a parameter expansion, after the test command (#250)", () => {
    // Each of these got a second command past the gate: the shell does not read the `#` as a
    // comment, or reads a blank the gate did not. Any unquoted comment and any `${` count as control.
    const reviewed = [
      "npm test # comment", "npm test # ; evil", "npm test x #; evil", "npm test x\\ #; evil", "npm test x\\\t#; evil",
      "npm test x\\  #; evil", "npm test \\\\ #; evil", "npm test x\r#; evil", "npm test x\u00a0#; evil", "npm test x\v#; evil",
      "npm test x\f#; evil", "npm test x\\\n#; evil", "npm test ${x:-a #}; evil", "npm test ${x:- #}; evil", "npm test ${x:-a #}",
      "npm test ${x#*}; evil", "npm test ${x?}", "npm test ${x:-$(evil)}", "npm test ${x:-`evil`}", "npm test '' #'; evil",
      "npm test \"\\\\\" #\"; evil", "npm test a#b; evil", "npm test \\#; evil", "npm test \"x\"#; evil",
      "npm test $'a\\'b'; evil", "npm test $'a", "npm test '$'\"'\"; evil", "npm test \"`evil`\"", "npm test \"$(evil)\"",
      "npm test $((1))", "npm test <(evil)", "npm test |& evil", "npm test &", "npm test ;; evil", "npm test { evil; }",
      "npm test <<EOF\nx\nEOF\nevil", "npm test\nevil", "npm test x\r\nevil",
    ];
    for (const command of reviewed) expect(judged(command), JSON.stringify(command)).toBe(false);
  });

  // Only space, tab and newline part words for the shell: a no-break space or `\v` is part of the word.
  it("counts operators inside quoted arguments, and redirections, as arguments", async () => {
    for (const command of ["npm test -- 'a|b'", 'npm test -- "x && y; z"', "npm test -- 'a (b)'", "npm test 2>&1", "npm run test -- --grep 'a|b'", "npm test > /dev/null", "npm test >| f", "npm test -- x\u00a0#y", "npm test -- x\v#y"]) {
      expect(judged(command), command).toBe(true);
    }
    const repo = project({ release: { enabled: false, checks: ["npm test"] } });
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "npm test -- 'a|b'"]));
    const done = await orchid(repo, ["task", "done", "T1"], agent);
    expect(done.err).not.toMatch(/evidence_command/);
    expect(done.out).toBe("T1: built");
  });

  it("recognises pnpm run test and yarn run test as the test command", async () => {
    expect(configuredTestCommands({ ...DEFAULT_CONFIG, release: { ...DEFAULT_CONFIG.release, checks: ["pnpm run test", "yarn run test", "npm run lint"] } })).toEqual(["pnpm run test", "yarn run test"]);
  });

  it("says nothing when no test command is configured", async () => {
    const repo = project({});
    await runPassed(orchid(repo, ["run", "test", "--task", "T1", "--", "true"]));
    const done = await orchid(repo, ["task", "done", "T1"], agent);
    expect(done.err).not.toMatch(/evidence_command/);
    expect(done.out).toBe("T1: built");
  });
});
