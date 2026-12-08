import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#226 round 11, #317 class 1): a check on a command word's text for a security decision asks
 * what bash may make of the word (src/shell/glob.ts mayStartWith, mayExpand), not the word as
 * written. Round 11's hole was `namesFromList` testing `startsWith("@")` on `*`, which bash expands
 * to `@spec`. This reads src/shell and src/supervisor and fails on any line that tests a prefix
 * (`.startsWith(`, `[0] ===`, a regex anchored on `-` or `@`) without the helper, unless the line is
 * listed below with the reason it is not such a check, or why the words it reads are already ones
 * bash leaves as written. A new check fails here until it uses the helper or gives its reason.
 */

const ROOT = path.join(__dirname, "..", "..", "src");
const DIRS = ["shell", "supervisor"];
const PREFIX_TEST = /\.startsWith\(|\[0\]!? ===|\/\^\(?-|\/\^@/;
const USES_HELPER = /\bmay(StartWith|Expand)\(/;

/** Each allowed line: its file, text it holds, and why it is no word-text check for a security decision. */
const ALLOWED: { file: string; holds: string; why: string }[] = [
  // Not a command word.
  { file: "shell/glob.ts", holds: "(-?\\d+|[A-Za-z])\\.\\.", why: "reads a brace sequence's body, inside the brace expander itself" },
  { file: "shell/glob.ts", holds: "const matchesDots", why: "reads a glob pattern's component, not a word" },
  { file: "shell/shell.ts", holds: "this.s.startsWith(word, this.pos)", why: "the parser reading the command text itself" },
  { file: "shell/walk.ts", holds: 'l.startsWith(name + ":")', why: "a line of /etc/passwd" },
  { file: "shell/walk.ts", holds: 'a.startsWith(LIT + "~")', why: "a glob source, whose marks say what bash expands" },
  { file: "shell/options.ts", holds: "all.filter((l) => l.startsWith(given))", why: "option names from the program's own table" },
  { file: "supervisor/restricted.ts", holds: 'rel.startsWith("..")', why: "a resolved relative path" },
  { file: "supervisor/permissions.ts", holds: 'rel.startsWith("..")', why: "a resolved relative path" },
  { file: "supervisor/permissions.ts", holds: 'const home = (p: string) => p === "~"', why: "a Read/Glob tool's path, which no shell expands" },
  { file: "supervisor/permissions.ts", holds: 'pattern.startsWith("~")', why: "a Glob tool's pattern, which no shell expands" },
  { file: "supervisor/permissions.ts", holds: "const does = /^(-r|-u|--append|--update)$/", why: "the option name the option reader gave, for the owner's question" },
  { file: "supervisor/supervisor.ts", holds: 'info.window?.startsWith("seven_day")', why: "a usage window's name" },
  // Words already known to be as bash leaves them, or parts of one whose name is fixed.
  { file: "shell/options.ts", holds: 'head.startsWith("--")', why: "dashMayChange's text before the first expansion" },
  { file: "shell/options.ts", holds: 'if (a.startsWith("--") && a.length > 2)', why: "readBy reads a word as an option only after mayStartWith and dashMayChange found bash leaves its option name as written" },
  { file: "shell/options.ts", holds: 'if (a.startsWith("-") && a.length > 1)', why: "as above" },
  { file: "shell/options.ts", holds: 'rest.startsWith("=")', why: "the value part of an option whose name is fixed" },
  { file: "supervisor/permissions.ts", holds: 'o.value?.startsWith("=")', why: "an option's value; its own judging expands it as a path" },
  {
    file: "supervisor/permissions.ts",
    holds: 'target.startsWith("~/")',
    why: "resolveTarget refuses a redirect target with any glob, brace, $ or backtick first (/[*?[\\]{}$`]/), so the text is what bash writes to",
  },
  { file: "supervisor/permissions.ts", holds: 'const absolute = (w: string) => w.startsWith("~")', why: "a glob source: an unmarked leading ~ is the home folder" },
  {
    file: "supervisor/permissions.ts",
    holds: "if (!operands && /^-./.test(w))",
    why: "pathHitInCommand judges an option's attached value as a path; a word bash may turn into an option is refused before this loop (expandsToOption), and any other word is judged by every path it expands to",
  },
  { file: "supervisor/permissions.ts", holds: 'if (w.startsWith("--"))', why: "as above" },
  // The walk: places and wrappers.
  { file: "shell/walk.ts", holds: "if (!/^-./.test(t)) break;", why: "cdOperands: an operand bash may rewrite is placed UNKNOWN by literalPlace, and an option word with an expansion fails /^-[LPe@]+$/" },
  { file: "shell/walk.ts", holds: "if (!/^-[LPe@]+$/.test(t)) return undefined;", why: "as above" },
  { file: "shell/walk.ts", holds: 'const plain = rest.filter((a) => !a.text.startsWith("-")', why: "pushd: a plain operand bash may rewrite is placed UNKNOWN by literalPlace; anything else makes the place UNKNOWN" },
  { file: "shell/walk.ts", holds: '/^-[a-zA-Z0-9]*S$/.test(a)', why: "walkCommandIn makes a wrapper or shell with any word bash may rewrite unknown before reading its options" },
  { file: "shell/walk.ts", holds: "/^--split-string=", why: "as above" },
  { file: "shell/walk.ts", holds: 'else if (!a.startsWith("-")) break;', why: "as above (env)" },
  { file: "shell/walk.ts", holds: '^--(arg-file|delimiter', why: "as above (xargs)" },
  { file: "shell/walk.ts", holds: '^--(timeout|conflict-exit-code)', why: "as above (flock)" },
  { file: "shell/walk.ts", holds: '^--(interval|equexit)', why: "as above (watch)" },
  { file: "shell/walk.ts", holds: "^-(n|s|k|u|g|o|e|signal|kill-after)", why: "as above (timeout, nice, sudo ...)" },
  { file: "shell/walk.ts", holds: "/^-[a-z]*c[a-z]*$/.test(x.text)", why: "as above (sh -c)" },
  {
    file: "shell/walk.ts",
    holds: 'if (a.length < 2 || !(a.startsWith("-")',
    why: "builtinOptions, for assignedVariables: an option word bash may rewrite reads as unknown letters (over-counting what is assigned), and a name operand it may rewrite counts as ANY_VARIABLE",
  },
  // Restricted mode: reached only when no word may be rewritten.
  { file: "supervisor/restricted.ts", holds: "branch: (a) =>", why: "GIT_LISTS: gitReads runs only when no word bash may rewrite is on the command (restrictedTier's `rewritten`)" },
  { file: "supervisor/restricted.ts", holds: 'remote: (a) => a.length === 0 || (a.length === 1 && a[0] === "-v")', why: "as above" },
  { file: "supervisor/restricted.ts", holds: 'stash: (a) => a[0] === "list"', why: "as above" },
  { file: "supervisor/restricted.ts", holds: 'worktree: (a) => a[0] === "list"', why: "as above" },
  {
    file: "supervisor/restricted.ts",
    holds: 'const ops = words.slice(1).filter((w) => !w.startsWith("-"))',
    why: "a writer with a word bash may turn into an option is refused first (`rewritten`); one that may not is a target, and a target with any expansion cannot be placed (outside)",
  },
  { file: "supervisor/restricted.ts", holds: 'w.startsWith("--target-directory")', why: "as above" },
  { file: "supervisor/restricted.ts", holds: 'w.startsWith("of=")', why: "as above" },
  { file: "supervisor/restricted.ts", holds: "words[0] === scope.hookCommand", why: "the command word: one bash may rewrite equals no name, so it is asked like any program, and the walk's place after it is unknown" },
  { file: "supervisor/restricted.ts", holds: 'if (words[0] === "cd") return undefined;', why: "as above" },
  // Read-only programs: a word bash may turn into an option is refused first.
  ...[
    'const long = flags.filter((f) => f.startsWith("--"))',
    "const short = flags.filter((f) => /^-[A-Za-z]$/.test(f))",
    'const words = flags.filter((f) => !f.startsWith("--")',
    'if (a.startsWith("--") && long.some(',
    "if (/^-[A-Za-z]/.test(a) && !a.startsWith(\"--\")",
    'if (a.startsWith("--")) {',
    '} else if (a.startsWith("-") && a !== "-") {',
    'given.startsWith("--") && name.startsWith(given)',
    "values.some((v) => v.startsWith(given))",
    "if (!/^-[^-]/.test(a)) return false;",
    '"--files0-from".startsWith(name)',
    'if (a.startsWith("-") && a !== "-") {',
    "const FIND_LEADING = /^-(?:[HPEXsxd]|O\\d)$/",
    '!args[i]!.startsWith("-") && !FIND_OPERATORS.has(args[i]!)',
    "/^-newer[aBcmt][aBcmt]$/.test(a)",
    'if (a.startsWith("-")) {',
  ].map((holds) => ({
    file: "supervisor/readonly.ts",
    holds,
    why: "a read-only program's words: for every one whose options matter (optionsMatter), pathHitInCommand refuses a word bash may turn into an option (expandsToOption) before any command runs; for the rest no option reaches further",
  })),
];

function lines(): { file: string; n: number; text: string }[] {
  return DIRS.flatMap((dir) =>
    readdirSync(path.join(ROOT, dir))
      .filter((f) => f.endsWith(".ts"))
      .flatMap((f) => {
        const file = `${dir}/${f}`;
        return readFileSync(path.join(ROOT, file), "utf8")
          .split("\n")
          .map((text, i) => ({ file, n: i + 1, text }));
      }),
  ).filter(({ text }) => !/^\s*(\*|\/\/|\/\*)/.test(text));
}

describe("a check on a word's text asks what bash may make of it (#226 round 11)", () => {
  const all = lines();

  it("uses mayStartWith or mayExpand, or is listed with its reason", () => {
    const unlisted = all.filter((l) => PREFIX_TEST.test(l.text) && !USES_HELPER.test(l.text) && !ALLOWED.some((a) => a.file === l.file && l.text.includes(a.holds)));
    expect(unlisted.map((l) => `src/${l.file}:${l.n}: ${l.text.trim().slice(0, 140)}`)).toEqual([]);
  });

  it("lists nothing that is no longer there", () => {
    const stale = ALLOWED.filter((a) => !all.some((l) => l.file === a.file && l.text.includes(a.holds) && PREFIX_TEST.test(l.text)));
    expect(stale.map((a) => `${a.file}: ${a.holds}`)).toEqual([]);
  });

  it("finds the checks it guards (not vacuous)", () => {
    expect(all.filter((l) => USES_HELPER.test(l.text)).length).toBeGreaterThan(10);
  });
});
