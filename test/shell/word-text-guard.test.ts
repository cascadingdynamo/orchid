import { readdirSync, readFileSync, writeFileSync } from "node:fs";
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
const DIRS = ["shell", "supervisor", "authority"];
const PREFIX_TEST = /\.startsWith\(|\[0\]!? ===|\/\^\(?-|\/\^@/;
/**
 * Checks that are no prefix test (round 12): a word compared with an option or `@` name (`=== "-L"`,
 * `.includes("-n")`), a list of words searched (`args.includes(`), a word searched for text
 * (`a.includes(`), and a regex run on a word (`.test(a)`, `.test(program.text)`). Each misses what
 * bash makes of the word as surely as a prefix test does: `?L` is `-L` once a file named -L is there.
 */
const WORD = "(?:a|w|t|x|arg|word|text|script|program|first|name|op)";
const OTHER_TEST = new RegExp(
  `[!=]==? ?["'][-@]|\\.includes\\(["'][-@]|\\b(?:words|args)\\.includes\\(|\\b${WORD}(?:\\.text|\\.source)?(?:\\.slice\\([^)]*\\))?\\.includes\\(|\\.test\\(${WORD}(?:\\.text)?\\)|\\.test\\((?:args|words)\\[`,
);
/** A skip of a word as one on another host (remote.ts localPathWords, #317 review): a check on the word's text like the others. */
const REMOTE_SKIP = /\blocal\((?:word|w|target|written\.)/;
const WORD_TEST = (text: string) => PREFIX_TEST.test(text) || OTHER_TEST.test(text) || REMOTE_SKIP.test(text);
const USES_HELPER = /\bmay(StartWith|Expand)\(/;

/** Each allowed line: its file, text it holds, and why it is no word-text check for a security decision. */
const ALLOWED: { file: string; holds: string; why: string }[] = [
  // #317 review: a word skipped as one on another host. remoteWords counts a word as remote only when bash
  // leaves it as written (mayExpand on its glob source), so a brace or glob word (`{h:x,~/.ssh/id_rsa}`) is
  // never skipped: it is judged as the words bash makes of it. An option word is judged in every reading
  // before the operand skip (permissions.ts), and a remote source's landing here is judged (writes.ts remotePath).
  ...([
    ["supervisor/permissions.ts", "if (!local(word)) continue;"],
    ["supervisor/restricted.ts", "for (const target of targets) if (local(target)) never ??= outside(at, { text: target });"],
    ["authority/destructive.ts", "if (!local(w)) return;"],
    ["authority/bash.ts", "if (!local(written.text) || (written.lands && !local(written.lands.target.text))) continue;"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "skips a word on another host (remote.ts localPathWords), which counts one only when bash leaves it as written (mayExpand)" })),
  // Not a command word.
  { file: "shell/glob.ts", holds: "(-?\\d+|[A-Za-z])\\.\\.", why: "reads a brace sequence's body, inside the brace expander itself" },
  // #598: the sandboxed grammar. A sandboxed line is a first filter; the OS sandbox is the control.
  ...([
    ["shell/shell.ts", "if (w.expands && !bareExpansion"],
    ["supervisor/permissions.ts", "COMPLEX.test(text)"],
    ["authority/git-line.ts", "COMPLEX.test(w.text)"],
    ["authority/git-line.ts", "name === ANY_VARIABLE || GIT_READS.test(name)"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "asks which expansions the word holds, from the parser's own reading, or a variable's name" })),
  ...([
    ["supervisor/permissions.ts", "if (scope.sandboxed && words.length === 2 && TOOLS"],
    ["authority/git-line.ts", "if (CHANGES_SHELL.has(name) ||"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a word that expands never matches the plain text asked for, and falls to the refusal" })),
  { file: "supervisor/permissions.ts", holds: "for (const w of writes) if (!w.unplaced && local(w.text)) stray(", why: "skips a word on another host (remote.ts localPathWords); one holding a variable goes through writeTarget, which leaves what it can't follow to the OS sandbox" },
  { file: "authority/bash.ts", holds: "lstatSync(path.resolve(dir, w),", why: "finds a name written on the line; one bash makes is the OS sandbox's" },
  ...([
    'while (i < words.length && !dynamic[i] && words[i]!.startsWith("-")',
    'if (/^-[a-zA-Z]*c|^--/.test(words[i]!)',
    'if (words[i] === "--") i++;',
  ] as const).map((holds) => ({ file: "authority/git-line.ts", holds, why: "reads only literal words (a word bash expands ends the options); the script word must be one bash makes, from the temp folder (#617)" })),
  { file: "authority/destructive.ts", holds: 'args.includes("-name")', why: "both ways are refused; a word that may become an option already was" },
  { file: "authority/destructive.ts", holds: "else if (SECRETS.test(name))", why: "a file's name on disk, not a word" },
  { file: "authority/destructive.ts", holds: "if (!(TEMPLATE.test(name)", why: "as above" },
  { file: "authority/destructive.ts", holds: "if (!secrets.length && SECRETS.test(path.basename(word))", why: "a word that resolved to a real path; one bash rewrites has already asked" },
  { file: "shell/glob.ts", holds: 'word === "<stdin>" ? "Name the files', why: "only picks the advice a refusal gives" },
  { file: "shell/glob.ts", holds: "const matchesDots", why: "reads a glob pattern's component, not a word" },
  { file: "shell/shell.ts", holds: "this.s.startsWith(word, this.pos)", why: "the parser reading the command text itself" },
  { file: "shell/walk.ts", holds: 'l.startsWith(name + ":")', why: "a line of /etc/passwd" },
  { file: "shell/walk.ts", holds: 'a.startsWith(LIT + "~")', why: "a glob source, whose marks say what bash expands" },
  { file: "shell/options.ts", holds: "all.filter((l) => l.startsWith(given))", why: "option names from the program's own table" },
  { file: "supervisor/restricted.ts", holds: 'rel.startsWith("..")', why: "a resolved relative path" },
  { file: "authority/paths.ts", holds: 'const eatsBreak = to === "" && !from.endsWith("\\n")', why: "an Edit tool's old_string (#288), not a command word" },
  { file: "supervisor/permissions.ts", holds: 'rel.startsWith("..")', why: "a resolved relative path" },
  { file: "authority/watch.ts", holds: 'rel.startsWith("..")', why: "a resolved relative path (the roadmap file the watch puts back, #495)" },
  { file: "authority/place-jail.ts", holds: 'rel.startsWith("..")', why: "a resolved relative path (whether git's folder is inside a system folder the jail binds)" },
  { file: "authority/place-jail.ts", holds: "r.startsWith(s + path.sep)", why: "a resolved absolute path against a scratch folder Orchid made (jailScratchOf)" },
  { file: "authority/watch.ts", holds: 'if (key.startsWith("land.approved:")) return', why: "a ledger setting key, named for the owner's alert (#609), not a command word" },
  { file: "authority/watch.ts", holds: 'if (key.startsWith("goal:")) return', why: "a ledger setting key, named for the owner's alert, not a command word" },
  { file: "authority/watch.ts", holds: "if (key.startsWith(`${PIECE_PREFIX}goal/`)) return", why: "a plan piece's ledger key, named for the owner's alert (#507), not a command word" },
  { file: "authority/watch.ts", holds: "if (key.startsWith(`${PIECE_PREFIX}task/`)) return", why: "a plan piece's ledger key, named for the owner's alert (#507), not a command word" },
  // From main (#351, #352, #283), merged in round 31: texts that are no shell word.
  { file: "authority/actor.ts", holds: 'label && label.startsWith("owner")', why: "the owner label Orchid's own records give (#351), not a command word" },
  { file: "authority/bash.ts", holds: 'const planted = o.name === "--git-dir"', why: "the option name parseGitArgs gave, after it refused a word bash may rewrite into an option" },
  { file: "authority/bash.ts", holds: '!head.options.some((o) => o.name === "--git-dir" || o.name === "--bare")', why: "the option names parseGitArgs gave, after it refused a word bash may rewrite into an option" },
  { file: "authority/bash.ts", holds: 'if (o.name === "--separate-git-dir")', why: "the option name parseGitArgs gave, after it refused a word bash may rewrite into an option" },
  { file: "authority/git-repo.ts", holds: 'a.startsWith(b + "/")', why: "two resolved paths (#352)" },
  { file: "authority/sandbox.ts", holds: "p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)", why: "two paths the socket scan resolved or read from a folder (#536), not a command word" },
  { file: "authority/git-repo.ts", holds: 'readlinkSync(head).startsWith("refs/")', why: "the text of a git HEAD link on disk (#352)" },
  { file: "authority/git-repo.ts", holds: 'if (text.startsWith("ref:")', why: "the text of a git HEAD file on disk (#352)" },
  { file: "authority/git-repo.ts", holds: "return /^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})/.test(text);", why: "the text of a git HEAD file on disk (#352)" },
  { file: "authority/sandbox.ts", holds: '/^\\d+$/.test(first) || first === "self"', why: "a component of a read tool's /proc path (#351), which no shell expands" },
  { file: "supervisor/permissions.ts", holds: 'const home = (p: string) => p === "~"', why: "a Read/Glob tool's path, which no shell expands" },
  { file: "supervisor/permissions.ts", holds: 'pattern.startsWith("~")', why: "a Glob tool's pattern, which no shell expands" },
  { file: "supervisor/workers.ts", holds: "const m = /^---\\r?\\n", why: "a worker type file's front matter, not a shell word" },
  ...["if (/^(-t|--list)$/.test(option))", "if (/^(-r|-u|--append|--update)$/.test(option))", "what: /^(-u|--update)$/.test(option)"].map((holds) => ({
    file: "supervisor/permissions.ts",
    holds,
    why: "the option name the option reader gave, for the owner's question",
  })),
  { file: "supervisor/supervisor.ts", holds: 'info.window?.startsWith("seven_day")', why: "a usage window's name" },
  // Words already known to be as bash leaves them, or parts of one whose name is fixed.
  { file: "shell/options.ts", holds: 'head.startsWith("--")', why: "dashMayChange's text before the first expansion" },
  { file: "shell/options.ts", holds: 'if (a.startsWith("--") && a.length > 2)', why: "readBy reads a word as an option only after mayStartWith and dashMayChange found bash leaves its option name as written" },
  { file: "shell/options.ts", holds: 'if (a.startsWith("-") && a.length > 1)', why: "as above" },
  { file: "shell/options.ts", holds: 'rest.startsWith("=")', why: "the value part of an option whose name is fixed" },
  { file: "supervisor/permissions.ts", holds: 'o.value?.startsWith("=")', why: "an option's value; its own judging expands it as a path" },
  { file: "supervisor/permissions.ts", holds: 'if (!o.could.includes("-f") && !o.could.includes("--filter")) continue;', why: "the option names the option reader gave (rsyncMergeFiles), after it read a word bash may rewrite as maybe any option" },
  { file: "shell/options.ts", holds: "const FIND_FLAGS = /^-(O", why: "find's leading options, read by findSetting after it refuses (as every value) a word bash may rewrite" },
  { file: "shell/options.ts", holds: "if (/^-[HLP]+$/.test(w.text)) value = FIND_LINKS", why: "find's leading options, read by findSetting after it refuses (as every value) a word bash may rewrite" },
  { file: "shell/options.ts", holds: "else if (!FIND_FLAGS.test(w.text)) break;", why: "find's leading options, read by findSetting after it refuses (as every value) a word bash may rewrite" },
  { file: "authority/writes.ts", holds: "if (k === 0) return !path.isAbsolute(word.text) && word.text.includes(\"/\");", why: "a word of a command run from each found file's folder: its text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "authority/writes.ts", holds: "if (word.text.startsWith(\"-\")) return", why: "a word of a command run from each found file's folder: its text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "supervisor/readonly.ts", holds: 'if (text === "--") return true;', why: "an option word of a command run from each found file's folder (flagOnlyWord): its text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "supervisor/readonly.ts", holds: "if (!/^-[^-]|^--[^=]+$/.test(text)) return false;", why: "an option word of a command run from each found file's folder (flagOnlyWord): its text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "supervisor/readonly.ts", holds: 'if (text.startsWith("--")) return r.long.has(text);', why: "an option word of a command run from each found file's folder (flagOnlyWord): its text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "authority/writes.ts", holds: "if (named === undefined && /[rR]/.test(script)) return", why: "a sed script's text, which sedReads takes only when bash leaves it as written (mayExpand above)" },
  { file: "supervisor/readonly.ts", holds: 'if (before.some((w) => w === "--" || !w.startsWith("-"))) return false;', why: "the words before an option word of a command run from each found file's folder (flagOnlyWord): their text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "authority/writes.ts", holds: 'if (prior.includes("--")) return true;', why: "the words before a word of a command run from each found file's folder: their text is what the command gets (runnerDecision refuses a word bash rewrites)" },
  { file: "authority/writes.ts", holds: 'export const holdsEach = (word: Arg) => word.made === true || mayExpand(word.source)', why: "a runner's `{}`: a word bash may rewrite or Orchid made counts as one first" },
  { file: "authority/writes.ts", holds: "if (/^-([HLPEXsxd]+|O\\d*|j\\d+)$/.test(t)) i++;", why: "find's leading options, before its start folders: a word bash may rewrite ends them, and findHands refuses it as a folder it can't tell" },
  { file: "authority/writes.ts", holds: 'else if (t === "-D" || t === "-S") i += 2;', why: "find's leading options, before its start folders: a word bash may rewrite ends them, and findHands refuses it as a folder it can't tell" },
  { file: "authority/writes.ts", holds: "if (inner.some((a) => /\\{(", why: "fd's placeholders in its command's words, which fdRead refuses; a word bash may rewrite there counts as `{}` (holdsEach)" },
  { file: "authority/writes.ts", holds: "if (before.some((a) => /^--(base-directory|search-path)/.test(a.text)))", why: "fd's words before its command: fdExecAt stops at the first word bash may rewrite, which fdRead refuses" },
  { file: "authority/writes.ts", holds: 'const words = before.filter((a) => !a.text.startsWith("-"));', why: "fd's words before its command: fdExecAt stops at the first word bash may rewrite, which fdRead refuses" },
  { file: "authority/line-disk.ts", holds: 'return (process.platform === "win32" ? /[~$*?[{]/ : /[~$*?[{\\\\]/).test(text)', why: "a symbolic link's text read from disk (readlink), never a word bash expands: a letter Orchid would read otherwise makes it unknown" },
  // The one write-target reader (#634): it reads a word's glob source, whose marks say what bash expands.
  ...([
    ['shell/write-target.ts', 'if (rest !== "" && !rest.startsWith("/")) return undefined;'],
    ['shell/write-target.ts', 'if (/[*?[\\]{}$`]/.test(text) || driveRelative(text)) return undefined;'],
    ['shell/write-target.ts', 'const text = known.startsWith("~") ? homedir()'],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a glob source, or the text it names once mayExpandPastTilde said bash rewrites nothing in it but a leading ~ (an unmarked one is the home folder)" })),
  { file: "shell/write-target.ts", holds: 'if (name === "function" || /\\(\\)$/.test(words[0] ?? ""))', why: "a function definition on the line: mktemp may be redefined, so its folder is not trusted; a name bash rewrites can't define one" },
  { file: "shell/write-target.ts", holds: 'return (rel === "" ? self : !rel.startsWith("..")', why: "a resolved relative path" },
  { file: "shell/write-target.ts", holds: 'return rel === "" ? self : !rel.startsWith("..")', why: "a resolved relative path" },
  { file: "shell/write-target.ts", holds: "const special = (name: string) => SPECIAL.has(name) || /^(BASH|COMP_|READLINE_|HIST)/.test(name);", why: "a variable's name, never a word bash expands" },
  // The steady-line grammar (#648 review 3): BASH_COMMANDS' rules read a builtin's words only after steadyLine made the
  // line unsteady and shut the $TMPDIR gate for any word bash rewrites there (`wait -?` may be `wait -p`).
  ...([
    ["shell/write-target.ts", "const ARITH_TEST = /^-(eq|ne|lt|le|gt|ge)$/;"],
    ["shell/write-target.ts", "const NAME_TEST = /^-[vR]$/;"],
    ["shell/write-target.ts", "args.length > 0 && args.every((a, i) => new RegExp(`^[-+](?:[${letters}]+o?|o)$`)"],
    ["shell/write-target.ts", "const ops = args[0] === \"--\" ? args.slice(1) : args;"],
    ["shell/write-target.ts", "return ops.length >= 2 && !ops[0]!.startsWith(\"-\")"],
    ["shell/write-target.ts", "\"[\": { steady: (a) => !a.some((x) => NAME_TEST.test(x))"],
    ["shell/write-target.ts", "return: { steady: false, tmpdir: (a) => a.every((x) => /^\\d+$/.test(x)) },"],
    ["shell/write-target.ts", "shift: { steady: false, tmpdir: (a) => a.every((x) => /^\\d+$/.test(x)) },"],
    ["shell/write-target.ts", "test: { steady: (a) => !a.some((x) => NAME_TEST.test(x))"],
    ["shell/write-target.ts", "wait: { steady: false, tmpdir: (a) => !a.some((x) => /^-[a-zA-Z]*p/.test(x)) },"],
    ["shell/write-target.ts", "\"[[\": { steady: (a) => !a.some((x) => ARITH_TEST.test(x) || NAME_TEST.test(x))"],
    ["shell/write-target.ts", "const traces = (args: readonly string[]) => args.some((a, i) => /^-[a-z]*x/.test(a)"],
    ["shell/write-target.ts", "const printfSteady = (a: readonly string[]) => a.length === 0 || !a[0]!.startsWith(\"-\");"],
    ["shell/write-target.ts", "const opts = name === \"time\" ? /^-p$/ : name === \"command\" ? /^-[pvV]+$/ : /^$/;"],
    ["shell/write-target.ts", "while (i < words.length && !words[i]!.expands && (opts.test(words[i]!.text) || words[i]!.text === \"--\")) if (words[i++]!.text === \"--\") brea"],
    ["shell/write-target.ts", "if (name === \"command\" && args.slice(0, i).some((a) => /[vV]/.test(a))) return;"],
    ["shell/write-target.ts", "while (/^-p$/.test(ws[0]?.text ?? \"\")) ws = ws.slice(1);"],
    ["shell/write-target.ts", "if (ws[0]?.text === \"--\") ws = ws.slice(1);"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a builtin's words in steadyLine's BASH_COMMANDS rules: one bash may rewrite there made the line unsteady and shut the gate first" })),
  ...([
    ["shell/write-target.ts", "if ((e.startsWith(\"$(\") && !e.startsWith(\"$((\")) || e === \"a backtick\") continue;"],
    ["shell/write-target.ts", "if (e.startsWith(\"$'\") || e === '$\"...\"') continue;"],
    ["shell/write-target.ts", "if (!PLAIN_EXPANSION.test(e)) flag(e.startsWith(\"$((\")"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "the text of an expansion as the parser met it (Script.expansions), never a word bash still rewrites" })),
  { file: "shell/write-target.ts", holds: "else if (!rest.length && (special(name) || SHELL_READS.test(name)))", why: "a variable's name from an assignment word, never a word bash expands" },
  { file: "shell/write-target.ts", holds: "const mayExpandWord = (text: string) => /[$`*?[{]/.test(text);", why: "a word's text after a wrapper's options: any letter bash may rewrite makes it unknown (the word's source isn't kept for these)" },
  { file: "shell/write-target.ts", holds: "if (u?.code && names.every((n) => n === \"TMPDIR\") && !/[*?[]/.test(text))", why: "a refusal's shown text, to tell whether a glob may be its cause: only the wording of the refusal depends on it" },
  ...([
    ["shell/walk.ts", "else if (i > 0 && /^(-[pvV]+|--)$/.test(words[i] ?? \"\")) i++;"],
    ["shell/walk.ts", "if (keyword === \"time\") while (words.length && /^(-p|--)$/.test(words[0]!.text)) words = words.slice(1);"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "time's, command's or builtin's options before the command they run: a word bash may rewrite ends them, and as a command name it makes the place unknown (walkCommandIn)" })),
  { file: "shell/write-target.ts", holds: 'return t !== "" && !path.isAbsolute(windowsPath(t))', why: "a reading's text with the line's known variables put in, never a word bash still expands" },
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
  // Round 12: src/authority, and checks that are no prefix test (OTHER_TEST).
  ...([
    ["shell/command-name.ts", "return commandName(word) === \"orchid\" || /main\\.[jt]s$|(^|[\\\\/])cli\\.js$"],
    ["shell/command-name.ts", "if (!/[\\\\/]|^[A-Za-z]:/.test(word)) return commandName(word) === \"orchid"],
    ["supervisor/permissions.ts", "if (/^[A-Za-z_]\\w*=/.test(name)) return { problem: `\\`${name}\\` sets a variable for"],
    ["supervisor/restricted.ts", "if (/^python[0-9.]*$/.test(name)) return true;"],
    ["supervisor/restricted.ts", "return RUNNERS.test(name);"],
    ["supervisor/restricted.ts", "if (Object.keys(at.env).length || assignedVariables(words, dynamic).leng"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a command word, compared whole: one bash may rewrite equals no name, so it is judged as some other program, more strictly" })),
  ...([
    ["shell/glob.ts", "for (const name of [...dots, ...list(c)]) if (re.test(name)) next.add(c "],
    ["authority/actor.ts", "return command.startsWith(tag) || command.includes(tag) ? command : tag "],
    ["authority/actor.ts", "return command.startsWith(tag) ? command.slice(tag.length) : command;"],
    ["authority/applied.ts", "return (OWNER_SETTINGS as readonly string[]).includes(key) || key.starts"],
    ["authority/applied.ts", "return actor === DISCORD_OWNER_LABEL || kind === \"authority.owner_applie"],
    ["authority/bash.ts", "return rel === \"\" || (!rel.startsWith(\"..\") && !path.isAbsolute(rel));"],
    ["authority/bash.ts", "return rel !== \"\" && !rel.startsWith(\"..\") && !path.isAbsolute(rel);"],
    ["authority/bash.ts", "for (let d = at; d !== top && d.startsWith(top); d = path.dirname(d)) {"],
    ["authority/destructive.ts", "return rel === \"\" || (!rel.startsWith(\"..\") && !path.isAbsolute(rel));"],
    ["authority/destructive.ts", "if (rel === \".git\" || rel.startsWith(\".git/\")) return { class: \"never\", "],
    ["authority/destructive.ts", "const under = (p: string) => p === \"*\" || p === rel || p.startsWith(`${r"],
    ["authority/destructive.ts", "st.changed.filter((c) => c.status !== \"A\" && (!paths || paths.some((p) ="],
    ["authority/destructive.ts", "const lost = st.changed.filter((c) => c.status === \"A\" && (!paths.length"],
    ["authority/git-args.ts", "const s: Spec = { name: names.at(-1)!, valued: entry.endsWith(\"=\"), watc"],
    ["authority/git-args.ts", "if (n.startsWith(\"--\")) t.long.set(n, s);"],
    ["authority/git-args.ts", "const s = name.startsWith(\"--\") ? t.long.get(name) : t.short.get(name.sl"],
    ["authority/git-args.ts", "export const execOption = (name: string) => name !== \"--no-pager\" && nam"],
    ["authority/git-args.ts", "const could = [...new Set([...t.long].filter(([n]) => n.startsWith(word)"],
    ["authority/git-args.ts", "out.argv.push(...(value === undefined ? [name] : name.startsWith(\"--\") ?"],
    ["authority/git-args.ts", "else if (s.name.startsWith(\"--\")) out.argv.push(`${s.name}=${value}`);"],
    ["authority/os.ts", "const v2 = lines.find((l) => l.startsWith(\"0::\"));"],
    ["authority/os.ts", "if (mine === unit || mine.startsWith(`${unit}/`)) return \"agent\";"],
    ["authority/paths.ts", "return rel && !rel.startsWith(\"..\") && !path.isAbsolute(rel) ? rel.split"],
    ["authority/paths.ts", "match: (rel) => segments(rel)[0] === \".orchid\" && !AGENT_STATE.some((p) "],
    ["authority/paths.ts", "{ match: (rel, kind) => kind === \"worker\" && segments(rel)[0] === \".orch"],
    ["authority/places.ts", "return !!r && (target === r || target.startsWith(r + path.sep));"],
    ["authority/real-path.ts", "return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);"],
    ["authority/sandbox.ts", "const absolute = (s: string) => path.isAbsolute(s) || s.startsWith(\"~/\")"],
    ["authority/sandbox.ts", "return p === \"~\" ? home : p.startsWith(\"~/\") || (process.platform === \"w"],
    ["authority/sandbox.ts", "return k.startsWith(top) && k.slice(top.length).startsWith(partial);"],
    ["authority/actor.ts", "return t.includes(\":\") || RESERVED_NAMES.includes(t) || t.startsWith(\"owner\")"],
    ["authority/watch.ts", "const archive = q?.agent_id?.startsWith(\"archive:\") ? \" Archived files m"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "not a command word: a path Orchid resolved, a name from Orchid's own tables or config, a line a program printed, or text Orchid wrote" })),
  ...([
    ["shell/walk.ts", "if (process.platform !== \"linux\" || !/^[A-Za-z_][\\w.-]*\\$?$/.test(name))"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a ~name's user name, read only when its ~ is unmarked (homeWords); a name with a glob is no user and stays unknown" })),
  ...([
    ["shell/walk.ts", "return words[i] === \"function\" || /\\(\\)$/.test(words[i] ?? \"\") || REDEFI"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "the command word: one bash may rewrite (`al?as`) makes the place unknown first (walkCommandIn), as redefining does" })),
  ...([
    ["shell/walk.ts", "for (const m of word.matchAll(/\\$\\{[#!]?[A-Za-z_]\\w*\\[([^\\]]*)\\]/g)) if "],
  ] as const).map(([file, holds]) => ({ file, holds, why: "the text of a $ expansion, for what it assigns: expansions are read as written here, and any other may assign is ANY_VARIABLE" })),
  ...([
    ["shell/walk.ts", "dashdash = args[0] === \"--\";"],
    ["shell/walk.ts", "if (a === \"--\") {"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "builtinArgs, the one option reader for assignedVariables and steadyLine: an option word bash may rewrite reads as unknown letters (over-counting what is assigned), a name operand it may rewrite counts as ANY_VARIABLE, and steadyLine makes such a line unsteady first" })),
  { file: "shell/walk.ts", holds: 'if (e[0] === "c" && e.length === 2) return String.fromCharCode', why: "an ANSI-C escape inside `$'...'` (namesText), never a word bash still rewrites" },
  ...([
    ["shell/options.ts", "const list = could.some((c) => c === \"--include\" || c === \"--exclude\") &"],
    ["shell/options.ts", "if (a === \"--\") {"],
    ["shell/options.ts", "const negated = table.twoLetter === true && a[j] === \"-\";"],
    ["authority/remote.ts", "(could.includes(\"-f\") || could.includes(\"--file\")) && value !== undefined && REMOTE.test(value)"],
    ["supervisor/permissions.ts", "return recurses(args, GIT_WHOLE) || sub === \"grep\" || sub === \"diff\" || "],
    ["supervisor/permissions.ts", "valueProblem: (could, value) => (could.includes(\"-f\") || could.includes("],
    ["supervisor/permissions.ts", "!read.options.some((o) => o.expands || o.could.some((c) => c === \"-t\" ||"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "the option reader's own option names (`could`), read after mayStartWith and dashMayChange found bash leaves the word's option name as written, or marked `expands`" })),
  ...([
    ["shell/walk.ts", "if (o.name !== \"-C\" && o.name !== \"--work-tree\" && o.name !== \"--git-dir"],
    ["shell/walk.ts", "if (o.name === \"-C\") at = p;"],
    ["authority/base-source.ts", "const has = (args: string[], ...flags: string[]) => args.some((a) => fla"],
    ["authority/base-source.ts", "if (a.startsWith(\"-\") && a.length > 1) {"],
    ["authority/bash.ts", "const opts = args.filter((a) => a.startsWith(\"-\"));"],
    ["authority/bash.ts", "const rest = args.filter((a) => !a.startsWith(\"-\"));"],
    ["authority/bash.ts", "if (!opts.includes(\"--ff-only\") || opts.some((o) => ![\"--ff-only\", \"-q\","],
    ["authority/bash.ts", "if (sub === \"merge\") return rest.length === 1 && (rest[0] === `${remote}"],
    ["authority/bash.ts", "if (sub === \"pull\") return rest.length === 2 && rest[0] === remote && re"],
    ["authority/bash.ts", "if (sub === \"clean\") return args.some((a) => a === \"--dry-run\" || /^-[a-"],
    ["authority/bash.ts", "if (/^file:\\/\\//i.test(word)) {"],
    ["authority/bash.ts", "if (/^[a-z][a-z0-9+.-]*:\\/\\//i.test(word)) return undefined;"],
    ["authority/bash.ts", "if (!/^[A-Za-z]:/.test(word) && /^[^/\\\\]*:/.test(word)) return undefined"],
    ["authority/bash.ts", "if (/^[A-Za-z]:(?![\\\\/])/.test(word)) return { refused: `\\`${word}\\`: Gi"],
    ["authority/bash.ts", "if (/[\\\\/]/.test(word) || /^[A-Za-z]:/.test(word) || word === \".\" || wor"],
    ["authority/bash.ts", "else if (o.name.startsWith(\"--no-\")) for (const r of APPLY_REPORTS) if ("],
    ["authority/bash.ts", "return { files: plain[0] === \"create\" ? at(1) : [], dirs: [], repos: [] "],
    ["authority/bash.ts", "return { files: [], dirs: plain[0] === \"add\" ? at(1) : plain[0] === \"mov"],
    ["authority/bash.ts", "const named = plain[0] === \"add\" ? (plain[2] ?? plain[1]?.replace(/[\\\\/]"],
    ["authority/bash.ts", "return { files: [], dirs: [], repos: plain[0] === \"add\" || plain[0] === "],
    ["authority/bash.ts", "if (how === \"--config-env\" && (worktree || remote !== undefined)) return"],
    ["authority/bash.ts", "if (o.name === \"-C\") {"],
    ["authority/bash.ts", "} else if (o.name === \"--bare\") {"],
    ["authority/bash.ts", "if (o.name === \"--exec-path\") {"],
    ["authority/bash.ts", "} else if (o.name === \"-c\" || o.name === \"--config-env\") {"],
    ["authority/bash.ts", "} else if (o.name === \"--git-dir\" || o.name === \"--work-tree\") {"],
    ["authority/bash.ts", "trees.push(o.name === \"--git-dir\" && p !== UNKNOWN ? path.dirname(p) : p"],
    ["authority/bash.ts", "targets.push({ at: p, repository: o.name === \"--git-dir\" });"],
    ["authority/bash.ts", "} else if (o.name === \"--shallow-file\") {"],
    ["authority/bash.ts", "} else if (o.name !== \"--list-cmds\" && execOption(o.name)) {"],
    ["authority/bash.ts", "if (lfsKind(words2) === undefined) return `\\`git lfs${words2[0] === unde"],
    ["authority/bash.ts", "const ext = words.slice(1).find((a) => /(^|[^a-z])(ext|fd)::/i.test(a));"],
    ["authority/bash.ts", "if (o.name === \"--config\" && sub === \"clone\") {"],
    ["authority/bash.ts", "} else if (o.name === \"--prefix\" && sub === \"checkout-index\") {"],
    ["authority/bash.ts", "} else if ((o.name === \"--to\" && sub === \"lfs checkout\") || (o.name === "],
    ["authority/bash.ts", "} else if (o.name === \"--repo\" && sub === \"push\") {"],
    ["authority/bash.ts", "if (has(\"--edit\") || plain[0] === \"edit\") return \"`git config --edit` op"],
    ["authority/bash.ts", "if ((has(\"--rename-section\", \"--copy-section\") || [\"rename-section\", \"co"],
    ["authority/destructive.ts", "if (o.name !== \"-C\") continue;"],
    ["authority/destructive.ts", "const has = (...flags: string[]) => args.some((a) => flags.includes(a) |"],
    ["authority/destructive.ts", "const short = (letters: RegExp) => args.some((a) => /^-[a-zA-Z]+$/.test("],
    ["authority/destructive.ts", "if (args[0] === \"prune\") return [history(\"git worktree prune: forgets wo"],
    ["authority/destructive.ts", "if (args[0] === \"remove\") {"],
    ["authority/destructive.ts", "return args.some((a) => a.startsWith(\"--prune\")) ? [history(\"git gc --pr"],
    ["authority/destructive.ts", "if (has(\"-f\", \"--force\", \"--force-with-lease\", \"--force-if-includes\", \"-"],
    ["authority/git-args.ts", "if (word.startsWith(\"--no-\")) return [unknown(word)];"],
    ["authority/git-args.ts", "if (!w.startsWith(\"-\") || Object.hasOwn(AS_SUBCOMMAND, w)) {"],
    ["authority/git-args.ts", "const eq = w.startsWith(\"--\") ? w.indexOf(\"=\") : -1;"],
    ["authority/git-args.ts", "if (how === undefined || (eq >= 0 && how === \"none\") || (eq < 0 && how ="],
    ["authority/git-args.ts", "if (w === \"--\" && out.dashdash < 0) {"],
    ["authority/git-args.ts", "if (!options || !w.startsWith(\"-\") || w === \"-\") {"],
    ["authority/git-args.ts", "if (w === \"--end-of-options\") {"],
    ["authority/git-args.ts", "if (w.startsWith(\"--\")) {"],
    ["authority/git-line.ts", "if (problem?.startsWith(BESIDE) && (how === \"argument\" || all.length ==="],
    ["authority/git-line.ts", "if (ASSIGNS.has(name) || (name === \"printf\" && args.some((a) => /^-[a-zA"],
    ["authority/git-line.ts", "if (name === \"command\" && !/^-[vV]$/.test(args[0] ?? \"\")) return beside("],
    ["authority/git-line.ts", "if ((name === \"test\" || name === \"[\" || name === \"[[\") && args.some((a) "],
    ["authority/git-line.ts", "const arith = (i: number) => /^-(eq|ne|lt|le|gt|ge)$/.test(args[i] ?? \"\""],
    ["authority/git-line.ts", "else if (!/^[-+][euxo]+$/.test(a)) return true;"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a line that may run git is held to git-line.ts first, which refuses it unless every word is literal (`worked`), in the hook and the permission callback alike" })),
  ...([
    ["shell/walk.ts", "const searchesCdpath = (text: string) => !/^(\\/|\\\\|[A-Za-z]:|~|\\$HOME\\b|"],
    ["shell/walk.ts", "if (t === \"--\") return args.slice(i + 1);"],
    ["shell/walk.ts", "if (a.dynamic && !/^(~|\\$HOME|\\$\\{HOME\\})/.test(a.text)) return [UNKNOWN];"],
    ["shell/walk.ts", "const to = rest === undefined || rest.length > 1 ? [UNKNOWN] : rest[0]?.text === \"-\""],
    ["shell/walk.ts", "const after = c > 0 && words[c + 1]?.text === \"--\" ? c + 2 : c + 1;"],
    ["supervisor/permissions.ts", "const after = (to === undefined ? homedir() : to.text === \"-\" ? undefined"],
    ["authority/bash.ts", "const target = to === \"-\" ? UNKNOWN : expandPath(dir, to);"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "cdOperands: an operand bash may rewrite is placed UNKNOWN by literalPlace, and an option word with an expansion fails /^-[LPe@]+$/" })),
  ...([
    ["shell/walk.ts", "if (a === \"-C\" || a === \"--chdir\") goTo(local, expandPath(local.dir, w"],
    ["shell/walk.ts", "else if (a === \"-u\" || a === \"--unset\") i++;"],
    ["shell/walk.ts", "if (words[i]?.text === \"-c\" || words[i]?.text === \"--command\") return sc"],
    ["shell/walk.ts", "if ((name === \"timeout\" || name === \"nice\") && /^\\d/.test(words[i]?.text"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "walkCommandIn makes a wrapper or shell with any word bash may rewrite unknown before reading its options" })),
  ...([
    ["supervisor/permissions.ts", "check(word.includes(\"=\") && !/^[A-Za-z]:/.test(word) ? word.slice(word.indexOf(\"=\") + 1) : word);"],
    ["supervisor/permissions.ts", "if (win && !/[\\\\/]/.test(w) && !/^\\.+$/.test(w)) w = w.replace(/:.*$/, \""],
  ] as const).map(([file, holds]) => ({ file, holds, why: "Windows paths: no file name there holds a colon, so no glob expands to a drive-relative path; such text is judged as written" })),
  ...([
    ["supervisor/permissions.ts", "if (!operands && word === \"--\") {"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "an exact match on text bash never makes (`--`, `-`): a miss only reads the word as an option or operand, which pathHitInCommand judges as a path either way" })),
  ...([
    ["supervisor/permissions.ts", "if (w.includes(\"=\")) judgeAll(w.slice(w.indexOf(\"=\") + 1));"],
    ["supervisor/permissions.ts", "if (w.includes(\"=\") && !/^[/~{]/.test(w)) judgeAll(w.slice(w.indexOf(\"=\""],
  ] as const).map(([file, holds]) => ({ file, holds, why: "pathHitInCommand judges an option's attached value as a path; a word bash may turn into an option is refused before this loop (expandsToOption)" })),
  ...([
    ["supervisor/readonly.ts", "if (eq < 0 || !/^--[A-Za-z0-9][-A-Za-z0-9]*$/.test(name)) return { word:"],
    ["supervisor/readonly.ts", "if (!/^-./.test(a.text)) continue;"],
    ["supervisor/readonly.ts", "if (/^--./.test(a.text)) {"],
    ["supervisor/readonly.ts", "if (!a.text.includes(\"=\") && takesValue(a.text)) {"],
    ["supervisor/readonly.ts", "if (a === \"--\") break;"],
    ["supervisor/readonly.ts", "if (words.includes(a)) return advice;"],
    ["supervisor/readonly.ts", "if (a === \"--\") {"],
    ["supervisor/readonly.ts", "const scripts = parsed.values.filter((v) => v.option === \"-e\" || v.optio"],
    ["supervisor/readonly.ts", "if (a === \"--\") break;"],
    ["supervisor/readonly.ts", "if (a === \"--\") {"],
    ["supervisor/readonly.ts", "while (i < args.length && FIND_LEADING.test(args[i]!)) i++;"],
    ["supervisor/readonly.ts", "if (a === \"-\") return JQ_ADVICE;"],
    ["supervisor/readonly.ts", "return program !== undefined && JQ_REACHES.test(program.text) ? JQ_ADVIC"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a read-only program's words: its check refuses first any word bash may rewrite where an option, a value, its script or its program stands (expandingOptionWord, parseOptions, round 12)" })),
  ...([
    ["supervisor/readonly.ts", "const findFollows = (args: string[]) => maySet(\"find\", args.map(literalW"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "find's followsLinks: pathHitInCommand refuses a word bash may turn into an option of find first (expandsToOption), configured runs too, and findCheck refuses it in every place" })),
  ...([
    ["supervisor/restricted.ts", "if (INSTALLS.test(text)) return { what: \"installs or runs packages from "],
    ["supervisor/restricted.ts", "if (INLINE.test(text)) return { what: \"runs a program written inline in "],
    ["supervisor/restricted.ts", "if (NETWORK.test(text)) return { what: \"reaches the network\", risk: \"can"],
    ["supervisor/restricted.ts", "if (/^git /.test(text)) {"],
    ["supervisor/restricted.ts", "if (/^git (add|commit|switch|checkout -b|branch [^-]|stash( push)?$|merg"],
    ["supervisor/restricted.ts", "const fd = /^\\d+$|^-$/.test(r.target.text) && r.op.includes(\"&\");"],
    ["supervisor/restricted.ts", "if (r.op.includes(\">\") && !fd && !/^\\/dev\\/(null|stdout|stderr)$/.test(r"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "restricted mode: the words the owner's question describes (risk) or a redirect target, which outside() refuses when it cannot place it; a command that is asked anyway" })),
  ...([
    ["authority/bash.ts", "if (p === UNKNOWN) return /(^|\\/)\\.orchid(\\/|$)/.test(word);"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "underOrchid runs after writtenProblem judged the same word (ln's target) by every path it may be, or holdsProtected refused a hard link's source Orchid cannot place" })),
  ...([
    ["authority/bash.ts", "const positional = (args: string[]) => args.filter((a) => !a.startsWith("],
  ] as const).map(([file, holds]) => ({ file, holds, why: "cd's operand and a hard link's sources: an option word bash may rewrite is dropped, so a worker's cd reads as cd to its home, which leaves() refuses; ln and cp ran optionMayHide first" })),
  ...([
    ["authority/writes.ts", "if (t === \"--\") {"],
    ["authority/writes.ts", "if (a.made || t === \"-\" || !t.startsWith(\"-\")) {"],
    ["authority/writes.ts", "if (t.startsWith(\"--\")) {"],
    ["authority/writes.ts", "const could = all.includes(name) ? [name] : name.length >= 3 ? all.filter((l) => l.startsWith(name))"],
    ["authority/writes.ts", "const end = args.findIndex((a) => a.text === \"--\" && !a.made);"],
    ["authority/writes.ts", "return [...before.filter((a) => a.made || a.text === \"-\" || !a.text.startsWith(\"-\")),"],
    ["authority/writes.ts", "perl: (a) => (a.some((x) => /^-[a-zA-Z]*i/.test(x.text)) ? plainOperands(a) : []),"],
    ["authority/writes.ts", "ex: (a) => readSimple(a, { valued: \"cSTuwWi\", long: [] }).operands.filter((o) => !o.text.startsWith(\"+\")),"],
    ["authority/writes.ts", "runs.push({ primary: t, program, args: inner.slice(1), words: inner.map((x) => x.text).join(\" \"), cwd: t === \"-execdir\" || t === \"-okdir\" ? \"found\" : \"runner\" });"],
    ["authority/writes.ts", "if (writing) out.push(...given(read.options, [\"-f\", \"--file\"]).map(valueArg).filter((v) => v.text !== \"-\"));"],
    ["authority/writes.ts", "const zipList = (t: string) => /^-[A-Za-z0-9]*[ix]$/.test(t)"],
    ["authority/writes.ts", "const next = args.findIndex((a, i) => i > list && a.text.startsWith(\"-\") && a.text !== \"-\");"],
    ["authority/writes.ts", "if (archive && archive.text !== \"-\") {"],
    ["authority/writes.ts", "if (a.text === \"--\") {"],
    ["authority/writes.ts", "if (a.made || a.text === \"-\" || !a.text.startsWith(\"-\")) operands.push(a);"],
    ["authority/writes.ts", "else if (/^-[cglnosR][A-Za-z]*$/.test(a.text) || /^-(len|seek|name|offset|cols|groupsize)$/.test(a.text)) i++;"],
    ["authority/writes.ts", "if (options.some((o) => o.could.includes(\"--dry-run\"))) return [];"],
    ["authority/writes.ts", "const always = rsync && (/\\/$/.test(t.text) || sources.length > 1 || relative || mkpath);"],
    ["authority/writes.ts", "return args.filter((x) => x.text.startsWith(\"of=\")).map((x) => ({ text: x.text.slice(3)"],
    ["authority/writes.ts", "if (named === undefined && /[wWe]/.test(script)) return"],
    ["authority/writes.ts", "if (!suffix.text.includes(\"*\")) {"],
    ["authority/bash.ts", "if (name === \"env\" && args.some((a) => /^-[a-zA-Z]*[ui]|^--unset|^--igno"],
    ["authority/bash.ts", "for (let i = 0; name === \"env\" && i < args.length && /^-|^\\w+=/.test(arg"],
    ["authority/bash.ts", "const to = a === \"-C\" || a === \"--chdir\" ? args[++i] : /^(?:-C|--chdir=)"],
    ["authority/bash.ts", "if (/^-[uS]$|^--(unset|split-string)$/.test(a)) i++;"],
    ["authority/bash.ts", "const exports = name === \"export\" || name === \"unset\" || (DECLARES.has(n"],
    ["authority/bash.ts", "if (orchidVar || (exports && (assigned.some((a) => a === ANY_VARIABLE ||"],
    ["authority/bash.ts", "if (name === \"set\" && args.some((a, i) => /^-[a-zA-Z]*a/.test(a) || (a ="],
  ] as const).map(([file, holds]) => ({ file, holds, why: "authority/bash.ts commandProblem refuses first a word bash may turn into an option of env, the variable builtins and the writers (optionMayHide, over every word of the write table's programs, find's -exec command too; readOnlyProblem runs its option-position checks before the write table), and judges each written word by every path it may be (writtenProblem)" })),
  ...([
    ["authority/bash.ts", "const met = protectedNames(ownerDirection(scope.root)).flatMap((n) => meetName(part, n) ?? []).map((name) => ({ name, dotglob: name.startsWith"],
    ["authority/bash.ts", "const written = plain.startsWith(\".\") || plain.startsWith(`${LIT}.`);"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a protected name from paths.ts, and whether a glob writes its leading dot: the wording and order of the names meetName already matched, never whether a name is judged" })),
  ...([
    ["authority/bash.ts", "const orchidVar = assigned.find((a) => a === ANY_VARIABLE || /^ORCHID_/."],
  ] as const).map(([file, holds]) => ({ file, holds, why: "assignedVariables' names (walk.ts): a name bash may rewrite is ANY_VARIABLE" })),
  ...([
    ["authority/destructive.ts", '["rm", "rmdir", "unlink"].includes(name) || (name === "find"'],
    ["authority/destructive.ts", 'const findDeletes = (args: string[])'],
    ["authority/destructive.ts", 'if (files === undefined && (unlisted ||'],
    ["authority/destructive.ts", 'if (unlisted && ((BLIND.has(name)'],
    ["authority/destructive.ts", 'if (name === "tee" || (name === "sed"'],
    ["authority/destructive.ts", 'else if (unlisted && name === "tee"'],
    ["authority/destructive.ts", 'else if (scope.unlisted && file === undefined && /'],
    ["authority/destructive.ts", '} else if (name === "rsync" && (unlisted ||'],
    ["authority/destructive.ts", '"rsync --delete into" : "rsync into"'],
    ["authority/destructive.ts", 'if (unlisted && args.some((a) => /^-[a-zA-Z]*t|'],
    ["authority/destructive.ts", 'const into = args.includes("-T")'],
    ["authority/destructive.ts", "const positional = (args: string[]) => args.filter((a) => !a.startsWith("],
    ["authority/destructive.ts", "else if (name === \"truncate\") for (const w of positional(args).filter((_"],
    ["authority/destructive.ts", "for (const w of args.slice(0, Math.max(1, args.findIndex((a) => a.starts"],
    ["authority/destructive.ts", "} else if ((name === \"mv\" || name === \"cp\") && !args.includes(\"-n\") && !"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "destructive.ts commandVerdicts asks first about a deleter with a word bash may turn into an option (DELETERS); an operand with a glob does not resolve (resolvePath) and is asked about" })),
  ...([
    ["authority/sandbox.ts", "const raw = file === \"~\" ? globEscape(home) : file.startsWith(\"~/\") || ("],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a glob source: an unmarked leading ~ is the home folder" })),
  // Round 15: the same-line disk rule and the per-process links.
  ...([
    ["authority/bash.ts", 'if (rel.startsWith("..") || path.isAbsolute(rel)) continue;'],
    // Round 16: a placed path's parts, as processPath and LineDisk.through read them.
    ["authority/real-path.ts", 'if (s[0] === "dev") return s[1] === "fd" || (use === "write" && s[1] === "stdin");'],
    ["authority/real-path.ts", 'if (use === "write" ? WRITE_STREAMS.test(text) : STREAMS.test(text)) return false;'],
    ["authority/line-disk.ts", 'if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) out.push({ path: rel === "" ? l.to : l.to + path.sep + rel, whole: false });'],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a placed path's parts (expandPath, path.relative), not a command word" })),
  // From main (#296): sandbox paths and the agent's printed output, read after a command ran; no permission decision.
  ...([
    ["supervisor/supervisor.ts", "const under = (p: string, dir: string) => p === dir || p.startsWith(dir + path.posix.sep);"],
    ["authority/sandbox.ts", "const inside = (p: string, dir: string) => p.startsWith(dir + path.sep);"],
    ["authority/sandbox.ts", 'const expand = (word: string) => posix.resolve(word.startsWith("~") ? posix.join(home, word.slice(1)) : word);'],
    ["authority/sandbox.ts", "const under = (p: string, dir: string) => p === dir || p.startsWith(dir + posix.sep);"],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a resolved path compared with a folder, or a path word in a command's output read after it ran (the hidden-read record), never a word judged before it runs" })),
  // #343: the configured roadmap path from the owner's config, and the protected files under a folder.
  ...([
    ["authority/owner-files.ts", 'return rel.startsWith("./") ? rel.slice(2) : rel;'],
    ["authority/owner-files.ts", 'const inside = rel !== "" && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel);'],
    ["authority/paths.ts", 'return owner.roadmaps.find((f) => pathKey(f, fold).startsWith(folder));'],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a path from the owner's config or the protected list, compared with a folder or normalized: never a command word" })),
  ...([
    ["authority/bash.ts", 'const base = prefix === "" ? (source.source.startsWith("/") ? "/" : dir) : expandPath(dir, prefix);'],
    ["authority/line-disk.ts", 'if (k === 0 && !alt.startsWith("/")) {'],
  ] as const).map(([file, holds]) => ({ file, holds, why: "a glob source whose first part bash may rewrite: a leading / is never rewritten" })),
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
    const unlisted = all.filter((l) => WORD_TEST(l.text) && !USES_HELPER.test(l.text) && !ALLOWED.some((a) => a.file === l.file && l.text.includes(a.holds)));
    if (process.env.GUARD_DUMP) writeFileSync(process.env.GUARD_DUMP, JSON.stringify(unlisted.map((l) => ({ file: l.file, text: l.text.trim() }))));
    expect(unlisted.map((l) => `src/${l.file}:${l.n}: ${l.text.trim().slice(0, 140)}`)).toEqual([]);
  });

  it("lists nothing that is no longer there", () => {
    const stale = ALLOWED.filter((a) => !all.some((l) => l.file === a.file && l.text.includes(a.holds) && WORD_TEST(l.text)));
    expect(stale.map((a) => `${a.file}: ${a.holds}`)).toEqual([]);
  });

  it("finds the checks it guards (not vacuous)", () => {
    expect(all.filter((l) => USES_HELPER.test(l.text)).length).toBeGreaterThan(10);
  });
});
