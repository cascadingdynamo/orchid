import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { OWNER } from "../../src/authority/actor.js";
import { manifestNames, plannedDependencies } from "../../src/checks/dependencies.js";
import { recordServes } from "../../src/direction/record.js";
import { checkMove } from "../../src/ledger/gates.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { git, runPassed, selfChecked, tempRepo, testEnv, testLedger } from "../helpers.js";

/**
 * Guard (#641; class: a library dependency added without the owner's yes, made silently or avoided
 * by writing it by hand). The ready gate holds a task whose plan names an unapproved package until
 * the owner answers; the done gate refuses a manifest change that adds one, with advice to ask.
 * One answer per package covers the project.
 */

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: () => {}, err: (t) => err.push(t), echoRuns: false });
  return { code, err: err.join("\n") };
}

const PKG = (deps: Record<string, string> = {}) => JSON.stringify({ name: "x", scripts: { test: "node -e 0" }, dependencies: deps }, null, 2);

/** A project whose main has package.json, and task `id` in stream `s` with its own worktree, verifying. */
async function project(id = "A1", s = "a") {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ release: { enabled: false, checks: ["npm test"] }, attribution: { claude: false } }));
  writeFileSync(path.join(repo, "package.json"), PKG({ commander: "^12" }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  const ctx = { ledger, orchidDir: path.join(repo, ".orchid"), root: repo, config: loadConfig(repo) };
  const task = await stream(repo, ledger, id, s);
  return { repo, ledger, ctx, ...task };
}

async function stream(repo: string, ledger: Ledger, id: string, s: string) {
  await runPassed(orchid(repo, ["task", "add", id, `Work ${s}`, "--status", "ready"]));
  await runPassed(orchid(repo, ["stream", "open", s, "--task", id, "--branch", `feat/${s}`, "--worktree", s]));
  const place = ledger.getStream(s)!.worktree!;
  /** Commit `files`, then record the passing run and self-check the done move needs. */
  const commit = async (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(path.join(place, f), text);
    git(place, "add", "-A");
    git(place, "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", "work");
    ledger.updateTask(id, { status: "verifying" });
    selfChecked(ledger, id);
    await runPassed(orchid(place, ["run", "test", "--task", id, "--", "node -e 0"], { ORCHID_ROLE: "worker", ORCHID_TASK_ID: id }));
  };
  return { place, commit };
}

const askAbout = (ledger: Ledger, name: string) =>
  ledger.askQuestion({ text: `Add the dependency ${name}? MIT, maintained; a hand-written one costs days.`, agent_id: "orchestrator", kind: "confirm", subject: `dependency:${name}`, recommend: "approve", why: "it parses the format right" });

describe("the done gate and a branch's dependencies (#641)", () => {
  it("refuses a manifest change adding an unapproved package, naming it with advice to ask", async () => {
    const p = await project();
    await p.commit({ "package.json": PKG({ commander: "^12", "left-pad": "^1.3.0" }), "a.js": "export const g = 2;\n" });
    const r = checkMove(p.ctx, p.ledger.getTask("A1")!, "done");
    expect(r).toMatchObject({ ok: false, gate: "dependency" });
    expect(r.reason).toContain("package.json adds the dependency left-pad, which the owner hasn't approved.");
    expect(r.reason).toContain("--about dependency:left-pad");
    expect(r.reason).toContain("don't write it by hand");
  });

  it("passes one adding a package the owner approved", async () => {
    const p = await project();
    const q = askAbout(p.ledger, "left-pad");
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    await p.commit({ "package.json": PKG({ commander: "^12", "left-pad": "^1.3.0" }), "a.js": "export const g = 2;\n" });
    expect(checkMove(p.ctx, p.ledger.getTask("A1")!, "done")).toMatchObject({ ok: true });
  });

  it("passes one with no dependency change, including a version bump of a package main already has", async () => {
    const p = await project();
    await p.commit({ "package.json": PKG({ commander: "^13" }), "a.js": "export const g = 2;\n" });
    expect(checkMove(p.ctx, p.ledger.getTask("A1")!, "done")).toMatchObject({ ok: true });
  });

  it("says a declined package comes out, and an open question is waited for", async () => {
    const p = await project();
    const q = askAbout(p.ledger, "left-pad");
    await p.commit({ "package.json": PKG({ commander: "^12", "left-pad": "^1.3.0" }) });
    expect(checkMove(p.ctx, p.ledger.getTask("A1")!, "done").reason).toContain(`wait for the owner's answer to question #${q.id}`);
    p.ledger.answerQuestion(q.id, "Reject", OWNER);
    expect(checkMove(p.ctx, p.ledger.getTask("A1")!, "done").reason).toContain(`the owner declined it (question #${q.id}): take left-pad out of package.json`);
  });

  it("one approval covers the package for the project: another stream adds it with no new question, and asking again is refused", async () => {
    const p = await project();
    const q = askAbout(p.ledger, "left-pad");
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    const b = await stream(p.repo, p.ledger, "B1", "b");
    await b.commit({ "package.json": PKG({ commander: "^12", "left-pad": "^1.3.0" }) });
    expect(checkMove(p.ctx, p.ledger.getTask("B1")!, "done")).toMatchObject({ ok: true });
    expect(() => askAbout(p.ledger, "left-pad")).toThrow(/already settled this \(dependency:left-pad\)/);
    expect(p.ledger.listQuestions().filter((x) => x.subject === "dependency:left-pad")).toHaveLength(1);
  });
});

const PLAN = (deps: string) => `# T1\n\n## Scope\nParse Markdown.\n\n## Risk\nlow, small file.\n\n## Test plan\nnode --test\n\n## Files\nmd.js\n\n## Dependencies\n${deps}\n`;

describe("the ready gate asks about a plan's dependencies before a worker starts (#641)", () => {
  async function planned(deps: string) {
    const p = await project();
    await runPassed(orchid(p.repo, ["task", "add", "T1", "Parse Markdown", "--status", "planned"]));
    mkdirSync(path.join(p.repo, ".orchid", "plans"), { recursive: true });
    writeFileSync(path.join(p.repo, ".orchid", "plans", "T1.md"), PLAN(deps));
    return { ...p, ready: () => checkMove(p.ctx, p.ledger.getTask("T1")!, "ready") };
  }

  it("holds a task whose plan names an unapproved package until the owner answers yes", async () => {
    const p = await planned("- markdown-it ^14, MIT, maintained: CommonMark parsing");
    expect(p.ready()).toMatchObject({ ok: false, gate: "dependency", reason: expect.stringContaining("--about dependency:markdown-it") });
    const q = askAbout(p.ledger, "markdown-it");
    expect(p.ready()).toMatchObject({ ok: false, gate: "dependency", reason: expect.stringContaining(`question #${q.id} is waiting`) });
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    expect(p.ready()).toMatchObject({ ok: true });
  });

  it("readies one whose plan adds no dependency, or one the owner already approved", async () => {
    expect((await planned("None")).ready()).toMatchObject({ ok: true });
    const p = await planned("- markdown-it ^14");
    p.ledger.answerQuestion(askAbout(p.ledger, "markdown-it").id, "yes", OWNER);
    expect(p.ready()).toMatchObject({ ok: true });
  });

  it("takes the owner's request saying \"use X\" as the answer, with no question; \"no dependencies\" approves nothing", async () => {
    const p = await planned("- markdown-it ^14");
    p.ledger.setSetting("relay:m1", JSON.stringify({ channelId: "c1", text: "Build a Markdown checker. Use markdown-it for parsing." }));
    recordServes(p.ledger, "T1", { kind: "request", ref: "https://discord.com/channels/g/c1/m1" }, "owner");
    expect(p.ready()).toMatchObject({ ok: true });
    expect(p.ledger.listQuestions()).toHaveLength(0);
    p.ledger.setSetting("relay:m1", JSON.stringify({ channelId: "c1", text: "Build a Markdown checker, no dependencies." }));
    expect(p.ready()).toMatchObject({ ok: false, gate: "dependency" });
  });
});

describe("manifest readers: names only (#641)", () => {
  it("read package.json, requirements*.txt, pyproject.toml, Cargo.toml and go.mod", () => {
    expect(manifestNames("web/package.json", PKG({ a: "1" }).replace('"dependencies"', '"devDependencies": { "b": "1" }, "dependencies"'))?.sort()).toEqual(["a", "b"]);
    expect(manifestNames("requirements-dev.txt", "# tools\nMarkdown_It.Py>=3  # parser\n-r base.txt\nrequests[socks]==2\n\nhttps://x/y.whl\n")).toEqual(["markdown-it-py", "requests"]);
    const pyproject = [
      "[project]",
      'name = "x"',
      "dependencies = [",
      '  "markdown-it-py>=3",',
      '  "click",',
      "]",
      "[project.optional-dependencies]",
      'dev = ["pytest>=8"]',
      "[tool.poetry.dependencies]",
      'python = "^3.12"',
      'httpx = "^0.27"',
    ].join("\n");
    expect(manifestNames("pyproject.toml", pyproject)?.sort()).toEqual(["click", "httpx", "markdown-it-py", "pytest"]);
    expect(manifestNames("Cargo.toml", '[package]\nname = "x"\n[dependencies]\nserde = "1"\n[dependencies.tokio]\nversion = "1"\n[dev-dependencies]\ninsta = "1"\n')?.sort()).toEqual(["insta", "serde", "tokio"]);
    expect(manifestNames("go.mod", "module x\n\nrequire github.com/a/b v1.0.0\nrequire (\n\tgolang.org/x/text v0.3.0 // indirect\n)\n")).toEqual(["github.com/a/b", "golang.org/x/text"]);
    expect(manifestNames("README.md", "dependencies")).toBeUndefined();
  });

  it("read a plan's ## Dependencies list, where None names none", () => {
    expect(plannedDependencies(PLAN("- `markdown-it` ^14: parser\n- @scope/pkg 2"))).toEqual(["markdown-it", "@scope/pkg"]);
    expect(plannedDependencies(PLAN("None"))).toEqual([]);
    expect(plannedDependencies("## Scope\nx\n")).toEqual([]);
  });
});
