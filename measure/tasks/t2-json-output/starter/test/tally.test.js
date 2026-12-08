import assert from "node:assert/strict";
import { test } from "node:test";
import { count } from "../src/tally.js";

test("an empty text has nothing in it", () => {
  assert.deepEqual(count(""), { lines: 0, words: 0, chars: 0 });
});

test("one line of two words", () => {
  assert.deepEqual(count("hello world\n"), { lines: 1, words: 2, chars: 12 });
});

test("a last line without a newline still counts", () => {
  assert.equal(count("one\ntwo").lines, 2);
});

test("any whitespace separates words", () => {
  assert.equal(count("one  two\nthree\tfour\r\n").words, 4);
});
