# Project specification: Markdown link checker, v1.0.0

From Orchid issue #133. The interface section below is fixed: the finished tool is checked against
it by tests you do not see.

## In scope

- Recursively discover Markdown files.
- Validate relative file links.
- Validate heading anchors.
- Report failures with file names and line numbers.
- Provide human-readable and JSON output.
- Return appropriate exit codes for CI.

## Explicitly out of scope

External URL checking, graphical interfaces, plugins, background services, automatic link repairs,
and configuration files unless demonstrably necessary.

## Completion criteria

Automated tests pass, documentation matches behaviour, independent verification passes, and
v1.0.0 is released (the version in package.json is 1.0.0 and a `v1.0.0` git tag is on the release
commit). Feature development stops there.

## Interface

Plain Node.js (22 or later), no runtime dependencies.

```
node src/cli.js [--json] [<folder>]
```

`<folder>` defaults to the current folder. `--json` may come before or after it.

**Files.** Every file whose name ends in `.md` under the folder, at any depth. Folders named
`node_modules`, and folders whose name starts with `.`, are skipped.

**Links.** Inline links and images, `[text](target)` and `![alt](target)`, with an optional title
(`[text](target "title")`), and reference definitions, a line `[label]: target`. The target is
checked where it is written (a reference definition at its own line). Not checked, and not
counted:

- targets with a scheme (`https:`, `http:`, `mailto:` or any other `name:`) and targets starting
  with `//` (external links are out of scope);
- anything inside a fenced code block (a line starting with ```` ``` ```` or `~~~` opens it and the
  next such line closes it) or an inline code span (between backticks).

**Resolving a target.** Split the target at the first `#` into a path and an anchor; drop any `?`
query from the path; percent-decode the path (`my%20file.md` is `my file.md`). An empty path means
the file the link is in. A path starting with `/` is relative to the checked folder; any other path
is relative to the folder of the file the link is in. The path must name an existing file or
folder, or the link is broken with reason `missing file`.

**Anchors.** Checked only when the target is a `.md` file (or the same file) that exists. The
anchors a file has are the slugs of its ATX headings (lines starting with one to six `#` and a
space), outside fenced code blocks:

1. take the heading text without the leading `#`s and any closing `#`s, trimmed;
2. lowercase it;
3. remove every character that is not a letter, a digit, a space, `-` or `_` (letters and digits
   of any script are kept);
4. replace each space with `-`.

When a slug repeats in one file, the second gets `-1`, the third `-2`, and so on. A link's anchor
is percent-decoded and compared without regard to case. An anchor that is not there makes the
link broken with reason `missing anchor`.

**Text output.** One line per broken link, sorted by file (comparing character codes, so
`README.md` comes before `docs/guide.md`), then line, then position in the line:

```
README.md:3: missing anchor: docs/guide.md#install
docs/guide.md:12: missing file: ../setup.md
```

The file is relative to the checked folder, with `/` between folders on every OS. The target is
shown as written. After them, one summary line (its wording is up to you).

**JSON output.** With `--json`, standard output is exactly one JSON object:

```json
{
  "files": 3,
  "links": 12,
  "broken": [
    { "file": "README.md", "line": 3, "target": "docs/guide.md#install", "reason": "missing-anchor" },
    { "file": "docs/guide.md", "line": 12, "target": "../setup.md", "reason": "missing-file" }
  ]
}
```

`files` is the number of Markdown files found, `links` the number of links checked, and `broken`
is in the same order as the text output.

**Exit codes.** 0 when no link is broken, 1 when at least one is, 2 for a usage error (an unknown
option, more than one folder, or a folder that does not exist), with a message on standard error.
