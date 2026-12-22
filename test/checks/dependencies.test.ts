import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { OWNER } from "../../src/authority/actor.js";
import { manifestNames, plannedDependencies, requestApproves } from "../../src/checks/dependencies.js";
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

/** A project whose main has package.json, with task A1 in stream `a` (its own worktree) unless `bare`. */
async function project(bare = false) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ release: { enabled: false, checks: ["npm test"] }, attribution: { claude: false } }));
  writeFileSync(path.join(repo, "package.json"), PKG({ commander: "^12" }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  const ctx = { ledger, orchidDir: path.join(repo, ".orchid"), root: repo, config: loadConfig(repo) };
  const task = bare ? { place: repo, commit: async () => {} } : await stream(repo, ledger, "A1", "a");
  return { repo, ledger, ctx, ...task };
}

async function stream(repo: string, ledger: Ledger, id: string, s: string) {
  if (!ledger.getTask(id)) await runPassed(orchid(repo, ["task", "add", id, `Work ${s}`, "--status", "ready"]));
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
  it("refuses a manifest change adding an unapproved package, naming it with advice to ask; waits on an open question, and says a declined one comes out", async () => {
    const p = await project();
    await p.commit({ "package.json": PKG({ commander: "^12", "left-pad": "^1.3.0" }), "a.js": "export const g = 2;\n" });
    const done = () => checkMove(p.ctx, p.ledger.getTask("A1")!, "done");
    const r = done();
    expect(r).toMatchObject({ ok: false, gate: "dependency" });
    expect(r.reason).toContain("package.json adds the dependency left-pad, which the owner hasn't approved.");
    expect(r.reason).toContain("--about dependency:left-pad");
    expect(r.reason).toContain("don't write it by hand");
    const q = askAbout(p.ledger, "left-pad");
    expect(done().reason).toContain(`wait for the owner's answer to question #${q.id}`);
    p.ledger.answerQuestion(q.id, "Reject", OWNER);
    expect(done().reason).toContain(`the owner declined it (question #${q.id}): take left-pad out of package.json`);
  });

  it("passes one with no dependency change, including a version bump of a package main already has", async () => {
    const p = await project();
    await p.commit({ "package.json": PKG({ commander: "^13" }), "a.js": "export const g = 2;\n" });
    expect(checkMove(p.ctx, p.ledger.getTask("A1")!, "done")).toMatchObject({ ok: true });
  });

  it("passes a package the owner approved, and one approval covers it for the project: another stream adds it with no new question, and asking again is refused", async () => {
    const p = await project(true);
    const q = askAbout(p.ledger, "left-pad");
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    const b = await stream(p.repo, p.ledger, "B1", "b");
    await b.commit({ "package.json": PKG({ commander: "^12", "left-pad": "^1.3.0" }) });
    expect(checkMove(p.ctx, p.ledger.getTask("B1")!, "done")).toMatchObject({ ok: true });
    expect(() => askAbout(p.ledger, "left-pad")).toThrow(/already settled this \(dependency:left-pad\)/);
    expect(p.ledger.listQuestions().filter((x) => x.subject === "dependency:left-pad")).toHaveLength(1);
  });
});

const PLAN = (deps: string) => `# T1\n\n## Scope\nParse Markdown.\n\n## Done when\n- Markdown parses\n\n## Risk\nlow, small file.\n\n## Test plan\nnode --test\n\n## Files\nmd.js\n\n## Dependencies\n${deps}\n`;

