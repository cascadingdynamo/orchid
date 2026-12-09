import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect } from "vitest";
import { JobQueue } from "../src/jobs/queue.js";
import { Ledger, type Agent, type LedgerOptions } from "../src/ledger/ledger.js";
import { Project, projectPaths } from "../src/ledger/project.js";
import { recordSelfCheck } from "../src/ledger/selfcheck.js";
import { sandboxSupport } from "../src/authority/sandbox.js";
import { TEMP_PREFIX } from "./global-setup.js";
import { closeDatabasesUnder } from "./open-databases.js";
import { parseShell, type Command } from "../src/shell/shell.js";
import type { Liveness, SessionProbe } from "../src/ledger/reconcile.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(() => runCleanups(cleanups));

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
 * Run `fn` after the current test, pass or fail, before the folders made before it are removed
 * (last registered runs first). For what a test starts: stop the supervisor, close the project.
 */
export function onCleanup(fn: () => void | Promise<void>): void {
  cleanups.push(fn);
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
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

/** A JobQueue on `file`, closed after the test. */
export function testQueue(...args: ConstructorParameters<typeof JobQueue>): JobQueue {
  const queue = new JobQueue(...args);
  onCleanup(() => queue.close());
  return queue;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A real git repository with one commit, inside a temp dir. Returns the repo root. */
export function tempRepo(): string {
  const parent = tempDir();
  const repo = path.join(parent, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "test\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Add a linked worktree on a new branch next to the repo. Returns its path. */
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
  recordSelfCheck(ledger, task, { doneWhen: [], failureModes: [mode(1), mode(2), mode(3)], docPromises: [] }, "test");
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
