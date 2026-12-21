import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { findPurpose, writePurpose } from "../../src/direction/purpose.js";
import { amendDecisionFile } from "../../src/docs/adr.js";
import { readDecisions, setFields } from "../../src/docs/decisions.js";
import { checkDocs, docsConfig, markVerified, regenerate } from "../../src/docs/docs.js";
import { findSections } from "../../src/docs/lean.js";
import { initProject } from "../../src/init.js";
import { checkPlan } from "../../src/ledger/gates.js";
import type { Task } from "../../src/ledger/ledger.js";
import { draftPlanText, roadmapLeaves, roadmapSection } from "../../src/ledger/plans.js";
import { acceptanceIds, planSections } from "../../src/ledger/spec.js";
import { readSkill } from "../../src/skills/skills.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * A user's project checked out with CRLF (Git for Windows' default `core.autocrlf=true`) must parse
 * the same as its LF copy, and a file Orchid rewrites keeps its CRLF (#165). Every test builds the
 * same fixture twice, LF and CRLF, and compares.
 */
const crlf = (s: string) => s.replace(/\n/g, "\r\n");
const cr = (s: string) => s.replace(/\n/g, "\r");
type Ending = (s: string) => string;
const lf: Ending = (s) => s;

function write(root: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}
const read = (root: string, file: string) => readFileSync(path.join(root, file), "utf8");

/** The same files in a fresh repo, with the given line ending, committed. */
function repoWith(files: Record<string, string>, eol: Ending): string {
  const repo = tempRepo();
  for (const [f, text] of Object.entries(files)) write(repo, f, eol(text));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: fixture");
  return repo;
}

const ROADMAP = [
  "# Roadmap",
  "",
  "## Phase 1: Parser",
  "",
  "Parse the input in `src/parser/index.ts`.",
  "",
  "- Done when: the parser tests pass.",
  "",
  "## Phase 2: Output ✅",
  "",
  "Write the output.",
  "",
].join("\n");

const PLAN = [
  "# T1: Parser",
  "",
  "## Scope",
  "Parse the input.",
  "",
  "## Done when",
  "- the parser accepts valid input",
  "",
  "## Risk",
  "low",
  "",
  "## Test plan",
  "- parser.test.ts",
  "",
  "## Files",
  "- `src/parser/index.ts`",
  "",
  "## Acceptance criteria",
  "- AC1: it parses",
  "- AC2: it fails closed",
  "",
].join("\n");

describe("CRLF in a user's project (#165)", () => {
  describe("docs", () => {
    const files = {
      "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest" } }, null, 2) + "\n",
      "README.md": "# App\n\nSee [the parser](docs/parser.md#how-it-parses) and run `npm run test`.\n",
      "docs/parser.md": [
        "<!-- orchid:covers src/parser/** -->",
        "<!-- orchid:description How the parser reads input. -->",
        "# Parser",
        "",
        "## How it parses",
        "",
        "Run `npm run nope` to see [a missing link](gone.md).",
        "",
        "<!-- orchid:generated list -->",
        "old",
        "<!-- /orchid:generated -->",
        "",
      ].join("\n"),
      "src/parser/index.ts": "export const a = 1;\n",
    };
    const gens = { list: () => "- a\n- b" };

    it("checks the same findings", () => {
      const run = (eol: Ending) => checkDocs(repoWith(files, eol), docsConfig(undefined), { base: "main", generators: gens }).map((f) => `${f.file}:${f.line ?? ""}: ${f.message}`);
      const want = run(lf);
      expect(want.join("\n")).toContain("gone.md");
      expect(want.join("\n")).toContain("nope");
      expect(run(crlf)).toEqual(want);
      expect(run(cr)).toEqual(want);
    });

    it("finds the same sections", () => {
      const run = (eol: Ending) => findSections(repoWith(files, eol), docsConfig(undefined), "parses").map((s) => ({ ...s, text: s.text.replace(/\r/g, "") }));
      expect(run(crlf)).toEqual(run(lf));
    });

    it("regenerates and marks verified the same, keeping CRLF", () => {
      const run = (eol: Ending) => {
        const repo = repoWith(files, eol);
        expect(regenerate(repo, docsConfig(undefined), gens)).toEqual(["docs/parser.md"]);
        markVerified(repo, "docs/parser.md", "2026-12-08");
        return read(repo, "docs/parser.md");
      };
      const want = run(lf);
      expect(want).toContain("- a\n- b");
      expect(want).toContain("orchid:verified 2026-12-08");
      expect(run(crlf)).toBe(crlf(want));
    });
  });

  describe("decisions", () => {
    const decision = [
      "---",
      "topic: retries",
      "status: active",
      "areas: [src/jobs]",
      "---",
      "# 2026-12-01: Retries",
      "",
      "<!-- orchid:description Jobs retry three times. -->",
      "",
      "Jobs retry three times, then stop.",
      "",
    ].join("\n");
    const files = { "docs/decisions/2026-12-01-retries.md": decision };

    it("reads the same decision", () => {
      const run = (eol: Ending) => readDecisions(repoWith(files, eol), docsConfig(undefined)).map((d) => ({ ...d, body: d.body.replace(/\r/g, "") }));
      const want = run(lf);
      expect(want).toMatchObject([{ title: "Retries", topic: "retries", status: "active", areas: ["src/jobs"], description: "Jobs retry three times." }]);
      expect(run(crlf)).toEqual(want);
    });

    it("sets fields and amends the same, keeping CRLF", () => {
      const run = (eol: Ending) => {
        const repo = repoWith(files, eol);
        const file = "docs/decisions/2026-12-01-retries.md";
        setFields(path.join(repo, file), { status: "superseded", "superseded-by": "2026-12-08-retries-v2" });
        amendDecisionFile(repo, file, "Four times for network jobs.", "2026-12-08");
        return read(repo, file);
      };
      const want = run(lf);
      expect(want).toContain("status: superseded\n");
      expect(want).toContain("## Amendments\n\n- 2026-12-08: Four times for network jobs.\n");
      expect(run(crlf)).toBe(crlf(want));
    });
  });

  describe("ROADMAP", () => {
    const task = { id: "T1", title: "Parser", roadmap_ref: "Phase 1" } as Task;

    it("drafts the same plan and finds the same sections", () => {
      for (const eol of [crlf, cr]) {
        expect(draftPlanText(task, eol(ROADMAP))).toBe(draftPlanText(task, ROADMAP));
        expect(roadmapSection(eol(ROADMAP), "Phase 1")).toBe(roadmapSection(ROADMAP, "Phase 1"));
        expect(roadmapLeaves(eol(ROADMAP))).toEqual(roadmapLeaves(ROADMAP));
      }
      expect(roadmapSection(ROADMAP, "Phase 1")).toContain("Done when");
    });

    it("writes the purpose the same, keeping CRLF, and finds it again", () => {
      const run = (eol: Ending) => {
        const dir = tempDir();
        write(dir, "ROADMAP.md", eol(ROADMAP));
        writePurpose(path.join(dir, "ROADMAP.md"), { sentence: "A parser anyone can extend.", test: "Does it help extend the parser?", set_by: "owner", set_at: "2026-12-08T00:00:00Z" });
        return { text: read(dir, "ROADMAP.md"), found: findPurpose(dir) };
      };
      const want = run(lf);
      expect(want.found?.sentence).toBe("A parser anyone can extend.");
      const got = run(crlf);
      expect(got.text).toBe(crlf(want.text));
      expect(got.found).toEqual(want.found);
    });
  });

  describe("plans", () => {
    it("checks a plan and reads its sections the same", () => {
      for (const eol of [crlf, cr]) {
        expect(checkPlan(eol(PLAN))).toEqual(checkPlan(PLAN));
        expect(acceptanceIds(eol(PLAN))).toEqual(["AC1", "AC2"]);
        expect([...planSections(eol(PLAN)).entries()]).toEqual([...planSections(PLAN).entries()]);
      }
      expect(checkPlan(PLAN).missing).toEqual([]);
    });
  });

  describe("config", () => {
    it("loads the same config", () => {
      const text = JSON.stringify({ roadmap: "docs/ROADMAP.md", docs: { maxLines: { "docs/**": 300 } } }, null, 2) + "\n";
      const run = (eol: Ending) => {
        const dir = tempDir();
        write(dir, "orchid.config.json", eol(text));
        return loadConfig(dir);
      };
      expect(run(lf).roadmap).toBe("docs/ROADMAP.md");
      expect(run(crlf)).toEqual(run(lf));
    });
  });

  describe("skills", () => {
    it("reads the same frontmatter", () => {
      const text = "---\nname: parse-input\ndescription: Parse the input files.\n---\n\n# Parse input\n";
      const run = (eol: Ending) => {
        const dir = tempDir();
        write(dir, "SKILL.md", eol(text));
        return readSkill(path.join(dir, "SKILL.md"), "fallback");
      };
      expect(run(lf)).toEqual({ name: "parse-input", description: "Parse the input files." });
      expect(run(crlf)).toEqual(run(lf));
      expect(run(cr)).toEqual(run(lf));
    });
  });

  describe(".gitignore", () => {
    it("sees .orchid/ in a CRLF .gitignore and appends to one in CRLF", () => {
      const has = repoWith({ ".gitignore": "node_modules/\n.orchid/\n" }, crlf);
      expect(initProject({ root: has, lsp: false }).updated).not.toContain(".gitignore");
      expect(read(has, ".gitignore")).toBe("node_modules/\r\n.orchid/\r\n");

      const lacks = repoWith({ ".gitignore": "node_modules/\n" }, crlf);
      expect(initProject({ root: lacks, lsp: false }).updated).toContain(".gitignore");
      expect(read(lacks, ".gitignore")).toBe("node_modules/\r\n.orchid/\r\n");
    });

    // A lone CR inside a line is part of the line to git. Rewriting must not turn it into a break
    // (which would make a commented-out line live, or the reverse), and .env must stay ignored.
    it("keeps a mixed-ending .gitignore's lines as git reads them, so .env stays ignored and .orchid/ is added", () => {
      const repo = repoWith({ ".gitignore": "# build output\r(old mac note)\n.env\nnode_modules/\n" }, lf);
      writeFileSync(path.join(repo, ".env"), "TOKEN=x\n");
      expect(git(repo, "check-ignore", ".env").trim()).toBe(".env");
      expect(initProject({ root: repo, lsp: false }).updated).toContain(".gitignore");
      expect(read(repo, ".gitignore")).toBe("# build output\r(old mac note)\n.env\nnode_modules/\n.orchid/\n");
      expect(git(repo, "check-ignore", ".env").trim()).toBe(".env");
      expect(git(repo, "check-ignore", ".orchid/orchid.db").trim()).toBe(".orchid/orchid.db");
    });

    it("does not count a .orchid/ that git cannot see (after a lone CR, inside a comment line)", () => {
      const repo = repoWith({ ".gitignore": "# notes\r.orchid/\nnode_modules/\n" }, lf);
      expect(initProject({ root: repo, lsp: false }).updated).toContain(".gitignore");
      expect(git(repo, "check-ignore", ".orchid/orchid.db").trim()).toBe(".orchid/orchid.db");
    });

    it("gives .orchid/ a line git sees in a file with only lone CRs", () => {
      const repo = repoWith({ ".gitignore": "node_modules/\r.env\r" }, lf);
      initProject({ root: repo, lsp: false });
      expect(git(repo, "check-ignore", ".orchid/orchid.db").trim()).toBe(".orchid/orchid.db");
    });
  });
});
