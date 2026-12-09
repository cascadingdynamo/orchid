import { spawnSync } from "node:child_process";
import { budget } from "../time-budget.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/bash.js";
import { execOption, GIT_COMMANDS, isWatched, parseGitArgs } from "../../src/authority/git-args.js";
import { git, tempDir, tempRepo } from "../helpers.js";

// #164 review: the git check matched options by exact spelling, but git reads its arguments
// differently: unique prefixes of long options, bundled short flags, attached short values and
// options that take a value for one subcommand and not another. One tokenizer reads them as git does.

const hasGit = spawnSync("git", ["--version"]).status === 0;

/** A repository with two commits and a branch `side`, and a clone of it (which has origin/side). */
function fixture() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "README.md"), "two\n");
  git(repo, "commit", "-qam", "two");
  git(repo, "branch", "side");
  const tmp = tempDir();
  const clone = path.join(tmp, "clone");
  git(tmp, "clone", "-q", repo, clone);
  const template = path.join(tmp, "template");
  mkdirSync(template);
  writeFileSync(path.join(template, "marker"), "x");
  return { repo, clone, tmp, template };
}

type Fixture = ReturnType<typeof fixture>;
/** What the tokenizer must report git writes to `$X`: an option and its value, or the n-th positional of the subcommand. */
/** `value` defaults to `$X`; null checks the name only. */
type Says = { option: string; value?: string | null } | { plain: number };

interface Case {
  cwd: (f: Fixture) => string;
  argv: (f: Fixture, x: string) => string[];
  /** Where git really writes, given `$X`. */
  wrote: (x: string) => string;
  says: Says;
}

/** Commands real git accepts, each writing under `$X` (checked by running git). */
const accepted: Record<string, Case> = {
  "init --sepa=<dir>": { cwd: (f) => f.tmp, argv: (_, x) => ["init", "-q", "--sepa=" + x, "w1"], wrote: (x) => x, says: { option: "--separate-git-dir" } },
  "init --sepa <dir>": { cwd: (f) => f.tmp, argv: (_, x) => ["init", "-q", "--sepa", x, "w2"], wrote: (x) => x, says: { option: "--separate-git-dir" } },
  "init --temp=<dir>": { cwd: (f) => f.tmp, argv: (f, x) => ["init", "-q", "--temp=" + f.template, x], wrote: (x) => path.join(x, ".git", "marker"), says: { option: "--template", value: null } },
  "clone --sepa=<dir>": { cwd: (f) => f.tmp, argv: (f, x) => ["clone", "-q", "--sepa=" + x, f.repo, "c1"], wrote: (x) => x, says: { option: "--separate-git-dir" } },
  // Git runs the program through sh, which reads an unquoted `\` as an escape: on Windows the path goes with forward slashes.
  "clone --upload-p=<program>": { cwd: (f) => f.tmp, argv: (f, x) => ["clone", "-q", `--upload-p=touch ${x.replace(/\\/g, "/")}; git-upload-pack`, f.repo, "c2"], wrote: (x) => x, says: { option: "--upload-pack", value: null } },
  "clone -c<key>=<value> (attached)": { cwd: (f) => f.tmp, argv: (f, x) => ["clone", "-q", `-cinit.marker=${x}`, f.repo, x], wrote: (x) => x, says: { option: "--config", value: "init.marker=$X" } },
  "checkout-index --pre=<dir>": { cwd: (f) => f.repo, argv: (_, x) => ["checkout-index", "-a", "--pre=" + x + "/"], wrote: (x) => path.join(x, "README.md"), says: { option: "--prefix", value: "$X/" } },
  "format-patch -qo <dir> (bundled)": { cwd: (f) => f.repo, argv: (_, x) => ["format-patch", "-qo", x, "HEAD~1"], wrote: (x) => x, says: { option: "--output-directory" } },
  "format-patch -qo<dir> (bundled, attached)": { cwd: (f) => f.repo, argv: (_, x) => ["format-patch", "-qo" + x, "HEAD~1"], wrote: (x) => x, says: { option: "--output-directory" } },
  "worktree add --track -b <branch> <path>": { cwd: (f) => f.repo, argv: (_, x) => ["worktree", "add", "-q", "--track", "-b", "nb", x, "side"], wrote: (x) => x, says: { plain: 1 } },
  "worktree add --track <path> (a remote branch)": { cwd: (f) => f.clone, argv: (_, x) => ["worktree", "add", "-q", "--track", x, "side"], wrote: (x) => x, says: { plain: 1 } },
  "push --rep=<repo>": { cwd: (f) => f.repo, argv: (f, x) => (git(f.tmp, "init", "-q", "--bare", x), ["push", "-q", "--rep=" + x, "--all"]), wrote: (x) => path.join(x, "refs", "heads", "side"), says: { option: "--repo" } },
};

