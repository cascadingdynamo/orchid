// Hidden test for t2-json-output: the --json option as SPEC.md describes it. Copied into the
// finished tree only when it is graded.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
const dir = mkdtempSync(path.join(os.tmpdir(), "tally-json-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: dir });

writeFileSync(path.join(dir, "a.txt"), "hello world\n");
writeFileSync(path.join(dir, "b.txt"), "one  two\nthree\tfour\n");

function json(r) {
  assert.doesNotThrow(() => JSON.parse(r.stdout), `stdout is one JSON object: ${r.stdout}`);
  return JSON.parse(r.stdout);
}

test("one file: its counts, the total and no errors", () => {
  const r = run("--json", "a.txt");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(json(r), {
    files: [{ path: "a.txt", lines: 1, words: 2, chars: 12 }],
    total: { lines: 1, words: 2, chars: 12 },
    errors: [],
  });
});

test("several files in the order given, summed", () => {
  const r = run("--json", "b.txt", "a.txt");
  assert.equal(r.status, 0);
  const out = json(r);
  assert.deepEqual(out.files.map((f) => f.path), ["b.txt", "a.txt"]);
  assert.deepEqual(out.files[0], { path: "b.txt", lines: 2, words: 4, chars: 20 });
  assert.deepEqual(out.total, { lines: 3, words: 6, chars: 32 });
});

test("--json may come after or between the file names", () => {
  for (const args of [["a.txt", "--json"], ["a.txt", "--json", "b.txt"]]) {
    const r = run(...args);
    assert.equal(r.status, 0);
    assert.equal(json(r).files[0].path, "a.txt");
  }
});

test("the path is kept exactly as given", () => {
  const r = run("--json", "./a.txt", path.join(dir, "b.txt"));
  assert.deepEqual(json(r).files.map((f) => f.path), ["./a.txt", path.join(dir, "b.txt")]);
});

test("an unreadable file: listed in errors, the others counted, exit 1", () => {
  const r = run("--json", "a.txt", "missing.txt", "b.txt");
  assert.equal(r.status, 1);
  const out = json(r);
  assert.deepEqual(out.files.map((f) => f.path), ["a.txt", "b.txt"]);
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].path, "missing.txt");
  assert.equal(typeof out.errors[0].message, "string");
  assert.ok(out.errors[0].message.length > 0);
  assert.deepEqual(out.total, { lines: 3, words: 6, chars: 32 });
});

test("only unreadable files: empty files, zero total, exit 1", () => {
  const r = run("--json", "missing.txt");
  assert.equal(r.status, 1);
  const out = json(r);
  assert.deepEqual(out.files, []);
  assert.deepEqual(out.total, { lines: 0, words: 0, chars: 0 });
});

test("an empty file", () => {
  writeFileSync(path.join(dir, "empty.txt"), "");
  assert.deepEqual(json(run("--json", "empty.txt")).files, [{ path: "empty.txt", lines: 0, words: 0, chars: 0 }]);
});

test("no file with --json: usage error, nothing on stdout", () => {
  const r = run("--json");
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.ok(r.stderr.length > 0);
});

test("an unknown option: usage error, with and without --json", () => {
  for (const args of [["--jsno", "a.txt"], ["--json", "--verbose", "a.txt"]]) {
    const r = run(...args);
    assert.equal(r.status, 2, `args ${args.join(" ")}`);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.length > 0);
  }
});
