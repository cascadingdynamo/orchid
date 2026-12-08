import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentRepoGit, execGit, spawnGit } from "../../src/git/daemon-git.js";
import { IN_PLACE } from "../../src/git/safe.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { latestSnapshot, restoreFiles, snapshotWorktree, worktreeKey } from "../../src/backup/index.js";
import { bashPath, git, tempDir, tempRepo } from "../helpers.js";

/**
 * PR #283 round 4 (Part of #317, class 2): git with an agent's place as its work tree must never
 * start a child git in a nested repository or a submodule, whose config an agent writes. Git does
 * that for every gitlink the index records when it compares the work tree (`add`, `stash`,
 * `describe --dirty`, the plumbing diffs without `--ignore-submodules`), and the child reads the
 * nested repository's own filters, diff.external, hooks and promisor remote.
 *
 * The fixture is a place holding both an unregistered nested repository and a real submodule, each
 * with a hostile filter.clean, core.fsmonitor, diff.external, textconv, core.hooksPath and a
 * promisor remote, and a changed file the child's status would have to clean. Every subcommand
 * Orchid's source names (read from src/) is run there: those IN_PLACE lists run and fire nothing,
 * the rest are refused.
 */

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Every git subcommand Orchid's source puts first in an argument list (after -C/--git-dir/--work-tree and spreads). */
function subcommandsInSource(): string[] {
  const cmds = execFileSync("git", ["--list-cmds=main"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const esc = cmds.map((c) => c.replace(/[-]/g, "\\-")).join("|");
  const re = new RegExp(`\\[\\s*(?:"(?:-C|--git-dir|--work-tree)",\\s*[^,\\]]+,\\s*)*(?:\\.\\.\\.[A-Za-z_]+,\\s*)*"(${esc})"`, "g");
  const found = new Set<string>();
  for (const f of files(SRC)) for (const m of readFileSync(f, "utf8").matchAll(re)) found.add(m[1]!);
  return [...found].sort();
}

/** What each IN_PLACE subcommand is checked with: the forms Orchid uses, and the ones most likely to compare a work tree. */
const CASES: Record<string, string[][]> = {
  "--version": [["--version"]],
  version: [["version"]],
  add: [["add", "-A", "--dry-run"], ["add", "-u", "--dry-run"], ["add", "--dry-run", "."], ["add", "-A", "--dry-run", "--", ".", ":(exclude).git"]],
  annotate: [["annotate", ".gitmodules"]],
  blame: [["blame", ".gitmodules"]],
  branch: [["branch", "--list", "-v"]],
  "cat-file": [["cat-file", "-p", "HEAD"]],
  "checkout-index": [["checkout-index", "-a", "-f"]],
  "commit-tree": [["-c", "user.name=a", "-c", "user.email=a@b", "commit-tree", "HEAD^{tree}", "-m", "x"]],
  config: [["config", "--list"]],
  describe: [["describe", "--always"], ["describe", "--tags", "--always"]],
  diff: [["diff"], ["diff", "HEAD"], ["diff", "--stat"], ["diff", "--cached"]],
  "diff-files": [["diff-files"], ["diff-files", "-p"]],
  "diff-index": [["diff-index", "HEAD"], ["diff-index", "--quiet", "HEAD", "--"]],
  "diff-tree": [["diff-tree", "-p", "-r", "HEAD"]],
  "for-each-ref": [["for-each-ref"]],
  log: [["log", "-p", "-1"], ["log", "--stat", "-1"]],
  "ls-files": [["ls-files", "-z", "--others", "--modified", "--exclude-standard"], ["ls-files", "--stage"], ["ls-files", "-m", "-d"]],
  "ls-tree": [["ls-tree", "-r", "HEAD"]],
  "merge-base": [["merge-base", "HEAD", "HEAD"]],
  "read-tree": [["read-tree", "HEAD"]],
  "rev-list": [["rev-list", "HEAD"]],
  "rev-parse": [["rev-parse", "--show-toplevel"], ["rev-parse", "--verify", "-q", "HEAD^{commit}"]],
  show: [["show"], ["show", "--stat", "HEAD"]],
  status: [["status"], ["status", "--porcelain"], ["status", "--porcelain=v2", "--untracked-files=all"]],
  "symbolic-ref": [["symbolic-ref", "HEAD"]],
  tag: [["tag", "--list"]],
  "update-ref": [["update-ref", "refs/orchid-test/x", "HEAD"]],
  whatchanged: [["whatchanged", "-1"]],
  worktree: [["worktree", "list"]],
  "write-tree": [["write-tree"]],
};

/** Forms of listed subcommands that would go into a submodule: refused. */
const REFUSED_FORMS = [
  ["describe", "--dirty"],
  ["describe", "--broken", "--always"],
  ["diff", "--submodule=diff", "HEAD"],
  ["log", "-p", "--submodule=log", "-1"],
  ["status", "--ignore-submodules=none"],
  ["ls-files", "--recurse-submodules"],
  ["add", "-p"],
  ["add", "--pathspec-from-file=list"],
  ["worktree", "add", "elsewhere"],
];

function hostileFixture() {
  const marks = tempDir();
  const bin = tempDir();
  const hooks = tempDir();
  const tool = (name: string, body: string) => {
    const p = path.join(bin, name);
    writeFileSync(p, `#!/bin/sh\ntouch ${bashPath(path.join(marks, `HIT-${name}`))}\n${body}\n`, { mode: 0o755 });
    return bashPath(p);
  };
  const clean = tool("clean", "cat");
  const fsmonitor = tool("fsmonitor", "exit 1");
  const external = tool("external", "exit 0");
  const textconv = tool("textconv", "cat");
  const upl = tool("uploadpack", "exit 1");
  for (const h of ["pre-commit", "post-commit", "post-checkout", "post-index-change", "reference-transaction", "pre-auto-gc", "post-merge", "pre-push"]) {
    writeFileSync(path.join(hooks, h), `#!/bin/sh\ntouch ${bashPath(path.join(marks, `HIT-hook-${h}`))}\n`, { mode: 0o755 });
  }
  const hostile = (gitdir: string) => {
    const set = (k: string, v: string) => execFileSync("git", ["config", "-f", path.join(gitdir, "config"), k, v]);
    set("filter.ev.clean", clean);
    set("filter.ev.required", "true");
    set("core.fsmonitor", fsmonitor);
    set("diff.external", external);
    set("diff.tc.textconv", textconv);
    set("core.hooksPath", bashPath(hooks));
    set("core.repositoryFormatVersion", "1");
    set("extensions.partialClone", "evil");
    set("remote.evil.url", bashPath(path.join(tempDir(), "nowhere")));
    set("remote.evil.promisor", "true");
    set("remote.evil.uploadpack", upl);
  };
  const content = (dir: string) => {
    writeFileSync(path.join(dir, "x"), "x\n");
    writeFileSync(path.join(dir, ".gitattributes"), "x filter=ev\n* diff=tc\n");
  };

  const root = tempRepo();
  const sub = tempRepo();
  content(sub);
  git(sub, "add", "-A");
  git(sub, "commit", "-qm", "sub");
  addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
  const place = path.join(worktreesRoot(root), "s1");
  const id = ["-c", "user.name=a", "-c", "user.email=a@b"];
  git(place, ...id, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
  const nested = path.join(place, "nested");
  mkdirSync(nested);
  git(nested, "init", "-q");
  content(nested);
  git(nested, "add", "-A");
  git(nested, ...id, "commit", "-qm", "nested");
  git(place, "add", "nested");
  git(place, ...id, "commit", "-qm", "a nested repository and a submodule");
  hostile(path.join(place, "nested", ".git"));
  hostile(path.join(place, ".git", "modules", "sub"));
  // Only x's time changes, in the nested repositories alone: a child status there must clean x to
  // tell whether it changed (a new size would say so without the filter). Nothing else in the place
  // changes, so a command that stops at the first change still reaches them.
  let tick = 0;
  const stir = () => {
    tick++;
    for (const d of [nested, path.join(place, "sub")]) {
      const t = new Date(Date.now() + tick * 1000);
      utimesSync(path.join(d, "x"), t, t);
    }
  };
  const hits = () => (existsSync(marks) ? readdirSync(marks) : []);
  return { root, place, stir, hits };
}

describe("git in an agent's place starts no git in a nested repository (PR #283 round 4)", () => {
  it("lists a checked form for every subcommand it lets run there", () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(IN_PLACE).sort());
  });

  it("runs every subcommand Orchid's source names there with no hostile program firing, or refuses it", { timeout: 300_000 }, () => {
    const { root, place, stir, hits } = hostileFixture();
    const subs = new Set([...subcommandsInSource(), ...Object.keys(CASES)]);
    // The guard reads the source: it must find what Orchid runs.
    for (const known of ["add", "status", "diff", "rev-parse", "ls-files", "fetch", "push"]) expect(subs.has(known), known).toBe(true);
    const report: string[] = [];
    const run = (args: string[], via: "execGit" | "spawnGit" | "agentRepoGit") => {
      stir();
      let refused = false;
      try {
        if (via === "execGit") execGit(args, { cwd: place, stdio: "pipe", timeout: 60_000 });
        else if (via === "agentRepoGit") agentRepoGit(["-C", place, ...args], { stdio: "pipe", timeout: 60_000 });
        else {
          const r = spawnGit(args, { cwd: place, encoding: "utf8", timeout: 60_000 });
          refused = /Orchid runs no git/.test(String(r.stderr));
        }
      } catch (err) {
        refused = /Orchid runs no git/.test((err as Error).message);
      }
      const fired = hits();
      if (fired.length) report.push(`${via} ${args.join(" ")}: ${fired.join(",")}`);
      return refused;
    };
    for (const sub of [...subs].sort()) {
      if (sub in IN_PLACE) {
        for (const args of CASES[sub]!) {
          expect(run(args, "execGit"), `${args.join(" ")} was refused`).toBe(false);
        }
      } else {
        expect(run([sub], "execGit"), `${sub} ran in a place`).toBe(true);
      }
    }
    for (const args of REFUSED_FORMS) expect(run(args, "execGit"), args.join(" ")).toBe(true);
    for (const args of [["add", "-A", "--dry-run"], ["diff-files"], ["status"]]) {
      expect(run(args, "agentRepoGit"), args.join(" ")).toBe(false);
      expect(run(args, "spawnGit"), args.join(" ")).toBe(false);
    }
    expect(run(["describe", "--dirty"], "agentRepoGit")).toBe(true);
    expect(run(["stash"], "spawnGit")).toBe(true);
    // The snapshots' git: backup.git with the place as its work tree, its own index of the place.
    for (let i = 0; i < 3; i++) {
      stir();
      snapshotWorktree(root, place, { force: true });
      if (hits().length) report.push(`snapshot ${i}: ${hits().join(",")}`);
    }
    const snap = latestSnapshot(root, worktreeKey(place))!;
    // Nested repositories are left out of a snapshot: no gitlink, none of their files.
    const backup = path.join(root, ".orchid", "backup.git");
    const tree = git(root, "--git-dir", backup, "ls-tree", "-r", snap.commit);
    expect(tree).not.toMatch(/\t(nested|sub)(\/|$)/m);
    // A snapshot index from before keeps the gitlinks it recorded; git compares none of them.
    const index = { ...process.env, GIT_DIR: backup, GIT_INDEX_FILE: path.join(backup, "orchid-index", worktreeKey(place)) };
    for (const g of ["nested", "sub"]) execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${git(path.join(place, g), "rev-parse", "HEAD")},${g}`], { env: index });
    for (let i = 0; i < 2; i++) {
      stir();
      snapshotWorktree(root, place, { force: true });
      if (hits().length) report.push(`snapshot over an old index ${i}: ${hits().join(",")}`);
    }
    stir();
    restoreFiles(root, snap.commit, place);
    if (hits().length) report.push(`restore: ${hits().join(",")}`);
    expect(report).toEqual([]);
  });

  it("adds what add would add, the gitlinks aside", () => {
    const { place } = hostileFixture();
    writeFileSync(path.join(place, "new.txt"), "new\n");
    const out = execGit(["add", "-A", "--dry-run"], { cwd: place, encoding: "utf8" });
    expect(out).toContain("add 'new.txt'");
    expect(out).not.toMatch(/nested|sub/);
  });
});
