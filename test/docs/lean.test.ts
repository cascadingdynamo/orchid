import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { docsConfig } from "../../src/docs/docs.js";
import { areaGuidance, checkStructure, decisionIndex, docDescription, docIndex, docTags, findSections, frontmatter, readAdvice, sections, writeDecision } from "../../src/docs/lean.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}
const commit = (repo: string) => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "docs: x");
};

const long = (n: number, word = "filler") => Array.from({ length: n }, (_, i) => `${word} line ${i}.`).join("\n");

function repo() {
  const r = tempRepo();
  write(r, "README.md", "# App\n\n- [Parser](docs/parser.md)\n");
  write(r, "docs/parser.md", `---\ndescription: How the parser reads input and reports errors.\nareas: parser\n---\n# Parser\n\nIntro.\n\n## Tokens\n\nThe lexer splits input into tokens.\n\n## Errors\n\nErrors carry a line and a column.\n\n### Recovery\n\nThe parser skips to the next semicolon after an error.\n`);
  write(r, "docs/principles.md", "---\ndescription: How we build here: small modules, clear interfaces.\nareas: all\n---\n# How we build here\n\nSmall modules.\n");
  write(r, "docs/bare.md", "# Bare\n\nNo description.\n");
  write(r, "src/parser/index.ts", "export const a = 1;\n");
  write(r, "docs/doc-map.json", JSON.stringify({ areas: [{ name: "parser", code: ["src/parser/**"], docs: ["docs/parser.md"] }] }));
  commit(r);
  return r;
}

