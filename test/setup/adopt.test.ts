import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { CONFIG_FILE, DEFAULT_CONFIG, laneMinimum, loadConfig } from "../../src/config.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { adoptPlan, applyAdopt, draftConfig, draftRoadmap, parseRemote, releaseFor, surveyProject, writeAdoptDrafts, type ProjectSurvey } from "../../src/setup/adopt.js";
import { git, tempRepo } from "../helpers.js";

function write(repo: string, file: string, data: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), data);
}

function existing() {
  const repo = tempRepo();
  write(repo, "README.md", "# Widgets\n\n[![ci](x)](y)\n\nWidgets turns gadgets into widgets.\n");
  write(repo, "package.json", JSON.stringify({ name: "widgets", version: "1.2.0", scripts: { test: "vitest run" } }));
  write(repo, "src/parser/a.ts", "export {};\n");
  write(repo, "src/parser/b.ts", "export {};\n");
  write(repo, "src/parser/b.test.ts", "export {};\n");
  write(repo, "src/ui/view.tsx", "export {};\n");
  write(repo, "src/empty/notes.txt", "no code\n");
  write(repo, "docs/parser.md", "# Parser\n");
  write(repo, "docs/guide/start.md", "# Start\n");
  write(repo, ".github/workflows/ci.yml", "on: push\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: widgets");
  git(repo, "tag", "v1.1.0");
  git(repo, "tag", "v1.2.0");
  git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
  return repo;
}

const base: ProjectSurvey = { name: "x", template: "default", areas: [], docs: [], ci: [], tags: [], commits: 1, milestones: [], hotspots: [] };

