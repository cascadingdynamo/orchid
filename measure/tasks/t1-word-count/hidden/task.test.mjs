// Hidden test for t1-word-count: the word count follows the README's rule (a word is a run of
// characters that are not whitespace). Copied into the finished tree only when it is graded.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
const dir = mkdtempSync(path.join(os.tmpdir(), "tally-hidden-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function words(text) {
  const file = path.join(dir, `f${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(file, text);
  const r = spawnSync(process.execPath, [cli, file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const row = r.stdout.trim().split("\n")[0].split("\t");
  return Number(row[1]);
}

test("the bug report's example", () => {
  const file = path.join(dir, "sample.txt");
  writeFileSync(file, "one  two\nthree\tfour\n");
  const r = spawnSync(process.execPath, [cli, file], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `2\t4\t20\t${file}\n`);
});

test("runs of spaces separate words once", () => assert.equal(words("a   b    c"), 3));
test("tabs separate words", () => assert.equal(words("a\tb\t\tc"), 3));
test("newlines separate words", () => assert.equal(words("a\nb\n\nc\n"), 3));
test("Windows line ends separate words", () => assert.equal(words("a\r\nb\r\n"), 2));
test("leading and trailing whitespace adds no word", () => assert.equal(words("  \t a b \n\n"), 2));
test("a whitespace-only file has no words", () => assert.equal(words(" \t\n \n"), 0));
test("an empty file has no words", () => assert.equal(words(""), 0));
test("punctuation is part of a word", () => assert.equal(words("don't stop-now, ok?"), 3));
