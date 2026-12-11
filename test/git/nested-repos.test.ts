import { execFileSync } from "node:child_process";
import { budget } from "../time-budget.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentRepoGit, execGit, placedCwd, spawnGit } from "../../src/git/daemon-git.js";
import { IN_PLACE } from "../../src/git/safe.js";
import { placeJail } from "../../src/authority/place-jail.js";
import { historyCopy } from "../../src/git/daemon-git.js";
import { addStreamWorktree, ensureOrchestratorPlace, worktreesRoot } from "../../src/git/admin.js";
import { checkWorktree } from "../../src/git/check-worktree.js";
import { latestSnapshot, pruneBackups, restoreFiles, saveTips, snapshotWorktree, worktreeKey } from "../../src/backup/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { before } from "../../src/supervisor/sandboxing.js";
import { bashPath, git, tempDir, tempRepo, testLedger, rootLedger } from "../helpers.js";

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

  it("runs every subcommand Orchid's source names there with no hostile program firing, or refuses it", { timeout: budget(300_000, "runs every git subcommand Orchid names inside a hostile nested repository") }, () => {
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
        else if (via === "agentRepoGit") agentRepoGit(["-C", place, ...args], { cwd: place, stdio: "pipe", timeout: 60_000 });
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
      snapshotWorktree(rootLedger(root), root, place, { force: true });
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
      snapshotWorktree(rootLedger(root), root, place, { force: true });
      if (hits().length) report.push(`snapshot over an old index ${i}: ${hits().join(",")}`);
    }
    stir();
    restoreFiles(rootLedger(root), root, snap.commit, place);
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

  it("judges only the folder git works in: Orchid's library runs from inside a place (PR #283 round 5)", { timeout: budget(120_000, "runs Orchid's library from inside a place with a hostile nested repository") }, () => {
    const { root, place, stir, hits } = hostileFixture();
    const orchestrator = ensureOrchestratorPlace(rootLedger(root), root, "main", "origin");
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const was = process.cwd();
    const report: string[] = [];
    try {
      for (const at of [place, orchestrator]) {
        // As a hook (its process in the worker's place) or the orchestrator's own process runs it.
        process.chdir(at);
        const told: string[] = [];
        stir();
        writeFileSync(path.join(place, `edit-${path.basename(at)}.txt`), "x\n");
        const r = before(root, place, DEFAULT_CONFIG, ledger, (text) => told.push(text));
        expect(told, at).toEqual([]);
        expect(r.snapshot, at).toBeDefined();
        git(root, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", `moved from ${path.basename(at)}`);
        expect(saveTips(rootLedger(root), root)).toBeGreaterThan(0);
        expect(pruneBackups(rootLedger(root), root, 1, new Date(Date.now() + 10 * 86_400_000))).toBeGreaterThan(0);
        historyCopy(root, [["refs/heads/main", "refs/heads/main"]]).drop();
        expect(checkWorktree(rootLedger(root), root, "review-s1", "HEAD")).toContain("review-s1");
        expect(checkWorktree(rootLedger(root), root, "review-s1", "HEAD")).toContain("review-s1");
        if (hits().length) report.push(`${at}: ${hits().join(",")}`);
      }
    } finally {
      process.chdir(was);
    }
    expect(report).toEqual([]);
  });

  it("works on a named bare repository from a place, never on the place it runs from", () => {
    const { root, place, hits } = hostileFixture();
    const bare = path.join(tempDir(), "b.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    // A repository named, git run from a place: git may take the place as its work tree, so it runs in
    // the place jail, which binds no repository of Orchid's or anyone's but the place's own (#537
    // re-review). Orchid runs backup.git's git from the project's root.
    if (placeJail()) {
      expect(() => execGit(["--git-dir", bare, "for-each-ref"], { cwd: place, encoding: "utf8" })).toThrow(/the place jail binds only/);
      expect(spawnGit(["gc", "-q"], { cwd: place, env: { ...process.env, GIT_DIR: bare }, encoding: "utf8" }).stderr).toMatch(/the place jail binds only/);
    }
    expect(() => execGit(["--git-dir", bare, "for-each-ref"], { cwd: tempDir(), encoding: "utf8" })).not.toThrow();
    // A named repository with a work tree takes the folder git runs in as its work tree: judged.
    expect(() => execGit(["--git-dir", path.join(root, ".git"), "gc", "-q"], { cwd: place, encoding: "utf8" })).toThrow(/Orchid runs no git gc in an agent's place/);
    // A work tree named outside the area is all that counts.
    expect(() => execGit(["--git-dir", path.join(root, ".git"), "--work-tree", root, "status"], { cwd: place, encoding: "utf8" })).not.toThrow();
    expect(hits()).toEqual([]);
  });

  // Windows allows no CR in a file name.
  it.skipIf(process.platform === "win32")("reads git's printed work tree with a CR kept: a folder \"x\\r\" beside a link \"x\" out of the area is still the place (#317, class 5)", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
    const place = path.join(worktreesRoot(root), "s1");
    const dir = path.join(place, "x\r");
    mkdirSync(dir);
    // Read with the CR dropped, git's `--show-toplevel` would name this link, which leads outside every area.
    symlinkSync(tempDir(), path.join(place, "x"));
    expect(() => execGit(["--git-dir", path.join(root, ".git"), "gc", "-q"], { cwd: dir, encoding: "utf8" })).toThrow(/Orchid runs no git gc in an agent's place/);
  });

  it("refuses git that names no folder to run in, or not by its full path", () => {
    const repo = tempRepo();
    const unnamed = {} as { cwd: string };
    expect(() => execGit(["-C", repo, "status"], unnamed)).toThrow(/names the folder it runs in/);
    expect(() => execGit(["-C", repo, "status"], { cwd: "relative" })).toThrow(/names the folder it runs in/);
    expect(() => agentRepoGit(["-C", repo, "status"], unnamed)).toThrow(/names the folder it runs in/);
    expect(spawnGit(["-C", repo, "status"], unnamed).stderr).toMatch(/names the folder it runs in/);
  });

  it("on Windows takes only a full path: a drive and its root, or a UNC share (PR #283 round 7)", () => {
    // `\foo` is on whatever drive the process is on, `C:foo` in that drive's current folder.
    for (const dir of ["\\foo", "/foo", "C:foo", "C:", "relative\\x", "\\\\server"]) expect(() => placedCwd(dir, "win32"), dir).toThrow(/names the folder it runs in/);
    for (const dir of ["C:\\x", "c:/x", "D:\\", "\\\\server\\share\\x", "//server/share", "\\\\?\\C:\\x"]) expect(placedCwd(dir, "win32"), dir).toBe(dir);
    // Elsewhere a full POSIX path.
    expect(placedCwd("/x", "linux")).toBe("/x");
    expect(() => placedCwd("x", "linux")).toThrow(/names the folder it runs in/);
  });

  it("refuses abbreviations of the options it checks there (PR #283 round 5)", () => {
    const { place, stir, hits } = hostileFixture();
    for (const args of [["status", "--ignore-sub=none"], ["status", "--ignore-submod=dirty"], ["describe", "--dirt"], ["describe", "--brok", "--always"], ["diff", "--submod=diff", "HEAD"], ["ls-files", "--recurse"], ["add", "--pat"], ["add", "--al", "--dry-run"], ["add", "--upd", "--dry-run"], ["add", "--no-ignore-rem", "--dry-run"], ["add", "--pathspec-from=list"]]) {
      stir();
      expect(() => execGit(args, { cwd: place, stdio: "pipe" }), args.join(" ")).toThrow(/abbreviates --/);
    }
    // The full names Orchid uses still run.
    for (const args of [["status", "--porcelain"], ["describe", "--always"], ["add", "--all", "--dry-run"]]) {
      stir();
      expect(() => execGit(args, { cwd: place, stdio: "pipe" }), args.join(" ")).not.toThrow();
    }
    expect(hits()).toEqual([]);
  });
});

describe("a snapshot index holds no gitlink (PR #283 round 5)", () => {
  /** A place with a nested repository in an ignored folder, and a plain one, both with a hostile clean filter. */
  function places() {
    const root = tempRepo();
    addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
    const place = path.join(worktreesRoot(root), "s1");
    const marks = tempDir();
    const clean = path.join(tempDir(), "clean");
    writeFileSync(clean, `#!/bin/sh\ntouch ${bashPath(path.join(marks, "HIT"))}\ncat\n`, { mode: 0o755 });
    const nested = (rel: string) => {
      const d = path.join(place, rel);
      mkdirSync(d, { recursive: true });
      git(d, "init", "-q");
      writeFileSync(path.join(d, "x"), "x\n");
      writeFileSync(path.join(d, ".gitattributes"), "x filter=ev\n");
      git(d, "add", "-A");
      git(d, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "n");
      git(d, "config", "filter.ev.clean", bashPath(clean));
      git(d, "config", "filter.ev.required", "true");
      return d;
    };
    writeFileSync(path.join(place, ".gitignore"), "ign/\n");
    const ignored = nested("ign/n");
    const plain = nested("plain");
    const backup = path.join(root, ".orchid", "backup.git");
    const index = { ...process.env, GIT_DIR: backup, GIT_INDEX_FILE: path.join(backup, "orchid-index", worktreeKey(place)) };
    const gitlink = (rel: string, dir: string) => execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${git(dir, "rev-parse", "HEAD")},${rel}`], { env: index });
    const tree = (commit: string) => git(root, "--git-dir", backup, "ls-tree", "-r", "--name-only", commit).split("\n");
    const hits = () => readdirSync(marks);
    return { root, place, ignored, plain, gitlink, tree, hits, index };
  }

  it("snapshots a place whose old index holds a gitlink in an ignored folder", () => {
    const { root, place, ignored, gitlink, hits } = places();
    snapshotWorktree(rootLedger(root), root, place, { force: true });
    gitlink("ign/n", ignored);
    writeFileSync(path.join(place, "work.txt"), "w\n");
    const snap = snapshotWorktree(rootLedger(root), root, place, { force: true })!;
    expect(snap.stored).toBe(true);
    expect(hits()).toEqual([]);
  });

  it("drops a gitlink every snapshot, so a nested repository replaced by plain files is kept again", () => {
    const { root, place, plain, gitlink, tree, hits, index } = places();
    snapshotWorktree(rootLedger(root), root, place, { force: true });
    gitlink("plain", plain);
    snapshotWorktree(rootLedger(root), root, place, { force: true });
    expect(execFileSync("git", ["ls-files", "--stage"], { env: index, encoding: "utf8" })).not.toMatch(/^160000 /m);
    // The nested repository goes; plain files of the same name take its place.
    rmSync(path.join(plain, ".git"), { recursive: true, force: true });
    const snap = snapshotWorktree(rootLedger(root), root, place, { force: true })!;
    expect(tree(snap.commit)).toEqual(expect.arrayContaining(["plain/x", "plain/.gitattributes"]));
    expect(hits()).toEqual([]);
  });

  it("names its latest snapshot when several fall in the same second", () => {
    const { root, place } = places();
    const now = new Date("2026-12-08T12:00:00Z");
    const refs = [1, 2, 3].map((i) => {
      writeFileSync(path.join(place, "n.txt"), `${i}\n`);
      return snapshotWorktree(rootLedger(root), root, place, { now })!.ref;
    });
    expect(refs[2]).toMatch(/-3$/);
    expect(latestSnapshot(root, worktreeKey(place))!.ref).toBe(refs[2]);
  });
});
