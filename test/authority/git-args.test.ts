import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseGitArgs } from "../../src/authority/git-args.js";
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
  "clone --upload-p=<program>": { cwd: (f) => f.tmp, argv: (f, x) => ["clone", "-q", `--upload-p=touch ${x}; git-upload-pack`, f.repo, "c2"], wrote: (x) => x, says: { option: "--upload-pack", value: null } },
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

/** The subcommands the git check reads positionally or by option, as `git <these> -h` lists their options. */
const HELP = ["clone", "init", "worktree add", "remote add", "push", "fetch", "pull", "ls-remote", "checkout", "restore", "rm", "checkout-index", "archive", "format-patch", "merge-file", "pack-objects", "mailinfo", "config set", "branch", "rebase", "grep", "bugreport", "diagnose"];

describe.skipIf(!hasGit)("the tokenizer's option tables match `git <cmd> -h` (#164)", () => {
  it.each(HELP)("git %s: an option takes the next word exactly when git's help says it takes a value", (cmd) => {
    const words = cmd.split(" ");
    const help = spawnSync("git", [...words, "-h"], { encoding: "utf8" });
    const lines = `${help.stdout}${help.stderr}`.split("\n");
    let checked = 0;
    for (const line of lines) {
      const m = /^ {4}(?:-([A-Za-z0-9])(?:, )?)?(?:--(?:\[no-\])?([a-z][a-z0-9-]*))?( <|\[?=)?/.exec(line);
      if (!m || (!m[1] && !m[2])) continue;
      const valued = m[3] === " <";
      for (const word of [m[2] ? `--${m[2]}` : undefined, m[1] ? `-${m[1]}` : undefined]) {
        if (!word) continue;
        const parsed = parseGitArgs([...words.slice(1), word, "W"], words[0]);
        expect(parsed.plain.includes("W"), `git ${cmd} ${word} ${valued ? "takes" : "takes no"} value`).toBe(!valued);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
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
    const head = parseGitArgs(["-C", "/a", "-ccore.x=y", "--git-dir=/g", "--no-pager", "log", "-p"]);
    expect(head.options).toEqual([{ name: "-C", value: "/a" }, { name: "-c", value: "core.x=y" }, { name: "--git-dir", value: "/g" }, { name: "--no-pager" }]);
    expect(head.end).toBe(5);
  });
});
