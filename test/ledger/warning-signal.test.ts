import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enforceFindings, runChecks } from "../../src/checks/checks.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { reviewGates } from "../../src/ledger/review.js";
import { openWarnings } from "../../src/ledger/warnings.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

const write = (repo: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};
const commit = (repo: string) => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: x");
};
const block = (name: string) =>
  Array.from({ length: 10 }, (_, i) => `  const ${name}${i} = input.slice(${i}).split(",").map((x) => x.trim()).join("${name}");`).join("\n") + "\n";

/**
 * A replay of the first real run's pattern: a branch that re-indents code that was already
 * duplicated on main, adds one real copy, has its checks run again and again, then fixes the copy.
 * Before this change: 2 findings per run (the old duplication too), a would-block event per
 * finding per run (6), 2 warnings, both still open after the fix. Now: 1, 1, 1, and none.
 */
describe("warnings carry signal", () => {
  it("flags only duplication the branch adds, once, and drops it when fixed", () => {
    const repo = tempRepo();
    write(repo, "src/a.ts", `export function a(input: string) {\n${block("old")}  return 1;\n}\n`);
    write(repo, "src/b.ts", `export function b(input: string) {\n${block("old")}  return 2;\n}\n`);
    write(repo, "src/c.ts", `export function c(input: string) {\n${block("new")}  return 3;\n}\n`);
    commit(repo);
    git(repo, "checkout", "-q", "-b", "feat/t");
    // Pre-existing duplication, re-indented: every line of it shows as added.
    write(repo, "src/a.ts", `export function a(input: string) {\n  if (input) {\n${block("old").replace(/^/gm, "  ")}  }\n  return 1;\n}\n`);
    // A real new copy.
    write(repo, "src/d.ts", `export function d(input: string) {\n${block("new")}  return 4;\n}\n`);
    commit(repo);

    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const { ledger } = project;
    const task = ledger.addTask({ id: "T", title: "t" });
    const config = { ...DEFAULT_CONFIG };
    for (let i = 0; i < 3; i++) {
      const r = runChecks(repo, config, []);
      expect(r.findings.filter((f) => f.gate === "duplicates").map((f) => f.file)).toEqual(["src/d.ts"]);
      enforceFindings(ledger, config, r.findings, "agent", "T");
      reviewGates(ledger, config, task, repo, git(repo, "rev-parse", "HEAD"));
    }
    const count = (kind: string) => ledger.listEvents({ kind, limit: 10_000 }).length;
    expect(count("gate.would_block")).toBe(1);
    expect(count("warning.raised")).toBe(1);
    expect(openWarnings(ledger, "T").map((w) => [w.rule, w.file])).toEqual([["modularity", "src/d.ts"]]);

    // The fix lands on a new head: the warning is resolved, not left for a reason.
    write(repo, "src/d.ts", `import { c } from "./c.js";\nexport const d = (input: string) => c(input) + 1;\n`);
    commit(repo);
    reviewGates(ledger, config, task, repo, git(repo, "rev-parse", "HEAD"));
    expect(openWarnings(ledger, "T")).toEqual([]);
    expect(count("warning.resolved")).toBe(1);
    project.close();
  });
});
