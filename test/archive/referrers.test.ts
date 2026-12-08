import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listArchiveRequests, requestArchive } from "../../src/archive/archive.js";
import { findReferrers, referrersText } from "../../src/archive/referrers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, onCleanup, tempRepo } from "../helpers.js";

function put(repo: string, rel: string, text = "x\n") {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
}

function project(repo: string) {
  const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  onCleanup(() => p.close());
  return p;
}

/** A repo where docs/setup.md is pointed at in every way the search knows. */
function referred(): string {
  const repo = tempRepo();
  put(repo, "docs/setup.md", "# Setup\n");
  put(repo, "README.md", "# Widgets\n\nSee [setup](docs/setup.md#install) first.\n");
  put(repo, "site/index.html", '<p>\n<a href="../docs/setup.md">Setup</a>\n</p>\n');
  put(repo, "scripts/print.sh", "#!/bin/sh\ncat ../docs/setup.md\n");
  put(repo, "package.json", JSON.stringify({ name: "w", scripts: { docs: "open docs/setup.md" } }, null, 2) + "\n");
  put(repo, ".github/workflows/ci.yml", "on: push\njobs:\n  docs:\n    steps:\n      - run: test -f docs/setup.md\n");
  put(repo, "config.toml", 'guide = "setup.md"\n');
  put(repo, ".env", "SETUP_DOC=docs/setup.md\n");
  put(repo, "settings.yaml", "docs: docs/setup.md\n");
  symlinkSync("docs/setup.md", path.join(repo, "SETUP"));
  // Not referrers: the archive folder, node_modules, a different file, and a link elsewhere.
  put(repo, ".archive/2026-12-01/notes.md", "[old](../../docs/setup.md)\n");
  put(repo, "node_modules/x/readme.md", "[setup](../../docs/setup.md)\n");
  put(repo, "docs/other.md", "[setups](setups.md)\n");
  return repo;
}

describe("referrer search before archiving (#98)", () => {
  it("finds Markdown and HTML links, ../ paths, symlinks and config entries, and skips .archive and node_modules", () => {
    const repo = referred();
    const found = findReferrers(repo, ["docs/setup.md"]);
    expect(found.total).toBe(found.list.length);
    expect(found.list.map((r) => `${r.file}${r.line ? `:${r.line}` : ""} ${r.kind}`).sort()).toEqual(
      [
        ".env:1 config",
        ".github/workflows/ci.yml:5 config",
        "README.md:3 link",
        "SETUP symlink",
        "config.toml:1 config",
        "package.json:4 config",
        "scripts/print.sh:2 relative path",
        "settings.yaml:1 config",
        "site/index.html:2 link",
      ].sort(),
    );
  });

  it("lists every referrer on the approval card, and stores them with the request", () => {
    const repo = referred();
    const p = project(repo);
    const r = requestArchive(p.ledger, repo, { paths: ["docs/setup.md"], reason: "the setup moved to the wiki", by: "worker" });
    const text = p.ledger.getQuestion(r.question!)!.text;
    for (const line of ["README.md:3 (link)", "site/index.html:2 (link)", "scripts/print.sh:2 (relative path)", "SETUP (symlink)", "package.json:4 (config)", ".github/workflows/ci.yml:5 (config)", "config.toml:1 (config)", ".env:1 (config)", "settings.yaml:1 (config)"]) {
      expect(text).toContain(`- ${line}`);
    }
    expect(text).toMatch(/9 places in the repo point at it and break when it moves:/);
    expect(text).toMatch(/Orchid can't see cron jobs, systemd units or other repos/);
    expect(listArchiveRequests(p.ledger)[0]!.referrers).toMatchObject({ total: 9 });
  });

  it("says when nothing in the repo points at the path", () => {
    const repo = tempRepo();
    put(repo, "docs/lonely.md");
    const p = project(repo);
    const r = requestArchive(p.ledger, repo, { paths: ["docs/lonely.md"], reason: "nobody reads it anymore", by: "worker" });
    const q = p.ledger.getQuestion(r.question!)!;
    expect(q.text).toMatch(/No references found in the repo\./);
    expect(q.text).toMatch(/Orchid can't see cron jobs, systemd units or other repos/);
    expect(q.recommended).toBeTruthy();
  });

  it("caps the card's list and counts the rest; a folder counts what points inside it", () => {
    const repo = tempRepo();
    put(repo, "old/a.md");
    for (let i = 0; i < 14; i++) put(repo, `docs/p${i}.md`, `[a](../old/a.md)\n`);
    put(repo, "old/b.md", "[a](a.md)\n"); // inside the folder being archived: not a referrer
    const found = findReferrers(repo, ["old"]);
    expect(found.total).toBe(14);
    const text = referrersText(found);
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(10);
    expect(text).toMatch(/and 4 more/);
  });
});
