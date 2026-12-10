import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { commentFindings, commentProblem } from "../../src/maintenance/comments.js";
import { modularityFindings } from "../../src/maintenance/modularity.js";
import { FakeSessionProbe, git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}
const commit = (repo: string, msg = "chore: x") => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
};

const BLOCK = `  const rows = input.split("\\n");\n  const cells = rows.map((r) => r.split(","));\n  const width = Math.max(...cells.map((c) => c.length));\n  const padded = cells.map((c) => c.concat(Array(width - c.length).fill("")));\n  const header = padded[0];\n  const body = padded.slice(1);\n  return { header, body };\n`;

describe("comment hygiene", () => {
  it("names change-log comments, commented-out code and unlinked TODOs, and lets a why comment be", () => {
    expect(commentProblem("updated to fix the race in the queue")?.kind).toBe("changelog");
    expect(commentProblem("previously this returned null")?.kind).toBe("changelog");
    expect(commentProblem("Added by Claude for the new flow")?.kind).toBe("changelog");
    expect(commentProblem("const x = compute(a, b);")?.kind).toBe("commented-code");
    expect(commentProblem("TODO: handle the empty case")?.kind).toBe("todo");
    expect(commentProblem("TODO(#42): handle the empty case")).toBeUndefined();
    expect(commentProblem("The queue is FIFO so a retry cannot starve newer jobs.")).toBeUndefined();
  });

  it("finds stale comments over changed bodies, and comment growth in existing files", () => {
    const repo = tempRepo();
    write(repo, "src/sum.ts", "// Adds two numbers.\nexport function sum(a: number, b: number) {\n  return a + b;\n}\n");
    commit(repo);
    git(repo, "checkout", "-q", "-b", "feat/x");
    write(repo, "src/sum.ts", "// Adds two numbers.\nexport function sum(a: number, b: number) {\n  return a * b;\n}\n");
    commit(repo);
    const stale = commentFindings(repo, 0.35, "main");
    expect(stale).toEqual([expect.objectContaining({ kind: "stale", file: "src/sum.ts", line: 1 })]);
    expect(stale[0]!.message).toMatch(/body of `export function sum.*changed but the comment above it did not: "\/\/ Adds two numbers\."/);

    write(repo, "src/sum.ts", "// Multiplies two numbers.\n// It used to add them.\nexport function sum(a: number, b: number) {\n  return a * b;\n}\n");
    commit(repo);
    const kinds = commentFindings(repo, 0.35, "main").map((f) => f.kind).sort();
    expect(kinds).toEqual(["changelog", "growth"]);
    expect(commentFindings(repo, 0.35, "main").find((f) => f.kind === "growth")!.message).toBe("comments grew from 1 to 2 lines: check each says why.");
  });

  it("warns at the moment an agent writes a bad comment, once, with the line", () => {
    const repo = tempRepo();
    write(repo, "src/a.ts", "export const a = 1;\n");
    commit(repo);
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const ctx = { project, config: DEFAULT_CONFIG, env: { ORCHID_ROLE: "worker" } };
    const edit = () => preToolUse({ tool_name: "Edit", agent_id: "a1", tool_input: { file_path: path.join(repo, "src/a.ts"), old_string: "export const a = 1;", new_string: "// changed to 2 for the new flow\nexport const a = 2;" } } as never, ctx).stdout ?? "";
    const first = JSON.parse(edit()).hookSpecificOutput.additionalContext as string;
    expect(first).toMatch(/Orchid warning W\w{6} \[comments\] src\/a.ts:1: "changed to 2 for the new flow" says what changed or when, not why\./);
    expect(edit()).not.toContain("[comments]");
    project.close();
  });
});

describe("modularity", () => {
  function repoWithAreas() {
    const repo = tempRepo();
    write(repo, "docs/doc-map.json", JSON.stringify({ areas: [{ name: "parse", code: ["src/parse/**"], docs: [] }, { name: "ui", code: ["src/ui/**"], docs: [] }] }));
    write(repo, "src/parse/index.ts", 'export { table } from "./table.js";\n');
    write(repo, "src/parse/table.ts", `export function table(input: string) {\n${BLOCK}}\n`);
    write(repo, "src/ui/view.ts", "export const view = 1;\n");
    commit(repo);
    git(repo, "checkout", "-q", "-b", "feat/y");
    return repo;
  }
  const run = (repo: string, decided: (n: string) => boolean = () => false) =>
    modularityFindings(repo, { areas: [{ name: "parse", code: ["src/parse/**"], docs: [] }, { name: "ui", code: ["src/ui/**"], docs: [] }], window: 6, decided, base: "main" });

  it("flags copied logic, and calls a third copy a pattern to extract", () => {
    const repo = repoWithAreas();
    write(repo, "src/ui/grid.ts", `export function grid(input: string) {\n${BLOCK}}\n`);
    commit(repo);
    expect(run(repo)).toEqual([expect.objectContaining({ kind: "duplicate", file: "src/ui/grid.ts", line: 2 })]);
    write(repo, "src/ui/sheet.ts", `export function sheet(input: string) {\n${BLOCK}}\n`);
    commit(repo);
    expect(run(repo).map((f) => f.kind).sort()).toEqual(["third-copy", "third-copy"]);
  });

  it("ignores committed build output (dist/) that mirrors the source, as subject and as corpus", () => {
    const repo = repoWithAreas();
    write(repo, "dist/parse/table.js", `export function table(input) {\n${BLOCK}}\n`);
    write(repo, "dist/parse/index.js", 'export { table } from "./table.js";\n');
    write(repo, "dist/parse/shape.d.ts", "export interface Shape {\n  area(): number;\n}\n");
    commit(repo);
    expect(run(repo)).toEqual([]);
  });

  it("leaves generated files out of the corpus a copy is compared against, by whole folder name", () => {
    const onBase = (repo: string, files: Record<string, string>) => {
      git(repo, "checkout", "-q", "main");
      for (const [f, t] of Object.entries(files)) write(repo, f, t);
      commit(repo);
      git(repo, "checkout", "-q", "-B", "feat/y");
    };
    const repo = repoWithAreas();
    onBase(repo, { "packages/web/dist/table.js": `export function table(input) {\n${BLOCK}}\n`, "src/api/generated/table.ts": `export function table(input: string) {\n${BLOCK}}\n` });
    write(repo, "src/ui/grid.ts", `export function grid(input: string) {\n${BLOCK}}\n`);
    commit(repo);
    expect(run(repo).map((f) => f.kind)).toEqual(["duplicate"]);

    const other = repoWithAreas();
    onBase(other, { "src/regenerated/table.ts": `export function table(input: string) {\n${BLOCK}}\n` });
    write(other, "src/ui/grid.ts", `export function grid(input: string) {\n${BLOCK}}\n`);
    commit(other);
    expect(run(other).map((f) => f.kind)).toEqual(["third-copy"]);
  });

  it("flags imports of another area's internals when it has a public entry", () => {
    const repo = repoWithAreas();
    write(repo, "src/ui/a.ts", 'import { table } from "../parse/table.js";\nexport const a = table;\n');
    write(repo, "src/ui/b.ts", 'import { table } from "../parse/index.js";\nexport const b = table;\n');
    commit(repo);
    expect(run(repo)).toEqual([expect.objectContaining({ kind: "cross-area", file: "src/ui/a.ts", line: 1, fix: expect.stringContaining("src/parse/index.ts") })]);
    // #103 rule 6: a reason is a fine answer to a warning that counts structure.
    expect(run(repo)[0]!.fix).toContain("a reason is enough");
  });

  it("wants a decision note for a new interface with methods, not for a data shape", () => {
    const repo = repoWithAreas();
    write(repo, "src/parse/types.ts", "export interface Row {\n  cells: string[];\n}\nexport interface Reader {\n  read(input: string): Row[];\n}\n");
    commit(repo);
    expect(run(repo)).toEqual([expect.objectContaining({ kind: "interface", line: 4, message: expect.stringContaining("Reader") })]);
    expect(run(repo, (n) => n === "Reader")).toEqual([]);
  });

  it("raises each finding as its own warning at done, and an agent needs a reason to finish", async () => {
    const repo = repoWithAreas();
    write(repo, "orchid.config.json", JSON.stringify({ enforcement: "warn", gates: { selfcheck: "off" } }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "chore: config");
    write(repo, "src/ui/a.ts", 'import { table } from "../parse/table.js";\n// TODO: cache it\nexport const a = table;\n');
    commit(repo, "feat: a\n\nDocs: unaffected — no docs for ui yet");
    const err: string[] = [];
    const env = testEnv({ ORCHID_JOBS_DB: path.join(tempDir(), "j.db") });
    const cli = (e: NodeJS.ProcessEnv, ...a: string[]) => runCli(a, { cwd: repo, env: { ...env, ...e }, out: () => undefined, err: (s) => err.push(s), echoRuns: false });
    await cli({}, "task", "add", "T1", "x", "--status", "verifying");
    await runPassed(cli({}, "run", "test", "--task", "T1", "--", "true"), err);
    expect(await cli({ ORCHID_ROLE: "worker" }, "task", "done", "T1")).not.toBe(0);
    const text = err.join("\n");
    expect(text).toMatch(/T1 has 2 warning\(s\) with no reason given/);
    expect(text).toMatch(/\[modularity\] src\/ui\/a.ts:1: imports src\/parse\/table.ts/);
    expect(text).toMatch(/\[comments\] src\/ui\/a.ts:2: "TODO: cache it" is a TODO with no issue link/);
    expect(await cli({ ORCHID_ROLE: "worker" }, "task", "done", "T1", "--reason", "spike code, removed in T2")).toBe(0);
  });
});