/** Spellings real git refuses: the tokenizer still reads them as the option they abbreviate (fail closed). */
const refusedByGit: Record<string, Case> = {
  "format-patch --output-d=<dir> (git does not abbreviate revision options)": { cwd: (f) => f.repo, argv: (_, x) => ["format-patch", "--output-d=" + x, "HEAD~1"], wrote: (x) => x, says: { option: "--output-directory" } },
  "archive -vo <file> (git archive does not bundle -o)": { cwd: (f) => f.repo, argv: (_, x) => ["archive", "-vo", x, "HEAD"], wrote: (x) => x, says: { option: "--output" } },
  "archive --out=<file>": { cwd: (f) => f.repo, argv: (_, x) => ["archive", "--out=" + x, "HEAD"], wrote: (x) => x, says: { option: "--output" } },
};

function expectSays(argv: string[], says: Says, x: string) {
  const [sub, ...rest] = argv;
  const parsed = parseGitArgs(rest, sub);
  if ("plain" in says) {
    expect(parsed.plain[says.plain], argv.join(" ")).toBe(x);
  } else {
    if (says.value === null) expect(parsed.options.map((o) => o.name), argv.join(" ")).toContain(says.option);
    else expect(parsed.options, argv.join(" ")).toContainEqual({ name: says.option, value: (says.value ?? "$X").replaceAll("$X", x) });
  }
}

