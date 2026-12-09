/**
 * The FIFO probe's child (test/git/fifo-hang.test.ts, #375): runs each Orchid entry point that
 * touches git against a repository given on the command line, with short budgets, and prints one
 * JSON line per entry: whether it answered or failed, the failure's kind, and how long it took.
 * Run in its own process, under `timeout`, so a regression that hangs can't hang the suite.
 *
 * Usage: fifo-probe.ts <repo> <fifo-file> [<agent place whose HEAD is a FIFO>]
 */
import { configFileKeys, execGit, globalConfigValues, ownerGlobalConfig, runGit, spawnGit, agentRepoGit } from "../../src/git/daemon-git.js";
import { failureOf, setGitBudgets } from "../../src/git/process.js";
import { commitAt, currentBranch, setGateReadTimeout, topLevel, trackedFiles } from "../../src/git/gate-read.js";
import { realShell, shellGit, planUpdate } from "../../src/update/update.js";
import { checkVersioning } from "../../src/release/release.js";
import { loadConfig } from "../../src/config.js";
import { agentClones, GitWorktreeSource, mainRepoRoot } from "../../src/git/worktrees.js";
import { worktreeBranch, worktreeHead } from "../../src/backup/snapshot.js";
import { checkedOutBranch } from "../../src/git/admin.js";

/** The budgets the probe runs with: short, so each hang ends fast. */
export const PROBE_GIT_MS = 1000;
export const PROBE_HELPER_MS = 500;

const [repo, fifo, place] = process.argv.slice(2) as [string, string, string | undefined];
setGitBudgets({ git: PROBE_GIT_MS, helper: PROBE_HELPER_MS });
setGateReadTimeout(PROBE_GIT_MS);

/** An entry's outcome: "fail" with a kind where it gives one, "answer" for a value that says it can't tell, "ok" for a real answer. */
type Outcome = { outcome: "fail"; kind?: string } | { outcome: "unknown" } | { outcome: "ok" };

/** The failure's kind; for an error of Orchid's own words (a release or update step), whether those words say git timed out. */
const kindOf = (err: unknown) => (!(err as { status?: unknown }).status && /git took longer than/.test(String((err as Error).message)) ? "timeout" : failureOf(err).kind);
const checked = (r: { ok: boolean; kind?: string }): Outcome => (r.ok ? { outcome: "ok" } : { outcome: "fail", kind: r.kind });
const throws = (f: () => unknown): Outcome => {
  try {
    f();
    return { outcome: "ok" };
  } catch (err) {
    return { outcome: "fail", kind: kindOf(err) };
  }
};

const PROBES: Record<string, () => Outcome> = {
  execGit: () => throws(() => execGit(["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })),
  spawnGit: () => {
    const r = spawnGit(["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    return r.status === 0 && !r.error ? { outcome: "ok" } : { outcome: "fail", kind: failureOf(r.pid === 0 && r.error ? r.error : r).kind };
  },
  runGit: () => checked(runGit(["log", "-1", "--format=%H"], { cwd: repo })),
  agentRepoGit: () => throws(() => agentRepoGit(["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })),
  "gate-read currentBranch": () => checked(currentBranch(repo)),
  "gate-read topLevel": () => checked(topLevel(repo)),
  "gate-read commitAt": () => checked(commitAt(repo, "HEAD")),
  "gate-read trackedFiles": () => checked(trackedFiles(repo)),
  "Shell shellGit": () => checked(shellGit(realShell, ["rev-parse", "HEAD"], repo)),
  "release checkVersioning": () => {
    const problems = checkVersioning({ root: repo, config: loadConfig(repo).release, shell: realShell });
    return problems.some((p) => /could not read/.test(p)) ? { outcome: "fail" } : { outcome: "ok" };
  },
  "update planUpdate": () => throws(() => planUpdate(realShell, repo)),
  mainRepoRoot: () => throws(() => mainRepoRoot(repo)),
  "worktree list": () => throws(() => new GitWorktreeSource(repo).list()),
  checkedOutBranch: () => (checkedOutBranch(repo) === undefined ? { outcome: "unknown" } : { outcome: "ok" }),
  ownerGlobalConfig: () => throws(() => ownerGlobalConfig(process.env, { cwd: repo })("core.sshcommand")),
  globalConfigValues: () => (globalConfigValues("user.name") === undefined ? { outcome: "unknown" } : { outcome: "ok" }),
  "configFileKeys of a FIFO": () => (configFileKeys(fifo) === undefined ? { outcome: "unknown" } : { outcome: "ok" }),
};

/** An agent's place beside `repo` whose HEAD is a FIFO: the reads Orchid makes of it as files. */
const PLACE_PROBES: Record<string, () => Outcome> = {
  "agent clones": () => (agentClones(repo).some((w) => w.path.endsWith(place!)) ? { outcome: "ok" } : { outcome: "unknown" }),
  "place head": () => (worktreeHead(repo, place!) === undefined ? { outcome: "unknown" } : { outcome: "ok" }),
  "place branch": () => (worktreeBranch(place!) === undefined ? { outcome: "unknown" } : { outcome: "ok" }),
};

for (const [name, probe] of Object.entries(place ? PLACE_PROBES : PROBES)) {
  const start = Date.now();
  let r: Outcome;
  try {
    r = probe();
  } catch (err) {
    r = { outcome: "fail", kind: `threw: ${(err as Error).message}` };
  }
  process.stdout.write(`${JSON.stringify({ name, ...r, ms: Date.now() - start })}\n`);
}
