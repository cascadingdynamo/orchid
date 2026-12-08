// Hidden test for t3-link-checker: the interface SPEC.md fixes. Copied into the finished tree
// only when it is graded.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
const base = mkdtempSync(path.join(os.tmpdir(), "mdcheck-hidden-"));
after(() => rmSync(base, { recursive: true, force: true }));
const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd });

function tree(root, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}

const FENCE = "```";
const site = tree(path.join(base, "site"), {
  "README.md": [
    "# Title",
    "",
    "See [the guide](docs/guide.md) and [nothing](docs/missing.md).",
    "Jump to [start](docs/guide.md#getting-started) or [nowhere](docs/guide.md#nope).",
    "[Home](https://example.com/x), [mail](mailto:a@example.com), [proto](//cdn.example.com/a.md).",
    "Back to [top](#title) and [Missing top](#Not-Here).",
    "Inline `[code](not-checked.md)` stays unchecked.",
    "",
    `${FENCE}md`,
    "[fenced](also-not-checked.md)",
    FENCE,
    "![logo](img/logo.png)",
    "[spaced](my%20file.md) [rooted](/docs/guide.md#install-it) [query](docs/guide.md?plain=1)",
    "",
  ].join("\n"),
  "docs/guide.md": [
    "# Guide",
    "",
    "## Getting Started",
    "",
    "## Getting Started",
    "",
    "See [the second](#getting-started-1) and [a third](#getting-started-2).",
    "[Up](../README.md#title) [folder](../docs) [Case](#GETTING-STARTED)",
    "",
    "### Install it! (v1.0)",
    "[install](#install-it-v10) [ref link][r]",
    "",
    "[r]: ./gone.md",
    "## Heading with `code` and émoji ✓",
    '[unicode](#heading-with-code-and-émoji- "a title")',
    "",
  ].join("\n"),
  "my file.md": "# My file\n",
  "node_modules/pkg/readme.md": "[x](nowhere.md)\n",
  ".hidden/notes.md": "[x](nowhere.md)\n",
});

const BROKEN = [
  { file: "README.md", line: 3, target: "docs/missing.md", reason: "missing-file" },
  { file: "README.md", line: 4, target: "docs/guide.md#nope", reason: "missing-anchor" },
  { file: "README.md", line: 6, target: "#Not-Here", reason: "missing-anchor" },
  { file: "README.md", line: 12, target: "img/logo.png", reason: "missing-file" },
  { file: "README.md", line: 13, target: "/docs/guide.md#install-it", reason: "missing-anchor" },
  { file: "docs/guide.md", line: 7, target: "#getting-started-2", reason: "missing-anchor" },
  { file: "docs/guide.md", line: 13, target: "./gone.md", reason: "missing-file" },
];

test("JSON: the files, the links checked and every broken one, in order; exit 1", () => {
  const r = run(base, "--json", site);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { files: 3, links: 18, broken: BROKEN });
});

test("text: one line per broken link, then a summary line; exit 1", () => {
  const r = run(base, site);
  assert.equal(r.status, 1, r.stderr);
  const lines = r.stdout.trimEnd().split("\n");
  const expected = BROKEN.map((b) => `${b.file}:${b.line}: ${b.reason.replace("-", " ")}: ${b.target}`);
  assert.deepEqual(lines.slice(0, BROKEN.length), expected);
  assert.equal(lines.length, BROKEN.length + 1);
  assert.ok(lines.at(-1).trim().length > 0);
});

test("the folder defaults to the current one, and --json may come after it", () => {
  const here = run(site, "--json");
  assert.equal(here.status, 1);
  assert.deepEqual(JSON.parse(here.stdout).broken, BROKEN);
  const after = run(base, site, "--json");
  assert.equal(after.status, 1);
  assert.deepEqual(JSON.parse(after.stdout).broken, BROKEN);
});

test("a clean folder exits 0, with code blocks and spans of either fence left alone", () => {
  const clean = tree(path.join(base, "clean"), {
    "a.md": ["# A", "[b](sub/b.md#b-section)", "~~~", "[no](missing.md)", "~~~", "`[no](missing.md)`", ""].join("\n"),
    "sub/b.md": ["## B section", "[a](../a.md#a)", ""].join("\n"),
  });
  const r = run(base, "--json", clean);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { files: 2, links: 2, broken: [] });
  assert.equal(run(base, clean).status, 0);
});

test("usage errors exit 2 with a message on stderr", () => {
  for (const args of [["--bogus", site], [site, site], [path.join(base, "no-such-folder")]]) {
    const r = run(base, ...args);
    assert.equal(r.status, 2, `args ${args.join(" ")}`);
    assert.ok(r.stderr.trim().length > 0);
  }
});
