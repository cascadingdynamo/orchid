import { execFileSync } from "node:child_process";
import { closeSync, ftruncateSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import { JobQueue } from "../src/jobs/queue.js";
import { Ledger, type Agent, type LedgerOptions } from "../src/ledger/ledger.js";
import { Project, projectPaths } from "../src/ledger/project.js";
import { fixDoneWhen, recordSelfCheck, taskDoneWhen } from "../src/ledger/selfcheck.js";
import { sandboxSupport } from "../src/authority/sandbox.js";
import { TEMP_PREFIX } from "./global-setup.js";
import { hookBudget, withinBudget } from "./time-budget.js";
import { closeDatabasesUnder } from "./open-databases.js";
import { parseShell, type Command } from "../src/shell/shell.js";
import type { Liveness, SessionProbe } from "../src/ledger/reconcile.js";

const cleanups: (() => void | Promise<void>)[] = [];
// Timed against the test's own budget (hookBudget), not vitest's per-hook timeout, which cannot
// follow a test's stated budget: a test that builds a large tree may take as long to remove it.
afterEach((ctx) => runOwnCleanups(cleanups, hookBudget(ctx.task.timeout)), 0);

/**
 * Run this test's cleanups within `limit` ms. The list is taken and emptied first, so each hook owns
 * only its own cleanups: a timeout does not cancel a slow cleanup, and one that finishes late must
 * never pop the shared list and remove the next test's folders while that test runs.
 */
export function runOwnCleanups(list: (() => void | Promise<void>)[], limit: number): Promise<void> {
  const mine = list.splice(0);
  return withinBudget(() => runCleanups(mine), limit, "The cleanup after this test");
}

/**
 * Run and empty `list`, last registered first. Every cleanup runs even when one throws, so one
 * failed close cannot leave the rest open; the first error is thrown once all have run.
 */
export async function runCleanups(list: (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  while (list.length) {
    try {
      await list.pop()!();
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length) throw errors[0];
}

/**
 * Point os.homedir() at `home` for the rest of the test, on every OS: it reads HOME on Linux and
 * macOS and USERPROFILE on Windows, so stubbing HOME alone changes nothing there (#317, tests that
 * depend on the host). The caller undoes it with vi.unstubAllEnvs(). A guard in
 * test/env/isolation.test.ts keeps tests from stubbing HOME alone.
 */
export function stubHome(home: string): void {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
}

/**
 * Run `fn` after the current test, pass or fail, before the folders made before it are removed
 * (last registered runs first). For what a test starts: stop the supervisor, close the project.
 */
export function onCleanup(fn: () => void | Promise<void>): void {
  cleanups.push(fn);
}

/**
 * A process id no process can have, for a test that needs a "dead" run (a killed release, a stale
 * lock). Never use the pid of a process the test started and waited for: Windows hands pids out
 * again within moments (the suite starts thousands of git processes), so that pid can name a live
 * process when the code under test looks, on another worker's schedule (#317 class 4). 2^30 is past
 * every system's range: Linux's pids stay below 2^22, macOS's below 100,000, and Windows refuses
 * one this large outright. It is a multiple of four because Windows ignores a pid's two low bits.
 * A guard test (test/env/host-neutral.test.ts) refuses the spawn-and-wait pattern.
 */
export const NO_SUCH_PID = 2 ** 30;

/**
 * The environment a test hands Orchid (runCli's `env`, and so every command a run spawns): PATH and
 * npm's offline settings from the suite's environment (isolateEnv in test/global-setup.ts), then
 * `env`. test/env/host-neutral.test.ts refuses a PATH-only env built anywhere else (#454).
 */
export function testEnv(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const { PATH, npm_config_offline, npm_config_cache } = process.env;
  return { PATH, npm_config_offline, npm_config_cache, ...env };
}

/** What an orchid call in a test returns: runCli's exit code, or a helper's `{ code, out, err }`. */
export type CliOutcome = number | { code: number; out?: string; err?: string; text?: string };

/**
 * `run` (an `orchid run ...` call), checked to have passed. One that did not fails the test here,
 * with what it printed and its run log, instead of at a later assertion's empty string (#454).
 * `said` is the stderr lines a helper that returns only the exit code collected.
 */
export async function runPassed<T extends CliOutcome>(run: Promise<T> | T, said: readonly string[] = []): Promise<T> {
  const r = await run;
  const code = typeof r === "number" ? r : r.code;
  if (code !== 0) expect.fail(`This run was expected to pass but exited ${code}.\n${runReport(r, said)}`);
  return r;
}

/** `run`, checked to have failed: a run that is meant to fail says so, and one that passes fails the test. */
export async function runFailed<T extends CliOutcome>(run: Promise<T> | T, said: readonly string[] = []): Promise<T> {
  const r = await run;
  const code = typeof r === "number" ? r : r.code;
  if (code === 0) expect.fail(`This run was expected to fail but passed.\n${runReport(r, said)}`);
  return r;
}

/** What a run printed, then the end of the log file it names (`Run #N, log <path>`). */
function runReport(r: CliOutcome, said: readonly string[]): string {
  const printed = [...(typeof r === "number" ? [] : [r.out, r.err, r.text]), ...said].filter(Boolean).join("\n");
  const logs = [...printed.matchAll(/Run #\d+, log (.+\.log)$/gm)].map((m) => {
    try {
      return `--- ${m[1]}\n${readFileSync(m[1]!, "utf8").slice(-4000)}`;
    } catch (e) {
      return `--- ${m[1]}: ${(e as Error).message}`;
    }
  });
  return [printed || "(it printed nothing)", ...logs].join("\n");
}

/**
 * A fresh folder in the suite's temp folder, removed after the test. Its path is the one spelling
 * the OS reports (`realpathSync.native`): on Windows TEMP is often an 8.3 short name (`RUNNER~1`)
 * that git and Orchid report in long form, so a test comparing against `path.join(dir, ...)` needs
 * the long one. The default prefix is short because a socket below it must fit in 103 bytes
 * (SOCKET_TAIL in test/global-setup.ts).
 */
export function tempDir(prefix = TEMP_PREFIX): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(() => removeDir(dir));
  return dir;
}

/**
 * Remove a test's folder. Windows will not delete a file that is open, so first close every
 * SQLite database the test left open inside it (test/open-databases.ts tracks them); the retries cover
 * a child process that has exited but whose handles Windows has not released yet.
 */
export function removeDir(dir: string): void {
  closeDatabasesUnder(dir);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENAMETOOLONG") throw e;
    // A tree deeper than a path may be long (a probe's `cp -r .. docs` on macOS copies the folder into
    // itself until the names are too long): hoisted flat, then removed.
    flatten(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Every folder under `dir` moved up to `dir` itself, one level at a time, so no path is longer than `dir/<name>/<name>`. */
export function flatten(dir: string): void {
  const todo = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (let k = 0, n = 0; k < todo.length; k++) {
    const at = path.join(dir, todo[k]!);
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const name = `~flat${n++}`;
      renameSync(path.join(at, e.name), path.join(dir, name));
      todo.push(name);
    }
  }
}

/**
 * `p` as one quoted word in a bash command line, whatever it holds: a test's temp folder on Windows
 * (`C:\Users\...`), one with a space, a quote. Bash reads an unquoted `\` as an escape (Git Bash turns
 * `C:\Users` into `C:Users`, a drive-relative path), so a path a test puts into a command goes through
 * this or bashPath (round 20, #317 class 4; test/env/command-paths.test.ts guards it).
 */
export function shq(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * A Project on `repo` (its ledger in `.orchid/`), closed after the test. Tests open their ledgers
 * through these, so none is left for the folder cleanup to close (#178; test/setup-env.ts fails a
 * test that leaves one open).
 */
export function testProject(repo: string, probe: SessionProbe = new FakeSessionProbe(), options: LedgerOptions = {}): Project {
  const project = new Project(projectPaths(repo, {}), probe, options);
  onCleanup(() => project.close());
  return project;
}

/** A Ledger on `file`, closed after the test. */
export function testLedger(file: string, options?: LedgerOptions): Ledger {
  const ledger = new Ledger(file, options);
  onCleanup(() => ledger.close());
  return ledger;
}

/** The project ledger of `root` (`<root>/.orchid/orchid.db`), one per root in a test, closed after it. */
export function rootLedger(root: string): Ledger {
  let ledger = rootLedgers.get(root);
  if (!ledger) {
    ledger = testLedger(path.join(root, ".orchid", "orchid.db"));
    rootLedgers.set(root, ledger);
    onCleanup(() => {
      rootLedgers.delete(root);
    });
  }
  return ledger;
}
const rootLedgers = new Map<string, Ledger>();

/** A JobQueue on `file`, closed after the test. */
export function testQueue(...args: ConstructorParameters<typeof JobQueue>): JobQueue {
  const queue = new JobQueue(...args);
  onCleanup(() => queue.close());
  return queue;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * A real git repository with one commit, inside a temp dir. Returns the repo root. Its .gitignore
 * holds `.orchid/`, as `orchid init` writes it: tests run against a project's real shape (#457).
 */
export function tempRepo(): string {
  return initRepo({ ".gitignore": ".orchid/\n" });
}

/** A repository whose .gitignore does not keep `.orchid/` out (it has none), as a project may be (#457). */
export function repoWithoutGitignore(): string {
  return initRepo({});
}

function initRepo(extra: Record<string, string>): string {
  const repo = path.join(tempDir(), "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  for (const [name, text] of Object.entries({ "README.md": "test\n", ...extra })) writeFileSync(path.join(repo, name), text);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Remove one object from the repo's store, so a git command that needs it fails (#293). */
export function dropObject(repo: string, rev: string): void {
  const sha = git(repo, "rev-parse", rev);
  rmSync(path.join(repo, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
}

/** Add a linked worktree on a new branch next to the repo. Returns its path. */
/**
 * A stream row as a ledger from before the place-and-branch rule (#317, #332) may hold one: written
 * straight into the table, past the rule, for tests of what Orchid does with such a record.
 */
export function legacyStream(ledger: Ledger, row: { id: string; branch?: string; worktree?: string; status?: string }): void {
  const ts = new Date().toISOString();
  ledger.db
    .prepare("INSERT INTO streams (id, display_name, lane, status, branch, worktree, milestone, owned_paths, depends_on, created_at, updated_at) VALUES (?, ?, 'feature', ?, ?, ?, NULL, '[]', '[]', ?, ?)")
    .run(row.id, row.id, row.status ?? "open", row.branch ?? null, row.worktree ?? null, ts, ts);
}

export function addWorktree(repo: string, name: string): string {
  const wt = path.join(path.dirname(repo), name);
  git(repo, "worktree", "add", "-q", "-b", `feat/${name}`, wt);
  return realpathSync.native(wt);
}

export class FakeSessionProbe implements SessionProbe {
  constructor(private readonly states: Record<string, Liveness> = {}) {}
  set(agentId: string, state: Liveness) {
    this.states[agentId] = state;
  }
  liveness(agent: Agent): Liveness {
    return this.states[agent.id] ?? "unknown";
  }
}

/** A complete done self-check, for tests about other gates. */
export function selfChecked(ledger: Ledger, task: string): void {
  const mode = (n: number) => ({ text: `failure ${n}`, proof: `test ${n}` });
  let t = ledger.getTask(task)!;
  if (!taskDoneWhen(ledger, t).length) {
    const file = path.join(tempDir(), "plan.md");
    writeFileSync(file, "## Done when\n- the project checks pass\n");
    t = ledger.updateTask(task, { plan_path: file });
    fixDoneWhen(ledger, t, true);
  }
  const doneWhen = taskDoneWhen(ledger, t).map((text) => ({ text, proof: "project checks" }));
  recordSelfCheck(ledger, task, { doneWhen, failureModes: [mode(1), mode(2), mode(3)], docPromises: [] }, "test");
}

/** Whether this host keeps POSIX permission bits. Windows does not: a file there reads as 0o666 (0o444 read-only). */
export const keepsPosixModes = process.platform !== "win32";

/** Asserts a file's POSIX permission bits where the host keeps them, and nothing about them where it does not (#317). */
export function expectMode(file: string, mode: number): void {
  if (keepsPosixModes) expect(statSync(file).mode & 0o777, file).toBe(mode);
}

/**
 * `p` written as a word in a bash command line. Agents' commands are bash on every OS (Git for
 * Windows' bash on Windows), and bash reads an unquoted `\` as an escape, so a Windows path is
 * written with `/` (C:/Users/...), which Git Bash and Windows both take.
 */
export function bashPath(p: string): string {
  return process.platform === "win32" ? p.replace(/\\/g, "/") : p;
}

/**
 * Orchid's CLI from source, as a child process: node runs tsx's own entry, because
 * node_modules/.bin/tsx is a .cmd file on Windows, which only a shell can start.
 */
export function orchidSourceArgs(...argv: string[]): [string, string[]] {
  return [process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), path.resolve("src/cli/main.ts"), ...argv]];
}

/** What a path holds in a tree built by `commitTree`: file content, a symlink, a submodule link, or nothing. */
export type TreeEntry = string | Buffer | { symlink: string } | { gitlink: string } | { exec: string | Buffer } | null;

/**
 * Commit a tree with exactly these names, built with git plumbing alone, and point `ref` at it.
 * Each entry replaces (or, with `null`, removes) that path in `parent`'s tree. Nothing is written
 * to the work tree or the repo's index, so the names are kept byte for byte on every host: a case
 * twin like roadmap.md next to ROADMAP.md, a trailing dot or space, quotes, tabs, newlines and
 * symlinks all land in the commit as given, even where the file system can't hold them (#317).
 * Tests that need exact names in a branch use this, never writeFileSync plus `git add`.
 * `parent` defaults to HEAD; `null` makes a root commit. Returns the new commit's sha.
 */
export function commitTree(repo: string, entries: Record<string, TreeEntry>, options: { parent?: string | null; ref?: string; message?: string } = {}): string {
  const index = path.join(mkdtempSync(path.join(tmpdir(), "orchid-tree-")), "index");
  // core.ignorecase off: git must never fold one of these names into another already in the tree.
  // core.protectNTFS and core.protectHFS off: Git for Windows (and macOS) default them on, and the index then
  // refuses names like `.claude./x`, `x.json:y` or a trailing space, so the tree would silently lose them.
  const raw = (args: string[], input?: string | Buffer) =>
    execFileSync("git", ["-c", "core.ignorecase=false", "-c", "core.precomposeunicode=false", "-c", "core.protectNTFS=false", "-c", "core.protectHFS=false", ...args], { cwd: repo, input, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: "utf8", maxBuffer: 1 << 26, stdio: ["pipe", "pipe", "pipe"] });
  const plumb = (args: string[], input?: string | Buffer) => raw(args, input).trim();
  try {
    const parent = options.parent === undefined ? plumb(["rev-parse", "--verify", "HEAD"]) : options.parent === null ? undefined : plumb(["rev-parse", "--verify", `${options.parent}^{commit}`]);
    if (parent) plumb(["read-tree", parent]);
    const blob = (body: string | Buffer) => plumb(["hash-object", "-w", "--stdin"], body);
    const lines = Object.entries(entries).map(([name, entry]) => {
      if (entry === null) return `0 ${"0".repeat(40)}\t${name}\0`;
      if (typeof entry === "string" || Buffer.isBuffer(entry)) return `100644 ${blob(entry)}\t${name}\0`;
      if ("symlink" in entry) return `120000 ${blob(entry.symlink)}\t${name}\0`;
      if ("gitlink" in entry) return `160000 ${entry.gitlink}\t${name}\0`;
      return `100755 ${blob(entry.exec)}\t${name}\0`;
    });
    plumb(["update-index", "--add", "--replace", "-z", "--index-info"], lines.join(""));
    const tree = plumb(["write-tree"]);
    // A fixture must never silently lose a name: every requested path has to be in the tree (or, for null, gone).
    const present = new Set(raw(["ls-tree", "-r", "-z", "--full-tree", "--name-only", tree]).split("\0").filter(Boolean));
    const lost = Object.entries(entries).filter(([name, entry]) => (entry === null) === present.has(name)).map(([name]) => JSON.stringify(name));
    if (lost.length) throw new Error(`commitTree: git did not keep these names as given: ${lost.join(", ")}`);
    const commit = plumb(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", options.message ?? "tree"]);
    plumb(["update-ref", options.ref ?? "HEAD", commit]);
    return commit;
  } finally {
    rmSync(path.dirname(index), { recursive: true, force: true });
  }
}

/** Every path in `rev`'s tree, exactly as git stores it (no C-quoting). */
export function treeNames(repo: string, rev: string): string[] {
  return execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", rev], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
}

/**
 * A command's first simple command as bash reads it (#226 round 12): its words after quote removal and
 * their glob sources (quoted characters marked literal), as the permission checks get them. A test that
 * hands a check plain strings reads `'.[]'` as the glob `.[]`.
 */
export function shellWords(command: string): [string[], string[]] {
  const parsed = parseShell(command);
  if (!parsed.ok) throw new Error(`cannot parse ${command}: ${parsed.error}`);
  const first = parsed.script.list.pipelines[0]!.items[0] as Command;
  return [first.words.map((w) => w.text), first.words.map((w) => w.source)];
}

/**
 * Whether the OS sandbox can run on this host at all, by the product's own rule (sandboxSupport), with
 * every program it needs assumed installed. What happens inside the sandbox (hidden reads, its POSIX
 * paths) is tested only where this holds: on native Windows no session is ever sandboxed, and faking
 * one there tests a state that cannot happen (#317, class 4).
 */
export const SANDBOX_HOST = sandboxSupport(process.platform, () => true).supported;

/**
 * `items` dealt into slices of at most `size`, round-robin (round 21): item i goes to slice i mod n.
 * Each slice holds an even share of every run of like items, so one family that costs more than the
 * rest (probes listed together) can't fill one slice and push it past the test timeout.
 */
export function deal<T>(items: readonly T[], size: number): T[][] {
  const n = Math.max(1, Math.ceil(items.length / size));
  const out: T[][] = Array.from({ length: n }, () => []);
  items.forEach((item, i) => out[i % n]!.push(item));
  return out;
}

/**
 * Write `text` as the whole of a `.git` file, in place when it is there. Git for Windows makes
 * every `.git` it creates hidden (core.hideDotFiles=dotGitOnly), and Windows refuses to replace a
 * hidden file (Node's writeFileSync opens with CREATE_ALWAYS: EPERM), so a test that rewrites a
 * worktree's `.git` failed on Windows alone. Opening the file that is there and truncating it keeps
 * its attributes. The one way tests write a `.git` file (guard in test/env/git-file-writes.test.ts).
 */
export function writeGitFile(file: string, text: string): void {
  let fd: number;
  try {
    fd = openSync(file, "r+");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    writeFileSync(file, text);
    return;
  }
  try {
    ftruncateSync(fd);
    writeSync(fd, text, 0);
  } finally {
    closeSync(fd);
  }
}
