// Regression test for t1-word-count: what tally did before the fix still holds (lines,
// characters, the total row, exit codes). Copied into the finished tree only when it is graded.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
const dir = mkdtempSync(path.join(os.tmpdir(), "tally-regression-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: dir });

writeFileSync(path.join(dir, "a.txt"), "hello world\n");
writeFileSync(path.join(dir, "b.txt"), "\nlast line");
writeFileSync(path.join(dir, "u.txt"), "héllo wörld 👋\n");

test("one file: one row, no total", () => {
  const r = run("a.txt");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "1\t2\t12\ta.txt\n");
});

test("a last line without a newline counts", () => {
  assert.equal(run("b.txt").stdout, "2\t2\t10\tb.txt\n");
});

test("characters are Unicode characters, not bytes", () => {
  assert.equal(run("u.txt").stdout.split("\t")[2], "14");
});

test("several files: a row each, in order, then the total", () => {
  const r = run("a.txt", "b.txt");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "1\t2\t12\ta.txt\n2\t2\t10\tb.txt\n3\t4\t22\ttotal\n");
});

test("an unreadable file: the others are counted, exit 1", () => {
  const r = run("a.txt", "missing.txt");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^1\t2\t12\ta\.txt$/m);
  assert.match(r.stderr, /missing\.txt/);
});

test("no file given: exit 2", () => {
  assert.equal(run().status, 2);
});