describe("lean docs", () => {
  it("reads descriptions and area tags from frontmatter or a comment", () => {
    expect(frontmatter("---\ndescription: x\n---\n# T\n")).toEqual({ fields: { description: "x" }, bodyLine: 3 });
    expect(docDescription("# T\n\n<!-- orchid:description From a comment. -->\n")).toBe("From a comment.");
    expect(docTags("---\nareas: [release, setup]\n---\n")).toEqual(["release", "setup"]);
    expect(docTags("<!-- orchid:areas all -->")).toEqual(["all"]);
  });

  it("maps sections with line ranges, skipping fenced code", () => {
    const s = sections("# A\n\nx\n\n```\n# not a heading\n```\n\n## B\n\ny\n");
    expect(s.map((x) => [x.heading, x.start, x.end])).toEqual([
      ["A", 1, 11],
      ["B", 9, 11],
    ]);
  });

  it("finds only the matching section, with parents' headings as context", () => {
    const r = repo();
    const found = findSections(r, docsConfig(undefined), "parser error recovery");
    expect(found[0]).toMatchObject({ file: "docs/parser.md", heading: "Recovery" });
    expect(found[0]!.text).not.toContain("lexer");
    expect(findSections(r, docsConfig(undefined), "nonexistent zebra")).toEqual([]);
  });

  it("flags missing descriptions, long flat sections and several decisions in one file", () => {
    const r = repo();
    write(r, "docs/long.md", `---\ndescription: d\n---\n# Long\n\n${long(90)}\n`);
    write(r, "docs/decisions.md", "# Decisions\n\n## 2026-01-01: A\n\nx\n\n## 2026-01-02: B\n\ny\n");
    commit(r);
    const f = checkStructure(r, docsConfig(undefined));
    expect(f.map((x) => x.file).sort()).toEqual(["docs/bare.md", "docs/decisions.md", "docs/decisions.md", "docs/long.md"]);
    expect(f.find((x) => x.file === "docs/long.md")!.message).toMatch(/"Long" runs 91 lines with no subheading/);
    expect(f.find((x) => x.file === "docs/decisions.md" && /2 decisions/.test(x.message))).toBeTruthy();
  });

  it("writes one decision per file, and indexes docs and decisions from their descriptions", () => {
    const r = repo();
    const cfg = docsConfig(undefined);
    const rel = writeDecision(r, cfg, { title: "Use `SQLite`", description: "Why the ledger is one file.", body: "## Decision\nOne file.", areas: ["ledger"], date: "2026-12-05" });
    expect(rel).toBe("docs/decisions/2026-12-05-use-sqlite.md");
    expect(writeDecision(r, cfg, { title: "Use SQLite", description: "again", body: "x", date: "2026-12-05", topic: "sqlite settings" })).toBe("docs/decisions/2026-12-05-use-sqlite-2.md");
    commit(r);
    expect(decisionIndex(r, cfg)).toContain("- 2026-12-05 [Use `SQLite`](2026-12-05-use-sqlite.md): Why the ledger is one file. (ledger)");
    expect(docIndex(r, cfg)).toContain("- [parser.md](parser.md): How the parser reads input and reports errors.");
    expect(checkStructure(r, cfg).filter((f) => f.file.startsWith("docs/decisions/"))).toEqual([]);
  });

  it("points a worker at the notes tagged for the area it edits, one line each", () => {
    const r = repo();
    const cfg = docsConfig(undefined);
    expect(areaGuidance(r, cfg, ["parser"]).map((g) => g.file).sort()).toEqual(["docs/parser.md", "docs/principles.md"]);
    const project = new Project(projectPaths(r, {}), new FakeSessionProbe());
    const ctx = { project, config: DEFAULT_CONFIG, env: { ORCHID_ROLE: "worker" } };
    const out = preToolUse({ tool_name: "Edit", agent_id: "a1", tool_input: { file_path: path.join(r, "src/parser/index.ts"), old_string: "1", new_string: "2" } } as never, ctx).stdout!;
    const text = JSON.parse(out).hookSpecificOutput.additionalContext as string;
    expect(text).toContain("- docs/principles.md: How we build here: small modules, clear interfaces.");
    expect(text).not.toContain("Small modules.");
    project.close();
  });

  it("steers a whole-file read of a long doc to its sections: warn adds the map once, block refuses", () => {
    const r = repo();
    write(r, "docs/big.md", `---\ndescription: big\n---\n# Big\n\n## One\n\n${long(100)}\n\n## Two\n\n${long(100)}\n`);
    commit(r);
    expect(readAdvice(r, docsConfig(undefined), "docs/parser.md")).toBeUndefined();
    expect(readAdvice(r, docsConfig(undefined), "docs/big.md")!.map).toMatch(/- One \(lines 6-108\)/);

    const project = new Project(projectPaths(r, {}), new FakeSessionProbe());
    const read = (config: OrchidConfig, input: Record<string, unknown>) => preToolUse({ tool_name: "Read", agent_id: "a1", tool_input: { file_path: path.join(r, "docs/big.md"), ...input } } as never, { project, config, env: {} }).stdout ?? "";
    const warn = JSON.parse(read(DEFAULT_CONFIG, {})).hookSpecificOutput;
    expect(warn.permissionDecision).toBeUndefined();
    expect(warn.additionalContext).toMatch(/Orchid warning W\w{6} \[doc_read\] docs\/big.md: is \d+ lines, read whole\. Usual fix: Read only the section you need.*Its sections:\ndocs\/big\.md: big\n- Big/s);
    expect(read(DEFAULT_CONFIG, {})).toBe("");
    expect(read(DEFAULT_CONFIG, { offset: 6, limit: 50 })).toBe("");
    const blocked = JSON.parse(read({ ...DEFAULT_CONFIG, gates: { doc_read: "block" } }, {})).hookSpecificOutput;
    expect(blocked.permissionDecision).toBe("deny");
    expect(blocked.permissionDecisionReason).toContain("- Two (lines");
    project.close();
  });

  it("answers orchid docs find and records decisions with orchid adr add", async () => {
    const r = repo();
    const out: string[] = [];
    const cli = (...a: string[]) => runCli(a, { cwd: r, env: {}, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    expect(await cli("docs", "find", "lexer", "tokens", "--list")).toBe(0);
    expect(out.join("\n")).toContain("docs/parser.md:9-12 (Tokens)");
    expect(await cli("adr", "add", "Parse lazily", "--decision", "Parse on first use. It saves startup.", "--area", "parser")).toBe(0);
    const date = new Date().toISOString().slice(0, 10);
    const note = readFileSync(path.join(r, `docs/decisions/${date}-parse-lazily.md`), "utf8");
    expect(note).toMatch(/^---\ndescription: Parse on first use\.\ntopic: parse lazily\nstatus: active\nareas: parser\n---\n/);
  });
});
