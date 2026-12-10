import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { git, tempRepo, testEnv } from "../helpers.js";

/**
 * Class: a generated file committed where parallel changes collide (#329, #339 P8). A committed
 * generated section that lists one line per record file changes with every new record, so any two
 * pull requests that each add one conflict there. Guard: in a copy of Orchid's own docs, adding a
 * decision record and a guide doc leaves every committed generated section up to date, so a pull
 * request that adds a record touches no shared generated lines.
 */
describe("adding a record file changes no committed generated section (#329)", () => {
  it("a new decision and a new guide doc leave Orchid's generated sections up to date", async () => {
    const repo = tempRepo();
    const tracked = git(process.cwd(), "ls-files", "-z", "--", "docs", "README.md", "CLAUDE.md", "orchid.config.json").split("\0").filter(Boolean);
    for (const f of tracked) {
      mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      copyFileSync(path.join(process.cwd(), f), path.join(repo, f));
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "docs: copy");
    const generated = async () => {
      const out: string[] = [];
      await runCli(["docs", "check", "--json"], { cwd: repo, env: testEnv(), out: (s) => out.push(s), err: () => {} });
      return (JSON.parse(out[0]!) as { check: string; file: string; message: string }[]).filter((f) => f.check === "generated");
    };
    expect(await generated()).toEqual([]);
    writeFileSync(path.join(repo, "docs/decisions/2099-01-01-a-new-decision.md"), "---\ndescription: A decision added by a pull request.\ntopic: a new decision\nstatus: active\n---\n# 2099-01-01: A new decision\n\nWhy.\n");
    writeFileSync(path.join(repo, "docs/guide/a-new-guide.md"), "---\ndescription: A guide added by a pull request.\n---\n# A new guide\n\nHow.\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "docs: add records");
    expect(await generated()).toEqual([]);
  });

  it("orchid decisions list derives the index from the files, oldest first", async () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, "docs/decisions"), { recursive: true });
    writeFileSync(path.join(repo, "docs/decisions/2026-01-02-later.md"), "---\ndescription: The later one.\n---\n# 2026-01-02: Later\n");
    writeFileSync(path.join(repo, "docs/decisions/2026-01-01-earlier.md"), "---\ndescription: The earlier one.\n---\n# 2026-01-01: Earlier\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "docs: decisions");
    const out: string[] = [];
    const code = await runCli(["decisions", "list"], { cwd: repo, env: testEnv(), out: (s) => out.push(s), err: (s) => out.push(s) });
    expect(code).toBe(0);
    expect(out.join("\n").split("\n")).toEqual(["- 2026-01-01 [Earlier](2026-01-01-earlier.md): The earlier one.", "- 2026-01-02 [Later](2026-01-02-later.md): The later one."]);
  });
});