describe("orchid adopt", () => {
  it("parses https and ssh remotes", () => {
    expect(parseRemote("https://github.com/acme/widgets.git")).toMatchObject({ host: "github.com", repo: "acme/widgets" });
    expect(parseRemote("git@gitlab.com:group/sub/proj.git")).toMatchObject({ host: "gitlab.com", repo: "group/sub/proj" });
    expect(parseRemote("ssh://git@codeberg.org:2222/me/thing")).toMatchObject({ host: "codeberg.org", repo: "me/thing" });
    expect(parseRemote("not a url")).toBeUndefined();
  });

  it("surveys the layout, docs, tests, CI, tags and remote", () => {
    const s = surveyProject(existing());
    expect(s.name).toBe("Widgets");
    expect(s.description).toBe("Widgets turns gadgets into widgets.");
    expect(s.template).toBe("node");
    expect(s.areas).toEqual([
      { name: "parser", path: "src/parser/", files: 2 },
      { name: "ui", path: "src/ui/", files: 1 },
    ]);
    expect(s.docs).toEqual(["docs/guide/start.md", "docs/parser.md"]);
    expect(s.testCommand).toBe("npm test");
    expect(s.ci).toEqual([".github/workflows/ci.yml"]);
    expect(s.tags).toEqual(["v1.1.0", "v1.2.0"]);
    expect(s.fileVersion).toBe("1.2.0");
    expect(s.remote).toMatchObject({ host: "github.com", repo: "acme/widgets" });
    expect(s.commits).toBe(2);
    expect(s.openIssues).toBeUndefined();
  });

  it("picks the release preset from the tags the project already has", () => {
    expect(releaseFor(base).preset).toBe("semver");
    expect(releaseFor({ ...base, tags: ["v1.0.0"], fileVersion: "1.0.0" })).toMatchObject({ preset: "semver" });
    expect(releaseFor({ ...base, tags: ["v1.0.0"] })).toMatchObject({ preset: "tags-only" });
    expect(releaseFor({ ...base, tags: ["release-2.0.0"], fileVersion: "2.0.0" })).toMatchObject({ preset: "semver", tagPrefix: "release-" });
    expect(releaseFor({ ...base, tags: ["2026.11.3"] })).toMatchObject({ preset: "calver" });
    expect(releaseFor({ ...base, tags: ["alpha"] }).reason).toMatch(/not semver or calver/);
  });

  it("drafts a warn-mode config with the issue sync on dry run, and a roadmap with no phases: milestones are input, not goals (#97)", () => {
    const s = { ...surveyProject(existing()), milestones: [{ title: "M1", open: 3 }] };
    expect(draftConfig(s)).toMatchObject({ enforcement: "warn", maxStreams: laneMinimum(DEFAULT_CONFIG.lanes), github: { repo: "acme/widgets", dryRun: true }, release: { enabled: false, preset: "semver", checks: ["npm test"] } });
    expect((draftConfig(s).standards as string[])).not.toContain("versioning");
    expect(draftConfig({ ...s, remote: { host: "gitlab.com", repo: "a/b", url: "" } })).toMatchObject({ github: { repo: "a/b", dryRun: true } });
    expect(draftConfig({ ...s, remote: { host: "git.example.com", repo: "a/b", url: "" } })).not.toHaveProperty("github");
    const roadmap = draftRoadmap(s);
    expect(roadmap).not.toMatch(/^##/m);
    expect(roadmap).not.toContain("M1");
    const plan = adoptPlan(s);
    expect(plan).toContain("## Found in the repo, offered as input");
    expect(plan).toContain('- Open milestone "M1" (3 open issue(s)).');
  });

  it("AC4: drafts the worktree setup from the lockfile, and loadConfig accepts every draft", () => {
    const lockfiles: [string | undefined, string[] | undefined][] = [
      ["package-lock.json", ["npm ci"]],
      ["pnpm-lock.yaml", ["pnpm install --frozen-lockfile"]],
      ["yarn.lock", ["yarn install --frozen-lockfile"]],
      [undefined, undefined],
    ];
    for (const [lockfile, expected] of lockfiles) {
      const repo = existing();
      if (lockfile) write(repo, lockfile, "{}\n");
      const draft = draftConfig(surveyProject(repo));
      expect(draft.worktreeSetup, lockfile ?? "no lockfile").toEqual(expected);
      writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(draft, null, 2) + "\n");
      expect(loadConfig(repo).worktreeSetup, lockfile ?? "no lockfile").toEqual(expected ?? []);
    }
  });

  it("drafts only configs that loadConfig accepts, with or without a remote or a test command", () => {
    const remotes: ProjectSurvey["remote"][] = [undefined, { host: "github.com", repo: "a/b", url: "" }, { host: "gitlab.com", repo: "g/s/p", url: "" }, { host: "git.example.com", repo: "a/b", url: "" }];
    const tagSets = [[], ["v1.0.0"], ["release-2.0.0"], ["2026.11.3"], ["alpha"]];
    // One repository, its config written afresh for each draft: 60 repositories made this test slow
    // enough to time out on a loaded machine, and none of the drafts needs its own.
    const repo = tempRepo();
    for (const remote of remotes) {
      for (const testCommand of [undefined, "npm test", "pytest"]) {
        for (const tags of tagSets) {
          const draft = draftConfig({ ...base, remote, testCommand, tags });
          writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(draft, null, 2) + "\n");
          const what = JSON.stringify({ remote: remote?.host, testCommand, tags });
          expect(() => loadConfig(repo), what).not.toThrow();
          expect(loadConfig(repo).maxStreams, what).toBeGreaterThanOrEqual(laneMinimum(loadConfig(repo).lanes));
        }
      }
    }
  });

  it("writes drafts for review, and applies them without overwriting the owner's files", () => {
    const repo = existing();
    const r = writeAdoptDrafts(repo, surveyProject(repo));
    expect(r.written.sort()).toEqual([".orchid/adopt/PLAN.md", ".orchid/adopt/ROADMAP.md", ".orchid/adopt/docs/doc-map.json", ".orchid/adopt/docs/principles.md", ".orchid/adopt/orchid.config.json"]);
    expect(readFileSync(path.join(repo, ".orchid/adopt/PLAN.md"), "utf8")).toMatch(/Versioning: off\.\*\*.*The preset is ready: `semver`, because your tags are semver \(v1\.2\.0\)/);
    expect(JSON.parse(readFileSync(path.join(repo, ".orchid/adopt/docs/doc-map.json"), "utf8"))).toEqual({ areas: [{ name: "parser", code: ["src/parser/**"], docs: ["docs/parser.md"] }] });

    write(repo, "ROADMAP.md", "# Mine\n");
    const applied = applyAdopt(repo);
    expect(applied.copied.sort()).toEqual(["docs/doc-map.json", "docs/principles.md", "orchid.config.json"]);
    expect(applied.kept).toEqual(["ROADMAP.md"]);
    expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toBe("# Mine\n");
    expect(loadConfig(repo)).toMatchObject({ enforcement: "warn", github: { repo: "acme/widgets", dryRun: true } });
    expect(() => applyAdopt(tempRepo())).toThrow(/Run `orchid adopt` first/);
  });

  it.each([true, false])("explains why the roadmap draft stayed put, with answers applied first = %s (#557)", async (answers) => {
    const cwd = tempRepo();
    const lines: string[] = [];
    const run = (...args: string[]) => runCli(args, { cwd, env: {}, out: t => lines.push(t), err: t => lines.push(t) });
    if (!answers) write(cwd, "ROADMAP.md", "# Keep my roadmap\n");
    expect(await run("adopt")).toBe(0);
    if (answers) {
      for (const [i, text] of ["Count widgets.", "Count CSV rows.", "No cloud."].entries()) {
        expect(await run("question", "answer", String(i + 1), text)).toBe(0);
      }
      expect(await run("plan", "apply")).toBe(0);
    }
    const roadmap = () => readFileSync(path.join(cwd, "ROADMAP.md"), "utf8");
    const before = roadmap();
    expect(before).toContain(answers ? "Count widgets." : "Keep my roadmap");
    lines.length = 0;
    expect(await run("adopt", "--apply")).toBe(0);
    expect(roadmap()).toBe(before);
    expect(lines.join("\n")).toContain(answers ? "Orchid uses for your answers" : "Kept the existing ROADMAP.md");
    expect(lines.join("\n")).toContain(".orchid/adopt/ROADMAP.md");
    expect(existsSync(path.join(cwd, ".orchid/adopt/ROADMAP.md"))).toBe(true);
  });

  it("runs from the command line, reading GitHub milestones through the issue source", async () => {
    const repo = existing();
    const issues = new FakeIssueSource();
    issues.milestones.push({ number: 1, title: "Beta", state: "open" }, { number: 2, title: "Alpha", state: "closed" });
    const out: string[] = [];
    const deps = { cwd: repo, env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s), issues, echoRuns: false };
    expect(await runCli(["adopt"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/Read Widgets: 2 area\(s\), 2 doc\(s\), 2 release tag\(s\), 1 open milestone\(s\)/);
    expect(readFileSync(path.join(repo, ".orchid/adopt/ROADMAP.md"), "utf8")).not.toContain("Beta");
    expect(readFileSync(path.join(repo, ".orchid/adopt/PLAN.md"), "utf8")).toContain('- Open milestone "Beta".');
    // Adopt asks the owner first (#97): the purpose, the next release and what is out of scope.
    expect(out.join("\n")).toMatch(/Asked you 3 questions \(#1, #2, #3\): the purpose, what the next release should do, and what is out of scope\./);
    expect(existsSync(path.join(repo, "orchid.config.json"))).toBe(false);

    expect(await runCli(["adopt", "--apply"], { ...deps, env: { ORCHID_ROLE: "stream" } })).not.toBe(0);
    expect(await runCli(["adopt", "--apply"], deps)).toBe(0);
    expect(existsSync(path.join(repo, "orchid.config.json"))).toBe(true);
    expect(out.join("\n")).toContain("Applied: orchid.config.json, ROADMAP.md, docs/doc-map.json, docs/principles.md.");
    // The applied config is the one every later command loads: it must pass validation.
    expect(() => loadConfig(repo)).not.toThrow();
  });

  it("suggests a foundation task for a large file that changes often and has no tests, with a Done when that names no line count (#139)", () => {
    const repo = existing();
    for (let k = 0; k < 5; k++) {
      write(repo, "src/parser/huge.ts", Array.from({ length: 1200 }, (_, i) => `export const v${i} = ${i} * 2 + ${k};`).join("\n"));
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", `feat: huge ${k}`);
    }
    write(repo, "src/ui/view.test.ts", "export {};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "test: view");
    const s = surveyProject(repo);
    expect(s.hotspots).toEqual([expect.objectContaining({ file: "src/parser/huge.ts", lines: 1200, tested: false })]);
    expect(s.hotspots[0]!.why[0]).toBe("1200 lines (801-1,500: examine responsibility boundaries when modifying)");
    expect(draftRoadmap(s)).not.toContain("Foundation");
    const roadmap = adoptPlan(s);
    expect(roadmap).toContain("### Foundations");
    expect(roadmap.indexOf("### Characterization tests: src/parser/huge.ts")).toBeLessThan(roadmap.indexOf("### Foundation: Split src/parser/huge.ts"));
    expect(roadmap).toContain("Depends on the characterization tests for src/parser/huge.ts.");
    const split = roadmap.slice(roadmap.indexOf("### Foundation: Split src/parser/huge.ts"));
    const doneWhen = split.split("\n").find((l) => l.startsWith("Done when:"))!;
    expect(doneWhen).toContain("review judges");
    expect(doneWhen).not.toMatch(/\d/);
  });

  it("drafts no task for a large file that is cohesive, rarely changed and tested: size alone is not a defect (#139)", () => {
    const repo = existing();
    write(repo, "src/parser/table.ts", Array.from({ length: 1200 }, (_, i) => `export const v${i} = ${i} * 2 + 1;`).join("\n"));
    write(repo, "test/parser/table.test.ts", 'import { v0 } from "../../src/parser/table.js";\n');
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feat: table");
    const s = surveyProject(repo);
    expect(s.hotspots).toEqual([]);
    expect(adoptPlan(s)).not.toContain("#### Foundation:");
    expect(adoptPlan(s)).toContain("Size alone is not a reason for a task.");
  });

  it("counts a file as tested when a test imports it, directly or through a re-export, whatever the test is named", () => {
    const repo = existing();
    // Over 3,000 lines: size alone puts a file on the list, so tested-ness shows for each.
    const big = (p: string) => Array.from({ length: 3100 }, (_, i) => `export const ${p}${i} = ${i} * 2 + 1;`).join("\n");
    write(repo, "src/cli/app.ts", big("a"));
    write(repo, "src/hooks/handlers.ts", big("h"));
    write(repo, "src/hooks/index.ts", 'export * from "./handlers.js";\n');
    write(repo, "src/lonely.ts", big("l"));
    write(repo, "test/cli/cli.test.ts", 'import { a0 } from "../../src/cli/app.js";\n');
    write(repo, "test/hooks/hooks.test.ts", 'import { h0 } from "../../src/hooks/index.js";\n');
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feat: more");
    const tested = Object.fromEntries(surveyProject(repo).hotspots.map((h) => [h.file, h.tested]));
    expect(tested).toEqual({ "src/cli/app.ts": true, "src/hooks/handlers.ts": true, "src/lonely.ts": false });
  });
});
