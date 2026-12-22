---
description: The write-target reader follows a worker's earlier scratch assignments through ordinary copies and directory changes. A redirect after a possibly failed cd must be safe at every possible place (#665).
topic: shell write target TMPDIR mktemp cp cd redirect scratch variable assignment arithmetic refusal
status: active
areas: src/shell, src/authority/destructive.ts, src/supervisor/permissions.ts
---
# 2026-12-21: Scratch variables in shell writes

## Why

The [one write-target reader](2026-12-12-one-write-target-reader.md) already understood
a redirect into a folder made by `mktemp -d`. A plain copy to the same folder still failed.
The link check had to treat the variable as a possible option. A `cd` into a folder under
`$TMPDIR` also left the later writes unreadable, even on lines that handled no work outside
scratch. Issue #665 takes up these cases from #634.

## Decision

Use the existing parser, command walk and write table. The sandboxed worker supplies its own
temp folder from Orchid's records. The strict shell grammar and the unsandboxed hook gain no
new way to write an unknown path.

- Start with a single top-level `NAME=value` command before use. A conditional assignment
  counts only on an unbroken `&&` chain. Count other assignments everywhere the walk visits,
  including builtins, wrappers and substitutions. Ignore a variable the shell updates itself.
  Literal worktree paths held in variables remain unknown.
- For `R=$TMPDIR/fx`, keep the actual path. Check links in that path, including the receiving
  filename when copying into an existing directory. For a fresh `mktemp` name there is no
  disk path yet. A plain copy may treat it as a non-option. An unquoted operand that can
  disappear on failure cannot provide that proof. Keep the existing checks for options that
  make links, commands that move them and changes to `PATH` or `TMPDIR`.
- After `d=$(mktemp -d) && cd "$d" &&`, allow plain relative child redirects. Do not invent a
  pathname for the fresh folder. For a chain of known scratch directories followed by a
  newline or `;`, check intermediate folders and the starting worktree in case a `cd` failed.
  The worktree fallback still needs the owner's consent to overwrite uncommitted work.
  Other commands keep the ordinary unknown working directory.
- Read the raw `NAME=` prefix before quote removal. Quoting or escaping the name can make
  the value split into more declaration operands. Use `builtinArgs` for option boundaries
  and `namesText` to recognize names such as `CDPATH` and `PS4` despite quoting.
  Literal options, plain names and expanding assignment values can coexist with scratch
  writes. Name references, integer, array and inherited attributes, variable arithmetic,
  indirect or assigning expansions, unknown assignment options, commands run by `jobs -x`,
  `wait -p`, tracing with a mutable `PS4` and traps that can interrupt the line can change
  those assumptions. The same conservative rule covers a computed printf option,
  mapfile callbacks, commands that can run more code (`fc`, `compgen`) or change how
  the shell expands words (`shopt`). A literal EXIT cleanup action is read by the
  ordinary command walk.
- Keep ordinary builtins and nonassigning expansions usable, including `wait`, `ulimit`,
  `pushd .`, parameter defaults, string operations, literal arithmetic and literal subscripts.
  When the line itself prevents trusting the temp folder, point to the cause and offer a
  worktree path or dropping the redirect.

## Checks

`test/shell/write-target.test.ts` and `test/shell/word-expansion.test.ts` cover assignment
order, option boundaries and quoting. `test/authority/refusal-advice.test.ts` pairs allowed
and refused lines through the hook and supervisor, including a dirty worktree, links out of
scratch and following the advice. For the review corpora, pass command text only to the four
checkers in an isolated workspace outside the sandbox's writable temp paths.