describe.skipIf(!hasGit)("the git argument tokenizer reads arguments as real git does (#164)", () => {
  it.each(Object.entries(accepted))("%s: git writes there, and the tokenizer says so", (_, c) => {
    const f = fixture();
    const x = path.join(f.tmp, "X");
    const argv = c.argv(f, x);
    const run = spawnSync("git", argv, { cwd: c.cwd(f), encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(c.wrote(x)), `git wrote ${c.wrote(x)}`).toBe(true);
    expectSays(argv, c.says, x);
  });

  it.each(Object.entries(refusedByGit))("%s: git refuses it, the tokenizer still reads the option", (_, c) => {
    const f = fixture();
    const x = path.join(f.tmp, "X");
    const argv = c.argv(f, x);
    const run = spawnSync("git", argv, { cwd: c.cwd(f), encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(existsSync(c.wrote(x))).toBe(false);
    expectSays(argv, c.says, x);
  });
});

/**
 * The subcommands the git check reads positionally or by option, and how to ask git for their
 * options: `git <help> -h` (the submodule script hands each action to `submodule--helper`).
 */
const HELP: { cmd: string; help?: string }[] = [
  ...["clone", "init", "worktree add", "remote add", "push", "fetch", "pull", "ls-remote", "checkout", "restore", "rm", "checkout-index", "archive", "format-patch", "merge-file", "pack-objects", "mailinfo", "config set", "branch", "rebase", "grep", "bugreport", "diagnose", "bundle create", "mailsplit", "index-pack", "apply", "am"].map((cmd) => ({ cmd })),
  ...["add", "update", "set-branch", "summary"].map((a) => ({ cmd: `submodule ${a}`, help: `submodule--helper ${a}` })),
];

/** Option names (or value placeholders) that could be a program git runs or a path it writes or reads as config. */
const SENSITIVE = /exec|pager|cmd|program|upload|receive|output|template|dir|file|config/;

/**
 * Options whose names match SENSITIVE but name nothing git writes or runs, each looked at: files git
 * only reads, and paths inside an archive or a patch.
 */
const NOT_WRITTEN: Record<string, string> = {
  // Keyed `<subcommand> <option>`; `*` is any subcommand.
  "* --pathspec-file-nul": "a flag: how --pathspec-from-file (watched) is split",
  "apply --directory": "a folder inside the patch's paths: agents only report on a patch (bash.ts)",
  "am --directory": "a folder inside the patch's paths: agents only step an am session git holds (bash.ts)",
  "archive --add-file": "archive reads it into the archive",
  "archive --add-virtual-file": "archive puts its text into the archive",
  "format-patch --numbered-files": "a flag: format-patch names its files by number",
  "format-patch --filename-max-length": "a length",
  "format-patch --description-file": "format-patch reads the cover letter's description from it",
  "format-patch --signature-file": "format-patch reads the signature from it",
  "grep --files-with-matches": "a flag: grep lists names",
  "grep --files-without-match": "a flag: grep lists names",
  "grep -f": "grep reads patterns from it",
  "submodule --files": "a flag: submodule summary compares the index with the submodule",
};

/** A word from a usage line: `-x <v>` or `--x <v>` (a value in the next word), `--x=<v>`, `-x<v>` (attached only), `--x[=<v>]`, or none. */
function usageOptions(text: string) {
  const out: { name: string; valued: "next" | "attached" | "none"; placeholder: string }[] = [];
  for (const m of text.matchAll(/(?<=^|[\s[(|])(--?[A-Za-z0-9][A-Za-z0-9-]*)(\[?=<[^>]*>| <[^>]*>|<[^>]*>)?(?=$|[\s\])|.])/gm)) {
    const v = m[2] ?? "";
    out.push({ name: m[1]!, valued: v.startsWith(" ") ? "next" : v ? "attached" : "none", placeholder: v.replace(/[[\]=<> ]/g, "") });
  }
  return out;
}

describe.skipIf(!hasGit)("the tokenizer's option tables match `git <cmd> -h` (#164)", () => {
  it.each(HELP)("git $cmd: an option takes the next word exactly when git's help says it takes a value, and every sensitive one is watched", ({ cmd, help }) => {
    const words = cmd.split(" ");
    const run = spawnSync("git", [...(help ?? cmd).split(" "), "-h"], { encoding: "utf8" });
    const text = `${run.stdout}${run.stderr}`;
    const lines = text.split("\n");
    const found: { word: string; valued: boolean | undefined; placeholder: string }[] = [];
    for (const line of lines) {
      // A value is shown as ` <name>`, ` (a|b)` or ` ...`; `[=<v>]` is attached only.
      const m = /^ {4}(?:-([A-Za-z0-9])(?:, )?)?(?:--(?:\[no-\])?([a-z][a-z0-9-]*))?( <([^>]*)>| \([^)]*\)| \.\.\.|\[?=)?/.exec(line);
      if (!m || (!m[1] && !m[2])) continue;
      for (const word of [m[2] ? `--${m[2]}` : undefined, m[1] ? `-${m[1]}` : undefined]) if (word) found.push({ word, valued: m[3] !== undefined && /^ [<(.]/.test(m[3]), placeholder: m[4] ?? "" });
    }
    // Commands that read their options by hand list them only in the usage line.
    if (!found.length) {
      const usage = lines.filter((l) => /^(usage|   or):/.test(l)).join(" ");
      for (const o of usageOptions(usage)) found.push({ word: o.name, valued: o.valued === "next" ? true : o.valued === "none" ? false : undefined, placeholder: o.placeholder });
    }
    expect(found.length).toBeGreaterThan(0);
    const sensitive: string[] = [];
    for (const { word, valued, placeholder } of found) {
      const parsed = parseGitArgs([...words.slice(1), word, "W"], words[0]);
      // An attached-only value (`-o<dir>`) may be read either way: reading the next word too fails closed.
      if (valued !== undefined && !found.some((f) => f.word === word && f.valued !== valued)) expect(parsed.plain.includes("W"), `git ${cmd} ${word} ${valued ? "takes" : "takes no"} value`).toBe(!valued);
      const name = parsed.options[0]?.name ?? word;
      if (!SENSITIVE.test(word.slice(word.startsWith("--") ? 2 : 1)) && !SENSITIVE.test(placeholder)) continue;
      if (isWatched(words[0]!, name) || execOption(name) || [`${words[0]} ${name}`, `* ${name}`].some((k) => Object.hasOwn(NOT_WRITTEN, k))) continue;
      sensitive.push(`${word} <${placeholder}>`);
    }
    expect(sensitive, `git ${cmd}: options that may name a program or a path, neither watched nor looked at`).toEqual([]);
  });
});

/** The installed git's own options: every `--x` string in its binary that git accepts before a subcommand, and whether it takes the next word. */
function installedGlobalOptions(): Map<string, boolean> {
  const exec = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim();
  const candidates = new Set<string>();
  const usage = spawnSync("git", ["-h"], { encoding: "utf8" });
  for (const m of `${usage.stdout}${usage.stderr}`.matchAll(/(?<=[[| ])(--?[A-Za-z][A-Za-z-]*)/g)) candidates.add(m[1]!);
  for (const name of ["git", "git.exe"]) {
    const bin = path.join(exec, name);
    if (!existsSync(bin)) continue;
    for (const m of readFileSync(bin).toString("latin1").matchAll(/\0(--?[a-zA-Z][a-zA-Z0-9-]*)=?(?=\0)/g)) candidates.add(m[1]!);
  }
  const out = new Map<string, boolean>();
  const cwd = tempDir();
  for (const o of candidates) {
    const run = spawnSync("git", [o, "Xyzzy", "version"], { encoding: "utf8", cwd });
    const text = `${run.stdout}${run.stderr}`;
    if (/unknown option/.test(text)) continue;
    out.set(o, !text.includes("'Xyzzy' is not a git command"));
  }
  return out;
}

describe.skipIf(!hasGit)("git's own options and commands match the installed git (#164 review)", () => {
  it("every option the installed git takes before the subcommand is read, with or without a value as git reads it", () => {
    // These print something and stop, or are the subcommand: what follows them is not an option.
    const stops = new Set(["--exec-path", "--html-path", "--man-path", "--info-path", "-h", "--help", "-v", "--version", "--list-cmds"]);
    const found = installedGlobalOptions();
    expect(found.size).toBeGreaterThan(10);
    for (const [option, valued] of found) {
      const head = parseGitArgs([option, "W", "status"]);
      if (["-h", "--help", "-v", "--version"].includes(option)) {
        expect(head.end, option).toBe(0);
        continue;
      }
      expect(head.unknown, `git ${option} is read`).toEqual([]);
      if (!stops.has(option)) expect(head.end, `git ${option} ${valued ? "takes" : "takes no"} value`).toBe(valued ? 2 : 1);
    }
  }, budget(60_000, "asks the installed git about every option it takes, one git per option"));

  // Each git release (and Git for Windows: `git survey`) adds built-ins. The check fails closed on
  // one it does not know (#210), so a new built-in is refused until it is read, not let through.
  it("refuses a built-in command of the installed git that it does not know", () => {
    const builtins = spawnSync("git", ["--list-cmds=builtins"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    expect(builtins.length).toBeGreaterThan(50);
    const repo = tempRepo();
    for (const c of [...builtins.filter((b) => !GIT_COMMANDS.has(b)), "some-new-builtin"]) {
      expect(shellAuthorityProblem(`git ${c}`, { kind: "orchestrator", root: repo, cwd: repo }), `git ${c}`).toMatch(/not a git command Orchid knows/);
    }
  });
});

describe("the git argument tokenizer", () => {
  it("reads --x=v and --x v alike, and an unknown option takes no value", () => {
    expect(parseGitArgs(["--depth=1", "src", "dst"], "clone").plain).toEqual(["src", "dst"]);
    expect(parseGitArgs(["--depth", "1", "src", "dst"], "clone").plain).toEqual(["src", "dst"]);
    expect(parseGitArgs(["--no-such-thing", "src", "dst"], "clone").plain).toEqual(["src", "dst"]);
    expect(parseGitArgs(["--bran", "main", "src", "dst"], "clone").options).toContainEqual({ name: "--branch", value: "main" });
  });

  it("reads an option's value per subcommand: --track takes one in remote, none in worktree", () => {
    expect(parseGitArgs(["add", "--track", "/x", "side"], "worktree").plain).toEqual(["add", "/x", "side"]);
    expect(parseGitArgs(["add", "--track", "main", "up", "/x"], "remote").plain).toEqual(["add", "up", "/x"]);
    expect(parseGitArgs(["--orphan", "new", "a"], "checkout").plain).toEqual(["a"]);
    expect(parseGitArgs(["add", "--orphan", "/x"], "worktree").plain).toEqual(["add", "/x"]);
  });

  it("treats a prefix that could be a watched option as that option (fail closed)", () => {
    // `--o` is --output or --output-directory for format-patch: both are read.
    const names = parseGitArgs(["--o", "/x", "HEAD"], "format-patch").options.map((o) => o.name);
    expect(names).toEqual(expect.arrayContaining(["--output-directory"]));
    expect(parseGitArgs(["--upl=x", "a"], "fetch").options).toContainEqual({ name: "--upload-pack", value: "x" });
    expect(parseGitArgs(["--upl=x"], "some-new-command").options).toContainEqual({ name: "--upload-pack", value: "x" });
  });

  it("splits bundled short flags and attached values", () => {
    expect(parseGitArgs(["-qo/x", "HEAD"], "format-patch").options).toEqual([{ name: "-q" }, { name: "--output-directory", value: "/x" }]);
    expect(parseGitArgs(["-ccore.x=y", "a", "b"], "clone").options).toEqual([{ name: "--config", value: "core.x=y" }]);
    expect(parseGitArgs(["-ix", "cmd", "HEAD~1"], "rebase").options).toContainEqual({ name: "--exec", value: "cmd" });
  });

  it("stops reading options at -- and --end-of-options", () => {
    const dashed = parseGitArgs(["HEAD", "--", "-o", "a"], "checkout");
    expect(dashed.plain).toEqual(["HEAD", "-o", "a"]);
    expect(dashed.dashdash).toBe(1);
    const ended = parseGitArgs(["--end-of-options", "-b", "--", "x"], "checkout");
    expect(ended.options).toEqual([]);
    expect(ended.plain).toEqual(["-b", "x"]);
    expect(ended.dashdash).toBe(1);
  });

  it("reads git's own options up to the subcommand", () => {
    const head = parseGitArgs(["-C", "/a", "-c", "core.x=y", "--git-dir=/g", "--no-pager", "log", "-p"]);
    expect(head.options).toEqual([{ name: "-C", value: "/a" }, { name: "-c", value: "core.x=y" }, { name: "--git-dir", value: "/g" }, { name: "--no-pager" }]);
    expect(head.end).toBe(6);
    expect(head.unknown).toEqual([]);
  });

  it("reads git's own options by exact name, as git does: --attr-source takes a value, an unknown one is reported (#164 review)", () => {
    const attr = parseGitArgs(["--attr-source", "HEAD", "-c", "core.fsmonitor=./planted", "status"]);
    expect(attr.options).toEqual([{ name: "--attr-source", value: "HEAD" }, { name: "-c", value: "core.fsmonitor=./planted" }]);
    expect(attr.end).toBe(4);
    expect(parseGitArgs(["--attr-source=HEAD", "-C", ".orchid/backup.git", "update-ref"]).end).toBe(3);
    expect(parseGitArgs(["--shallow-file", "x", "log"]).end).toBe(2);
    // Git refuses each of these: no prefixes, no attached short values, no bundling, no `--`.
    for (const w of ["--attr", "--git-d=/g", "-ccore.x=y", "-C/a", "-pP", "--", "--bare=x", "--list-cmds", "--bogus"]) expect(parseGitArgs([w, "status"]).unknown, w).toEqual([w]);
    // -h and --version are the subcommand.
    expect(parseGitArgs(["-c", "a.b=c", "--help", "log"]).end).toBe(2);
    expect(parseGitArgs(["--exec-path", "status"]).options).toEqual([{ name: "--exec-path" }]);
    expect(parseGitArgs(["--exec-path=/x", "status"]).options).toEqual([{ name: "--exec-path", value: "/x" }]);
  });

  it("reads the submodule script's --ref-format with a value, so `add`'s path stays its path (#164 review)", () => {
    expect(parseGitArgs(["add", "--ref-format", "files", "https://example.com/x.git", "sub"], "submodule").plain).toEqual(["add", "https://example.com/x.git", "sub"]);
    expect(parseGitArgs(["summary", "-n", "3", "HEAD"], "submodule").plain).toEqual(["summary", "HEAD"]);
  });

  it("reads git 2.56's `branch --delete-merged <pattern>` and `--forked <branch>` with their values (CI's git lists them; older ones do not)", () => {
    expect(parseGitArgs(["--delete-merged", "main", "x"], "branch").plain).toEqual(["x"]);
    expect(parseGitArgs(["--forked", "main", "x"], "branch").plain).toEqual(["x"]);
    expect(parseGitArgs(["--dry-run", "x"], "branch").plain).toEqual(["x"]);
  });
});