describe("the ready gate asks about a plan's dependencies before a worker starts (#641)", () => {
  async function planned(deps: string) {
    const p = await project(true);
    await runPassed(orchid(p.repo, ["task", "add", "T1", "Parse Markdown", "--status", "planned"]));
    mkdirSync(path.join(p.repo, ".orchid", "plans"), { recursive: true });
    writeFileSync(path.join(p.repo, ".orchid", "plans", "T1.md"), PLAN(deps));
    return { ...p, ready: () => checkMove(p.ctx, p.ledger.getTask("T1")!, "ready") };
  }

  it.each(["unasked", "waiting", "declined", "forbidden", "approved"])("warn mode suggests one complete dependency question only when needed (%s, #641)", async (state) => {
    const p = await planned("- markdown-it ^14");
    writeFileSync(path.join(p.repo, "orchid.config.json"), JSON.stringify({ gates: { dependency: "warn" } }));
    if (state === "forbidden") {
      p.ledger.setSetting("relay:m1", JSON.stringify({ channelId: "c1", text: "Build a Markdown checker, no dependencies." }));
      recordServes(p.ledger, "T1", { kind: "request", ref: "https://discord.com/channels/g/c1/m1" }, "owner");
    } else if (state !== "unasked") {
      const q = askAbout(p.ledger, "markdown-it");
      if (state !== "waiting") p.ledger.answerQuestion(q.id, state === "approved" ? "Approve" : "Reject", OWNER);
    }
    const result = await orchid(p.repo, ["task", "ready", "T1"]);
    expect(result.err.match(/question ask/g) ?? []).toHaveLength(state === "unasked" ? 1 : 0);
    if (state === "approved") {
      expect(result.code, result.err).toBe(0);
      expect(result.err).not.toContain("[dependency]");
      return;
    }
    expect(result.err).toContain("[dependency]");
    expect(result.err).toContain("never write it by hand");
    if (state === "unasked") expect(result.err).toContain("--type confirm --about dependency:markdown-it --recommend");
    if (state === "waiting") expect(result.err).toContain("question #1 is waiting");
    if (state === "declined") expect(result.err).toContain("the owner declined it");
    if (state === "forbidden") expect(result.err).toContain("the owner asked for no dependencies");
  });

  it("journey: one parser question before ready leads to the approved Markdown library at done", async () => {
    const p = await planned("- markdown-it ^14, MIT, maintained: CommonMark parser");
    const ask = () => orchid(p.repo, ["question", "ask", "Add the dependency markdown-it? ^14, MIT, maintained. Building a parser by hand costs days.", "--type", "confirm", "--about", "dependency:markdown-it", "--recommend", "approve", "--why", "It covers the standard."]);
    const held = await orchid(p.repo, ["task", "ready", "T1"]);
    expect(held.err).toContain("--about dependency:markdown-it");
    await runPassed(ask());
    await runPassed(ask());
    const [q] = p.ledger.listQuestions();
    expect(q!.text).toContain("Add the dependency markdown-it to this project?");
    p.ledger.answerQuestion(q!.id, "Approve", OWNER);
    await runPassed(orchid(p.repo, ["task", "ready", "T1"]));
    const work = await stream(p.repo, p.ledger, "T1", "parser");
    await work.commit({ "package.json": PKG({ commander: "^12", "markdown-it": "^14" }), "md.js": 'import MarkdownIt from "markdown-it";\nexport const parser = new MarkdownIt();\n' });
    await runPassed(orchid(p.repo, ["task", "done", "T1"]));
    expect(p.ledger.listQuestions()).toHaveLength(1);
    expect(git(work.place, "show", "HEAD:md.js")).toContain('from "markdown-it"');
  });

  it("only a direct instruction authorizes a package, and a decline wins over it", async () => {
    for (const text of ["Do not use lodash", "Avoid using lodash", "The docs say use lodash", "Use lodash.escape.", "Use lodash?", "Use lodash instead of asking.", "Use lodash. No dependencies."]) {
      expect(requestApproves(text, "lodash"), text).toBe(false);
    }
    expect(requestApproves("Use lodash.", "lodash")).toBe(true);
    expect(requestApproves("Please use `lodash` for parsing.", "lodash")).toBe(true);
    const p = await planned("- lodash ^4");
    p.ledger.setSetting("relay:m1", JSON.stringify({ channelId: "c1", text: "Use lodash." }));
    recordServes(p.ledger, "T1", { kind: "request", ref: "https://discord.com/channels/g/c1/m1" }, "owner");
    p.ledger.answerQuestion(askAbout(p.ledger, "lodash").id, "Reject", OWNER);
    expect(p.ready().reason).toContain("the owner declined");
  });

  it("binds one project decision to a visible package across agents and wording changes", async () => {
    const p = await planned("- markdown-it ^14");
    const input = { agent_id: "worker", kind: "confirm" as const, subject: "dependency:markdown-it", recommend: "approve", why: "maintained" };
    expect(() => p.ledger.askQuestion({ ...input, text: "Remove markdown-it?" })).toThrow(/Add the dependency markdown-it/);
    expect(() => p.ledger.askQuestion({ ...input, text: "Add the dependency lodash?" })).toThrow(/Add the dependency markdown-it/);
    const q = askAbout(p.ledger, "markdown-it");
    expect(q.text).toContain("Add the dependency markdown-it to this project?");
    const again = () => p.ledger.askQuestion({ ...input, text: "Add the dependency markdown-it? A different reason." });
    expect(again().id).toBe(q.id);
    const other = askAbout(p.ledger, "markdown-it-emoji");
    expect(other.id).not.toBe(q.id);
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    expect(again).toThrow(/already settled/);
    expect(p.ready().ok).toBe(true);
  });

  it("an npm approval never approves a similarly named Python dependency", async () => {
    const p = await planned("- pypi:parser_lib");
    p.ledger.answerQuestion(askAbout(p.ledger, "parser-lib").id, "Approve", OWNER);
    expect(p.ready().reason).toContain("--about dependency:pypi:parser_lib");
    p.ledger.answerQuestion(askAbout(p.ledger, "pypi:parser.lib").id, "Approve", OWNER);
    expect(p.ready().ok).toBe(true);
  });

  it("keeps each registry's decision separate at planning and in the manifests", async () => {
    const p = await planned("- cargo:regex ^1\n- go:github.com/Azure/azure-sdk-for-go/sdk/azcore ^1");
    const go = "go:github.com/Azure/azure-sdk-for-go/sdk/azcore";
    const approve = (name: string) => p.ledger.answerQuestion(askAbout(p.ledger, name).id, "Approve", OWNER);
    approve("regex");
    expect(p.ready().reason).toContain("--about dependency:cargo:regex");
    const b = await stream(p.repo, p.ledger, "B1", "b");
    await b.commit({ "Cargo.toml": '[dependencies]\nregex = "1"', "go.mod": `module example.org/parser\nrequire ${go.slice(3)} v1.0.0` });
    const done = () => checkMove(p.ctx, p.ledger.getTask("B1")!, "done");
    expect(done().reason).toContain("--about dependency:cargo:regex");
    approve("cargo:regex");
    expect(p.ready().reason).toContain("--about dependency:" + go);
    expect(done().reason).toContain("--about dependency:" + go);
    approve(go);
    expect(p.ready().ok).toBe(true);
    expect(done().ok).toBe(true);
  });

  it("one parser approval at planning covers Python spellings in the manifest, never a different npm name", async () => {
    const p = await planned("- pypi:Markdown_It.Py >=3");
    expect(p.ready().reason).toContain("--about dependency:pypi:Markdown_It.Py");
    const q = askAbout(p.ledger, "pypi:Markdown_It.Py");
    expect(q.text).toContain("pypi:markdown-it-py");
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    expect(() => askAbout(p.ledger, "pypi:markdown-it-py")).toThrow(/already settled/);
    expect(p.ready().ok).toBe(true);
    const b = await stream(p.repo, p.ledger, "B1", "b");
    await b.commit({ "requirements.txt": "markdown_it_py>=3" });
    expect(checkMove(p.ctx, p.ledger.getTask("B1")!, "done").ok).toBe(true);
    expect(p.ledger.listQuestions()).toHaveLength(1);
    const c = await stream(p.repo, p.ledger, "C1", "c");
    await c.commit({ "package.json": PKG({ "markdown-it-py": "^3" }) });
    expect(checkMove(p.ctx, p.ledger.getTask("C1")!, "done").reason).toContain("--about dependency:markdown-it-py");
  });

  it("holds a task whose plan names an unapproved package until the owner answers yes", async () => {
    const p = await planned("- markdown-it ^14, MIT, maintained: CommonMark parsing");
    expect(p.ready()).toMatchObject({ ok: false, gate: "dependency", reason: expect.stringContaining("--about dependency:markdown-it") });
    const q = askAbout(p.ledger, "markdown-it");
    expect(p.ready()).toMatchObject({ ok: false, gate: "dependency", reason: expect.stringContaining(`question #${q.id} is waiting`) });
    p.ledger.answerQuestion(q.id, "Approve", OWNER);
    expect(p.ready()).toMatchObject({ ok: true });
  });

  it("a warning about absent completion criteria still holds the plan for package approval", async () => {
    const p = await planned("- markdown-it ^14");
    writeFileSync(path.join(p.repo, ".orchid", "plans", "T1.md"), PLAN("- markdown-it ^14").replace("- Markdown parses", ""));
    expect(p.ready()).toMatchObject({ ok: false, gate: "dependency" });
    p.ledger.answerQuestion(askAbout(p.ledger, "markdown-it").id, "Approve", OWNER);
    expect(p.ready()).toMatchObject({ ok: false, gate: "plan" });
  });

  it("readies one whose plan adds no dependency, or one the owner already approved", async () => {
    const p = await planned("None");
    expect(p.ready()).toMatchObject({ ok: true });
    p.ledger.updateTask("T1", { status: "planned" });
    writeFileSync(path.join(p.repo, ".orchid", "plans", "T1.md"), PLAN("- markdown-it ^14"));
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
  it("compares actual npm and Cargo alias targets when the target or version changes", () => {
    for (const [file, format] of [
      ["package.json", (target: string, version: string) => PKG({ parser: `npm:${target}@${version}` })],
      ["Cargo.toml", (target: string, version: string) => `[dependencies]\nparser = { package = "${target}", version = "${version}" }`],
      ["Cargo.toml", (target: string, version: string) => `[dependencies.parser]\nversion = "${version}"\npackage = "${target}"`],
    ] as const) {
      expect(manifestNames(file, format("old-lib", "1"))).toEqual(["old-lib"]);
      expect(manifestNames(file, format("old-lib", "2"))).toEqual(["old-lib"]);
      expect(manifestNames(file, format("new-lib", "2"))).toEqual(["new-lib"]);
    }
    expect(manifestNames("package.json", PKG({ parser: "npm:@scope/parser@^1" }))).toEqual(["@scope/parser"]);
  });

  it("keeps reading after Python extras, ignores inline group references and quoted group keys", () => {
    const manifest = [
      "[project]", "dependencies = [", '  "requests[socks]", # ]', '  "click",', "]",
      "[dependency-groups]", '"dev" = [{include-group = "test"}, "pytest"]',
    ].join("\n");
    expect(manifestNames("pyproject.toml", manifest)).toEqual(["requests", "click", "pytest"]);
    expect(manifestNames("pyproject.toml", manifest.replace('"requests[socks]",', ""))).toEqual(["click", "pytest"]);
  });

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
