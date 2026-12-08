import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listArchiveRequests, requestArchive } from "../../src/archive/archive.js";
import { findReferrers, LIMITS, referrersText } from "../../src/archive/referrers.js";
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
    expect(found.truncated).toBe(false);
    expect(found.list.map((r) => `${r.file}${r.line ? `:${r.line}` : ""} ${r.kind}${r.byName ? " (by name)" : ""}`).sort()).toEqual(
      [
        ".env:1 config",
        ".github/workflows/ci.yml:5 config",
        "README.md:3 link",
        "SETUP symlink",
        "config.toml:1 config (by name)",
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
    for (const line of ["`README.md`:3 (link)", "`site/index.html`:2 (link)", "`scripts/print.sh`:2 (relative path)", "`SETUP` (symlink)", "`package.json`:4 (config)", "`.github/workflows/ci.yml`:5 (config)", "`config.toml`:1 (config, by file name only)", "`.env`:1 (config)", "`settings.yaml`:1 (config)"]) {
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

  it("never says nothing was found when the search stopped at its file or time limit", () => {
    const repo = tempRepo();
    put(repo, "docs/old.md");
    for (let i = 0; i < 5; i++) put(repo, `notes/n${i}.md`, "nothing here\n");
    put(repo, "zz/last.md", "[old](../docs/old.md)\n"); // sorted last: past the cap
    const capped = findReferrers(repo, ["docs/old.md"], { ...LIMITS, files: 2 });
    expect(capped).toMatchObject({ total: 0, searched: 2, truncated: true });
    const text = referrersText(capped);
    expect(text).not.toMatch(/No references found/);
    expect(text).toMatch(/^Searched the first 2 files only; there may be more references\.$/m);
    expect(findReferrers(repo, ["docs/old.md"], { ...LIMITS, ms: 0 }).truncated).toBe(true);
    const full = findReferrers(repo, ["docs/old.md"]);
    expect(full).toMatchObject({ total: 1, truncated: false });
    expect(referrersText(full)).not.toMatch(/Searched the first/);
  });

  it("skips what git ignores, binaries and files over 1 MB, and reads .env files", () => {
    const repo = tempRepo();
    put(repo, "docs/old.md");
    put(repo, ".gitignore", "dist/\n");
    put(repo, "dist/out.json", '{"doc": "docs/old.md"}\n');
    writeFileSync(path.join(repo, "image.json"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(' "docs/old.md"\n')]));
    put(repo, "big.json", `{"doc": "docs/old.md", "pad": "${"x".repeat(1_100_000)}"}\n`);
    put(repo, ".env.local", "DOC=docs/old.md\n");
    put(repo, "app.env", "DOC=docs/old.md\n");
    expect(findReferrers(repo, ["docs/old.md"]).list.map((r) => r.file).sort()).toEqual([".env.local", "app.env"]);
  });

  it("marks config lines that only name a common file name, and links resolve to the right README", () => {
    const repo = tempRepo();
    put(repo, "docs/README.md", "# Docs\n");
    put(repo, "README.md", "See [the docs](docs/README.md) and [this](README.md).\n");
    put(repo, "package.json", JSON.stringify({ files: ["README.md"] }, null, 2) + "\n");
    const found = findReferrers(repo, ["docs/README.md"]);
    expect(found.list.map((r) => `${r.file}:${r.line} ${r.kind}${r.byName ? " by name" : ""}`).sort()).toEqual(["README.md:1 link", "package.json:3 config by name"]);
    expect(referrersText(found)).toContain("- `package.json`:3 (config, by file name only)");
  });

  // Windows allows no `*` in a file name: there the name carries the Markdown it does allow.
  it.each([
    // A backtick would end the code span: the card shows it as '.
    ["_x_ and backticks", "notes/_x_ `y`.md", "notes/_x_ 'y'.md"],
    ...(process.platform === "win32" ? [] : [["bold", "notes/**bold**_x_.md", "notes/**bold**_x_.md"]]),
  ])("puts file names on the card as code, so Markdown in a name stays as written (%s)", (_, name, shown) => {
    const repo = tempRepo();
    put(repo, "docs/old.md");
    put(repo, name, "[old](../docs/old.md)\n");
    expect(referrersText(findReferrers(repo, ["docs/old.md"]))).toContain(`- \`${shown}\`:1 (link)`);
  });
});
