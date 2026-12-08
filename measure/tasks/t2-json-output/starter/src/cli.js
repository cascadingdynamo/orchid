#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { count } from "./tally.js";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: tally <file>...");
  process.exit(2);
}

const total = { lines: 0, words: 0, chars: 0 };
let failed = false;
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.error(`tally: ${file}: cannot read`);
    failed = true;
    continue;
  }
  const c = count(text);
  total.lines += c.lines;
  total.words += c.words;
  total.chars += c.chars;
  console.log(`${c.lines}\t${c.words}\t${c.chars}\t${file}`);
}
if (files.length > 1) console.log(`${total.lines}\t${total.words}\t${total.chars}\ttotal`);
process.exit(failed ? 1 : 0);
