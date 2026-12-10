import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { releaseDocProblems } from "../../src/cli/release.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { blockingDocFindings, checkGenerated, checkSizes, docAreas, docFiles, docsConfig, markVerified, mergeBase, regenerate, sizeReport, staleDocs, touchedWithoutDocs } from "../../src/docs/docs.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { dropObject, FakeSessionProbe, git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}
const commit = (repo: string, msg = "chore: x") => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
};

function repoWithDocs() {
  const repo = tempRepo();
  write(repo, "docs/parser.md", "<!-- orchid:covers src/parser/** -->\n# Parser\n\nHow it parses.\n");
  write(repo, "README.md", "# App\n\nSee [the parser](docs/parser.md).\n");
  write(repo, "src/parser/index.ts", "export const a = 1;\n");
  commit(repo);
  return repo;
}

describe("doc staleness", () => {
  it("flags a branch that changed covered code without its doc, unless a trailer says why", () => {
    const repo = repoWithDocs();
    const config = docsConfig(undefined);
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/parser/index.ts", "export const a = 2;\n");
    write(repo, "src/parser/index.test.ts", "test\n");
    commit(repo);
    const areas = docAreas(repo, config);
    expect(areas).toEqual([{ name: "docs/parser.md", code: ["src/parser/**"], docs: ["docs/parser.md"] }]);
    expect(touchedWithoutDocs(repo, areas, "main")[0]!.message).toContain("src/parser/index.ts");
    // An empty commit's trailer covers no files, so it can't excuse the branch (#78).
    git(repo, "commit", "-q", "--allow-empty", "-m", "chore: y\n\nDocs: unaffected — internal rename");
    expect(touchedWithoutDocs(repo, areas, "main")[0]!.message).toContain("src/parser/index.ts");
  });

  it("says so when git can't list what the branch changed, rather than finding nothing (#293)", () => {
    const repo = repoWithDocs();
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/parser/index.ts", "export const a = 2;\n");
    commit(repo);
    const areas = docAreas(repo, docsConfig(undefined));
    dropObject(repo, "main^{tree}");
    expect(touchedWithoutDocs(repo, areas, "main")).toEqual([
      { check: "touched", advice: true, file: "docs/parser.md", message: expect.stringMatching(/^Orchid can't tell whether code changed without its docs: git could not list the files this branch changes since [0-9a-f]{7}\.$/) },
    ]);
  });

  it("says so when git can't read the branch's commits, rather than reading every file as excused (#308)", () => {
    const repo = repoWithDocs();
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/parser/index.ts", "export const a = 2;\n");
    commit(repo);
    write(repo, "other.txt", "x\n");
    commit(repo);
    const areas = docAreas(repo, docsConfig(undefined));
    expect(touchedWithoutDocs(repo, areas, "main")[0]!.message).toContain("src/parser/index.ts");
    // A middle commit's tree is gone: the diff of the ends still works, but \`git log --name-only\` fails.
    dropObject(repo, "HEAD~1^{tree}");
    expect(touchedWithoutDocs(repo, areas, "main")).toEqual([
      { check: "touched", advice: true, file: "docs/parser.md", message: expect.stringMatching(/^Orchid can't tell whether code changed without its docs: git could not read the commits this branch made since [0-9a-f]{7}\.$/) },
    ]);
  });

  it("a trailer excuses only the files its own commit changed (#78)", () => {
    const repo = repoWithDocs();
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/parser/rename.ts", "export const b = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "refactor: rename\n\nDocs: unaffected — internal rename");
    const areas = docAreas(repo, docsConfig(undefined));
    expect(touchedWithoutDocs(repo, areas, "main")).toEqual([]);
    write(repo, "src/parser/index.ts", "export const a = 3;\n");
    commit(repo);
    const found = touchedWithoutDocs(repo, areas, "main");
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("src/parser/index.ts");
    expect(found[0]!.message).not.toContain("rename.ts");
  });

  it("the base prefers the remote default branch over a stale local copy", () => {
    const repo = repoWithDocs();
    const stale = git(repo, "rev-parse", "HEAD").trim();
    write(repo, "src/parser/index.ts", "export const a = 5;\n");
    commit(repo);
    const fresh = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "update-ref", "refs/remotes/origin/main", fresh);
    git(repo, "checkout", "-q", "-b", "feat/y", fresh);
    git(repo, "branch", "-f", "main", stale);
    expect(mergeBase(repo, "main")).toEqual({ ok: true, out: fresh });
  });

  it("a doc goes stale after enough commits to its code, and verifying it resets the count", () => {
    const repo = repoWithDocs();
    const config = docsConfig({ staleAfterCommits: 3 });
    for (let i = 0; i < 3; i++) {
      write(repo, "src/parser/index.ts", `export const a = ${i + 10};\n`);
      commit(repo);
    }
    const areas = docAreas(repo, config);
    expect(staleDocs(repo, areas, config)).toMatchObject([{ file: "docs/parser.md", commits: 3 }]);
    markVerified(repo, "docs/parser.md", "2999-01-01");
    expect(readFileSync(path.join(repo, "docs/parser.md"), "utf8")).toContain("<!-- orchid:verified 2999-01-01 -->");
    expect(staleDocs(repo, areas, config)).toEqual([]);
  });

  it("regenerates generated sections and reports out-of-date ones", () => {
    const repo = repoWithDocs();
    write(repo, "docs/parser.md", "# Parser\n\n<!-- orchid:generated list -->\nold\n<!-- /orchid:generated -->\n");
    commit(repo);
    const config = docsConfig(undefined);
    const gens = { list: () => "- a\n- b" };
    expect(checkGenerated(repo, config, gens)).toMatchObject([{ file: "docs/parser.md", line: 3 }]);
    expect(regenerate(repo, config, gens)).toEqual(["docs/parser.md"]);
    expect(checkGenerated(repo, config, gens)).toEqual([]);
    expect(checkGenerated(repo, config, {})[0]!.message).toContain('no generator named "list"');
  });

  it("sizes by structure: hubs that grow, docs that grew by a quarter, optional caps", () => {
    const repo = repoWithDocs();
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "README.md", "# App\n\nSee [the parser](docs/parser.md).\n" + "more\n".repeat(30));
    write(repo, "docs/parser.md", "# Parser\n" + "detail\n".repeat(30));
    commit(repo);
    const found = checkSizes(repo, docsConfig(undefined), "main");
    expect(found.find((f) => f.file === "README.md")!.message).toContain("It is a hub");
    expect(found.find((f) => f.file === "docs/parser.md")!.message).toContain("Split it by topic");
    expect(checkSizes(repo, docsConfig({ growth: 100, maxLines: { "docs/**": 10 } }), "main")).toMatchObject([{ file: "docs/parser.md", message: expect.stringContaining("cap of 10") }]);
    const report = sizeReport(repo, docsConfig(undefined), [], "main");
    expect(report).toContain("| README.md | 33 | 3 | +30 | largest, grew >25%, hub | - |");
    expect(report).toContain("largest");
  });
});

describe("docs in the workflow", () => {
  it("nudges a worker once per area before it edits covered code", () => {
    const repo = repoWithDocs();
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const ctx = { project, config: DEFAULT_CONFIG, env: { ORCHID_ROLE: "worker" } };
    const edit = (agent: string) => preToolUse({ tool_name: "Edit", agent_id: agent, tool_input: { file_path: path.join(repo, "src/parser/index.ts"), old_string: "1", new_string: "2" } } as never, ctx);
    const first = edit("a1");
    expect(first.stdout).toContain("docs/parser.md");
    expect(edit("a1").stdout ?? "").not.toContain("docs/parser.md");
    expect(edit("a2").stdout).toContain("docs/parser.md");
    project.close();
  });

  it("the done gate warns when covered code changed without its doc", async () => {
    const repo = repoWithDocs();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement: "block", gates: { selfcheck: "off" } }));
    commit(repo);
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    project.ledger.addTask({ id: "T1", title: "x", status: "verifying" });
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/parser/index.ts", "export const a = 3;\n");
    commit(repo);
    const err: string[] = [];
    const env = testEnv({ ORCHID_JOBS_DB: path.join(tempDir(), "jobs.db") });
    const cli = (...a: string[]) => runCli(a, { cwd: repo, env, out: () => undefined, err: (s) => err.push(s), echoRuns: false });
    await runPassed(cli("run", "test", "--task", "T1", "--", "true"), err);
    expect(await cli("task", "done", "T1")).toBe(0);
    expect(err.join("\n")).toMatch(/Warning.*none of its docs/);
    project.close();
  });

  it("Orchid's own docs pass the check", async () => {
    const out: string[] = [];
    const code = await runCli(["docs", "check", "--strict"], { cwd: process.cwd(), env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    expect(out[0]).toBe("Docs: nothing broken.");
    expect(code).toBe(0);
  });

  it("only correctness fails --strict: advice prints and exits 0, a broken link exits 1 (#140)", async () => {
    const repo = repoWithDocs();
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/parser/index.ts", "export const a = 9;\n");
    write(repo, "docs/parser.md", "<!-- orchid:covers src/parser/** -->\n<!-- orchid:description How it parses. -->\n# Parser\n\nHow it parses.\n" + "detail\n".repeat(30));
    write(repo, "docs/orphan.md", "<!-- orchid:description Nobody links here. -->\n# Orphan\n");
    commit(repo);
    const run = async () => {
      const out: string[] = [];
      const code = await runCli(["docs", "check", "--strict"], { cwd: repo, env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
      return { code, text: out.join("\n") };
    };
    const advised = await run();
    expect(advised.text).toContain("Docs: nothing broken.");
    expect(advised.text).toMatch(/Advice \(never fails the check\):[\s\S]*docs\/parser\.md: grew/);
    expect(advised.text).toMatch(/Advice \(never fails the check\):[\s\S]*docs\/orphan\.md: no hub links/);
    expect(advised.code).toBe(0);
    write(repo, "README.md", "# App\n\nSee [the parser](docs/parser.md) and [gone](docs/gone.md).\n");
    commit(repo);
    const broken = await run();
    expect(broken.text.split("\n")[0]).toContain("docs/gone.md");
    expect(broken.code).toBe(1);
  });

  it("several decisions in one file still fail --strict: one decision per file (#140)", async () => {
    const repo = repoWithDocs();
    write(repo, "docs/decisions/2026-01-01-two.md", "---\ndescription: Two at once.\ntopic: two\nstatus: active\n---\n## 2026-01-01: One\n\nx\n\n## 2026-01-02: Two\n\ny\n");
    commit(repo);
    const out: string[] = [];
    const code = await runCli(["docs", "check", "--strict"], { cwd: repo, env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    expect(out[0]).toMatch(/2 decisions in one file/);
    expect(code).toBe(1);
  });

  it("a project's own docs.maxLines cap still fails, as it chose (#140)", () => {
    const repo = repoWithDocs();
    write(repo, "docs/parser.md", "# Parser\n" + "detail\n".repeat(30));
    commit(repo);
    const found = checkSizes(repo, docsConfig({ maxLines: { "docs/**": 10 } }), "main");
    expect(blockingDocFindings(found)).toMatchObject([{ file: "docs/parser.md", message: expect.stringContaining("cap of 10") }]);
  });

  it("a plan proposing a command, script or key that doesn't exist yet is advice; a tracked doc with one still fails (#154)", async () => {
    const repo = repoWithDocs();
    write(repo, ".gitignore", ".orchid/\n");
    write(repo, "package.json", JSON.stringify({ name: "x", scripts: { test: "vitest" } }));
    write(repo, "docs/parser.md", "<!-- orchid:description How it parses. -->\n# Parser\n");
    commit(repo);
    write(repo, ".orchid/plans/self-supervise.md", "# Plan\n\nAdd `orchid some-new-command` and `npm run build`.\n\n```sh\norchid some-new-command --now\n```\n");
    write(repo, ".orchid/streams/s1/NOTES.md", "# Notes\n\nBefore, `npm run build` made dist/.\n");
    const run = async () => {
      const out: string[] = [];
      const code = await runCli(["docs", "check", "--strict"], { cwd: repo, env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
      return { code, text: out.join("\n") };
    };
    const plans = await run();
    expect(plans.text).toContain("Docs: nothing broken.");
    expect(plans.text).toMatch(/Advice \(never fails the check\):[\s\S]*\.orchid\/plans\/self-supervise\.md:3: unknown command `orchid some-new-command`/);
    expect(plans.text).toMatch(/\.orchid\/streams\/s1\/NOTES\.md:3: unknown npm script `build`/);
    expect(plans.code).toBe(0);
    write(repo, "docs/parser.md", "<!-- orchid:description How it parses. -->\n# Parser\n\nRun `orchid some-new-command`.\n");
    commit(repo);
    const tracked = await run();
    expect(tracked.text.split("\n")[0]).toBe("docs/parser.md:4: unknown command `orchid some-new-command`");
    expect(tracked.code).toBe(1);
  });

  it("the release's docs check ignores untracked agent state under .orchid/ (#154)", () => {
    const repo = repoWithDocs();
    write(repo, ".gitignore", ".orchid/\n");
    write(repo, "docs/parser.md", "<!-- orchid:description How it parses. -->\n# Parser\n");
    commit(repo);
    write(repo, ".orchid/plans/GH-22.md", "# Plan\n\nSet `orchid nothing-here`, see [gone](../../docs/gone.md).\n");
    write(repo, ".orchid/streams/s1/NOTES.md", "# Notes\n\n<!-- orchid:generated nope -->\nx\n<!-- /orchid:generated -->\n");
    const program = new Command();
    program.command("docs");
    expect(releaseDocProblems(program, repo, DEFAULT_CONFIG)).toEqual([]);
    write(repo, "README.md", "# App\n\nSee [gone](docs/gone.md).\n");
    commit(repo);
    expect(releaseDocProblems(program, repo, DEFAULT_CONFIG)).toMatchObject([{ file: "README.md", message: "broken link: docs/gone.md" }]);
  });

  it("a tracked file never becomes advice, even under a docs.notes glob (#154)", async () => {
    const repo = repoWithDocs();
    write(repo, "orchid.config.json", JSON.stringify({ docs: { notes: ["docs/**"] } }));
    write(repo, "docs/x.md", "<!-- orchid:description X. -->\n# X\n\nRun `orchid some-new-command`.\n");
    write(repo, "docs/parser.md", "<!-- orchid:description How it parses. -->\n# Parser\n\nSee [x](x.md).\n");
    commit(repo);
    const out: string[] = [];
    const code = await runCli(["docs", "check", "--strict"], { cwd: repo, env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    expect(out[0]).toBe("docs/x.md:4: unknown command `orchid some-new-command`");
    expect(code).toBe(1);
  });
});

describe("which paths are docs", () => {
  it("counts only regular files as docs: a folder named like a doc is not one, and reading the docs never fails on it (#339, #452)", () => {
    const r = tempRepo();
    mkdirSync(path.join(r, "docs"), { recursive: true });
    writeFileSync(path.join(r, "docs", "a.md"), "<!-- orchid:covers src/a/** -->\n# A\n");
    writeFileSync(path.join(r, "docs", "gone.md"), "# Gone\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "docs");
    // A tracked doc replaced by a folder, and Orchid's own note, handoff and plan candidates as folders.
    rmSync(path.join(r, "docs", "gone.md"));
    for (const d of ["docs/gone.md", ".orchid/streams/s1/NOTES.md", ".orchid/streams/s1/HANDOFF.md", ".orchid/plans/P1.md"]) mkdirSync(path.join(r, d), { recursive: true });
    const scan = ["docs/**", ".orchid/**"];
    expect(docFiles(r, scan)).toEqual(["docs/a.md"]);
    expect(docAreas(r, { ...DEFAULT_CONFIG.docs, map: [], scan }).map((a) => a.name)).toEqual(["docs/a.md"]);
  });
});
