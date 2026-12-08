# Feature: JSON output for tally

Scripts want `tally`'s counts without parsing its text rows. Add a `--json` option.

## Behaviour

`node src/cli.js --json <file>...` prints exactly one JSON object on standard output, and nothing
else on standard output:

```json
{
  "files": [
    { "path": "a.txt", "lines": 1, "words": 2, "chars": 12 }
  ],
  "total": { "lines": 1, "words": 2, "chars": 12 },
  "errors": [
    { "path": "missing.txt", "message": "cannot read" }
  ]
}
```

- `files`: one entry per file that was read, in the order given, with `path` exactly as given on
  the command line.
- `total`: the sums over `files`. Always present, even for one file.
- `errors`: one entry per file that could not be read, in the order given, with `path` as given and
  a short `message` (its wording is up to you). An empty array when every file was read.
- Whitespace and key order in the JSON are up to you.
- `--json` may come before, between or after the file names.

## Exit codes and errors

- 0 when every file was read; 1 when at least one could not be read (the others are still
  counted); 2 for a usage error. The same with and without `--json`.
- Usage errors: no file given, or an option `tally` does not know (any argument starting with
  `--` other than `--json`). Print a usage message on standard error and exit 2, with nothing on
  standard output, with or without `--json`.

## Unchanged

Without `--json`, `tally` prints the same rows as now. Update the README to describe `--json`, and
add tests.
