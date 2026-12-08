# tally

Counts lines, words and characters in text files, like a small `wc`.

```
node src/cli.js <file>...
```

Prints one tab-separated row per file: lines, words, characters, then the file name. With more
than one file, a last row gives the totals, named `total`.

- A line is any text ended by a newline; a last line without one still counts.
- A word is a run of characters that are not whitespace.
- Characters are Unicode characters, not bytes.

Exit codes: 0 when every file was read, 1 when a file could not be read (the others are still
counted), 2 when no file is given.

Tests: `npm test` (Node's built-in test runner, no dependencies).
