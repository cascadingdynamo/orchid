import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mainRepoRoot } from "../src/git/worktrees.js";
import { socketLimit } from "../src/daemon/socket-path.js";
import { withoutAgentGitEnv } from "../src/git/safe.js";

/**
 * Keep the test suite away from the owner's real Orchid state (bug #3).
 *
 * A supervised session hands its `ORCHID_*` variables (ORCHID_ACCOUNT_DB, ORCHID_ROOT,
 * ORCHID_ROLE, ...) to everything it starts, `orchid run test -- npm test` included. Tests then
 * wrote fake usage readings and temp-repo stream claims into the real
 * ~/.local/state/orchid/account.db, which the live supervisor reads for its stream cap.
 *
 * Vitest's global setup runs once, in the main process, before any worker starts: it notes the
 * real paths, removes every `ORCHID_*` variable and points the state, config and home folders at
 * one temporary folder. Workers inherit that environment; test/setup-env.ts re-applies it per file
 * and refuses to open a SQLite database at a real path.
 */

/** JSON list of the real paths tests must never open, set for the workers. */
export const PROTECTED_VAR = "VITEST_ORCHID_PROTECTED";
/** The suite's own state folder, standing in for ~/.local/state and ~/.config. */
export const SANDBOX_VAR = "VITEST_ORCHID_SANDBOX";
/** The run's root for workers' temp folders (src/authority/worker-tmp-root.ts, useWorkerTmpRootForTests). */
export const WORKER_TMP_VAR = "VITEST_ORCHID_WORKER_TMP";

/**
 * The temp folder the outermost run started with, before TMPDIR pointed into its sandbox. Every
 * run makes its sandbox here, so a nested run (isolation.test.ts starts one) sits beside its
 * parent's sandbox rather than inside the parent's `<sandbox>/tmp`.
 */
export const REAL_TMP_VAR = "VITEST_ORCHID_REAL_TMP";

/** The home folder the suite started with, before HOME pointed at the sandbox. */
export const REAL_HOME_VAR = "VITEST_ORCHID_REAL_HOME";

/** The home folder `env` names (HOME, or USERPROFILE on Windows), else the process's. */
export function homeOf(env: NodeJS.ProcessEnv): string {
  return (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || os.homedir();
}

/**
 * The project the suite runs in: its main checkout's root, as projectPaths(cwd, {}) finds it, from
 * any linked worktree. Orchid's own lookup (mainRepoRoot) runs git through Orchid's location rules,
 * and those depend on where `cwd` is and on the environment: the global setup runs under the real
 * home, where a release tree (a worktree in Orchid's real scratch folder, src/release/tree.ts) is
 * not one this process pinned, so git there is refused and the lookup found nothing. The tests run
 * under the sandbox's home, where the same lookup finds the main checkout, so the guard missed the
 * very ledger the tests reached (#317 class 4). When that lookup fails, git's own files answer.
 */
export function mainCheckout(cwd: string): string | undefined {
  try {
    return mainRepoRoot(cwd);
  } catch {
    return checkoutFromGitFiles(cwd);
  }
}

/**
 * The main checkout of the repository holding `cwd`, read from git's files without running git, so
 * neither the location nor the environment changes the answer: the nearest `.git` folder's parent,
 * or for a linked worktree's `.git` file, the parent of its `gitdir`'s `commondir`.
 */
export function checkoutFromGitFiles(cwd: string): string | undefined {
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  for (let dir = real(cwd); ; dir = path.dirname(dir)) {
    const dotgit = path.join(dir, ".git");
    try {
      const st = statSync(dotgit);
      if (st.isDirectory()) return dir;
      if (st.isFile()) {
        const gitdir = /^gitdir:[ \t]*(.+?)[ \t]*\r?$/m.exec(readFileSync(dotgit, "utf8"))?.[1];
        if (!gitdir) return undefined;
        const admin = path.resolve(dir, gitdir);
        let common = admin;
        try {
          common = path.resolve(admin, readFileSync(path.join(admin, "commondir"), "utf8").trim());
        } catch {
          // No commondir: the git folder is the repository's own.
        }
        return path.dirname(real(common));
      }
    } catch {
      // No .git here: look further up.
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * One spelling per place on disk: symlinks resolved (through the deepest folder that exists, so
 * a file not yet created still compares) and, where the file system ignores case, lower case.
 */
export function canonical(p: string): string {
  let head = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      head = realpathSync.native(head);
      break;
    } catch {
      const up = path.dirname(head);
      if (up === head) break;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
  const out = path.join(head, ...rest);
  return process.platform === "win32" || process.platform === "darwin" ? out.toLowerCase() : out;
}

/** Folders and files holding real Orchid state for this environment, home folder and project. */
export function protectedPaths(env: NodeJS.ProcessEnv, home = homeOf(env), cwd?: string): string[] {
  const out = new Set<string>();
  const add = (p: string | undefined) => {
    if (p) out.add(canonical(p));
  };
  add(path.join(home, ".local", "state", "orchid"));
  add(path.join(home, ".config", "orchid"));
  if (env.XDG_STATE_HOME) add(path.join(env.XDG_STATE_HOME, "orchid"));
  if (env.XDG_CONFIG_HOME) add(path.join(env.XDG_CONFIG_HOME, "orchid"));
  if (env.LOCALAPPDATA) add(path.join(env.LOCALAPPDATA, "orchid"));
  if (env.APPDATA) add(path.join(env.APPDATA, "orchid"));
  add(env.ORCHID_ACCOUNT_DB);
  add(env.ORCHID_JOBS_DB);
  add(env.ORCHID_ENV_FILE);
  if (env.ORCHID_ROOT) add(path.join(env.ORCHID_ROOT, ".orchid"));
  // Without ORCHID_ROOT, projectPaths(process.cwd(), {}) finds the real ledger even from a worktree.
  const project = cwd ? mainCheckout(cwd) : undefined;
  if (project) add(path.join(project, ".orchid"));
  return [...out];
}

/** True when `file` is one of `guarded` (canonical paths) or inside one of them. */
export function isProtected(file: string, guarded: string[]): boolean {
  if (file === ":memory:" || file === "") return false;
  const abs = canonical(file);
  return guarded.some((g) => abs === g || abs.startsWith(g + path.sep));
}

/**
 * Where a test file's machine-wide state lives (the job queue, the account database, the user
 * config, the home folder): `<sandbox>/h<pool id>` in a vitest worker, made empty for each file,
 * and the sandbox itself outside a worker. With one home for the whole run, whether a file saw a
 * jobs.db depended on whether another file, earlier or alongside, had made one: `orchid status`
 * reads the queue only when it exists, so the history-scale plan check saw the queue's query in
 * some runs and not others (#354, #317 class 4). Files in one worker slot run one after another,
 * never together, so each file starts from the same empty machine.
 */
export function machineStateFolder(sandbox: string, env: NodeJS.ProcessEnv): string {
  const pool = env.VITEST_POOL_ID;
  return pool && /^\d+$/.test(pool) ? path.join(sandbox, MACHINE_STATE + pool) : sandbox;
}
/** The prefix of a worker slot's machine-state folder in the sandbox (machineStateFolder). */
export const MACHINE_STATE = "h";

/**
 * Remove every ORCHID_* variable and send state, config and home lookups into the sandbox (a
 * worker's own folder there, emptied for each file: machineStateFolder), so even a call given a
 * bare env object ({} or {PATH}) resolves os.homedir() inside it. Changes `env`.
 */
export function isolateEnv(env: NodeJS.ProcessEnv, sandbox: string): NodeJS.ProcessEnv {
  // Run by an agent, git carries safe.bareRepository=explicit (#164); the fixtures run git inside bare remotes.
  const plain = withoutAgentGitEnv(env);
  for (const key of Object.keys(env)) if (!(key in plain)) delete env[key];
  Object.assign(env, plain);
  for (const key of Object.keys(env)) if (key.startsWith("ORCHID_")) delete env[key];
  const state = machineStateFolder(sandbox, env);
  if (state !== sandbox) rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  env.XDG_STATE_HOME = path.join(state, "state");
  env.XDG_CONFIG_HOME = path.join(state, "config");
  env.LOCALAPPDATA = path.join(state, "localappdata");
  env.APPDATA = path.join(state, "appdata");
  env.HOME = path.join(state, "home");
  env.USERPROFILE = env.HOME;
  // npm and npx stay offline, with a cache of the suite's own, so a command a test spawns that would
  // fetch a package fails at once, the same way on every host, rather than downloading it: on
  // Windows `npx node -e 0` fetched the registry's `node` (103 MB) and failed when that did (#454).
  env.npm_config_offline = "true";
  env.npm_config_cache = path.join(state, "npm-cache");
  // A GIT_CONFIG_GLOBAL from the parent would hide the sandbox home's .gitconfig from git.
  delete env.GIT_CONFIG_GLOBAL;
  mkdirSync(env.HOME, { recursive: true });
  // The suite's own temp folder (#196): every temp repo, and the tsx cache of each orchid child
  // process (os.tmpdir()/tsx-<uid>, never cleaned by tsx), lives here and goes at teardown.
  const tmp = suiteTempFolder(sandbox, env);
  mkdirSync(tmp, { recursive: true });
  env.TMPDIR = env.TMP = env.TEMP = tmp;
  // Git runs `git maintenance run --auto --detach` after commit, merge, checkout and more (607 of
  // the 10,595 git processes of the real-base, merge and supervisor files), some still running
  // after the test moved on, and free to pack objects a test expects loose (#218, #259).
  const gitconfig = path.join(env.HOME, ".gitconfig");
  if (!existsSync(gitconfig)) writeFileSync(gitconfig, GIT_CONFIG);
  env[SANDBOX_VAR] = sandbox;
  return env;
}

/** The suite's global git config: no background maintenance in fixture repositories. */
export const GIT_CONFIG = "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

/** The real paths recorded so far, plus the ones `env` and `cwd` point at now. */
export function guardedPaths(env: NodeJS.ProcessEnv, cwd?: string): string[] {
  const before = env[PROTECTED_VAR] ? (JSON.parse(env[PROTECTED_VAR]) as string[]) : [];
  return [...new Set([...before, ...protectedPaths(env, homeOf(env), cwd)])];
}

/**
 * Note the real paths and isolate `env`. A worker reuses the sandbox the global setup made;
 * `fresh` (the global setup) always makes its own, so a nested run never removes its parent's.
 */
export function prepare(env: NodeJS.ProcessEnv, fresh = false): string {
  // A worker's XDG folders already point at the sandbox: only the global setup reads them as real.
  if (fresh || !env[PROTECTED_VAR]) {
    env[REAL_HOME_VAR] = homeOf(env);
    env[PROTECTED_VAR] = JSON.stringify(guardedPaths(env, process.cwd()));
  }
  if (fresh && !env[REAL_TMP_VAR]) env[REAL_TMP_VAR] = suiteTemp(os.tmpdir());
  // A nested run makes its sandbox beside the parent's, never inside the parent's <sandbox>/t:
  // nesting would add a whole layout to every path, past both limits SANDBOX_PREFIX describes.
  const sandbox = (!fresh && env[SANDBOX_VAR]) || realpathSync.native(mkdtempSync(path.join(realTemp(env), SANDBOX_PREFIX)));
  isolateEnv(env, sandbox);
  // The project's ledger as the tests themselves find it, under the sandbox's environment: the
  // guard holds whatever a test would reach, whatever the real environment found (#317 class 4).
  const project = mainCheckout(process.cwd());
  if (project) env[PROTECTED_VAR] = JSON.stringify([...new Set([...(JSON.parse(env[PROTECTED_VAR] ?? "[]") as string[]), canonical(path.join(project, ".orchid"))])]);
  return sandbox;
}

/**
 * The suite's temp layout is kept short for two limits. A Unix socket's path holds at most 103
 * bytes on macOS (107 on Linux), and a test's project socket sits at
 * <temp>/orchid-t-XXXXXX/t99/t-XXXXXX/repo/.orchid/run/agent.sock. Windows refuses paths past
 * MAX_PATH (259 characters), and fixture paths get long (git packs under
 * .orchid/staging/<stream>-<pid>-<time>/.git/objects/pack/).
 *
 * Measured 2026-12-08, sampling a full run three times a second: the longest path was 167
 * characters under /tmp (a git pack under .orchid/staging/), so about 203 under a GitHub Windows
 * runner's 40-character C:\Users\runneradmin\AppData\Local\Temp. The older layout,
 * orchid-test-state-XXXXXX/tmp/orchid-test-XXXXXX, was 21 characters longer (188 and about 223).
 */
export const SANDBOX_PREFIX = "orchid-t-";
/** The suite's temp folder inside its sandbox: TMPDIR, TMP and TEMP point here (a worker's: `t<pool id>`, see suiteTempFolder). */
export const SANDBOX_TEMP = "t";
/** Room kept in path budgets for a worker's pool id after SANDBOX_TEMP: two digits (up to 99 workers). */
const POOL_ID_ROOM = "99";

/**
 * The temp folder for `env`: one per vitest worker slot (`<sandbox>/t3`), `<sandbox>/t` outside a
 * worker. Orchid sweeps the machine's temp folder by name (a killed release run's tree,
 * src/release/tree.ts, removed once its pid is gone), and a test makes such leftovers on purpose.
 * With one temp folder for the whole run, another file's sweep, running at the same moment in
 * another worker, removed a test's fixture while git was still writing it (#317 class 4). Each
 * worker now has a temp folder of its own, as each machine does; files in one slot run one after
 * another, never together.
 */
export function suiteTempFolder(sandbox: string, env: NodeJS.ProcessEnv): string {
  const pool = env.VITEST_POOL_ID;
  return path.join(sandbox, SANDBOX_TEMP + (pool && /^\d+$/.test(pool) ? pool : ""));
}
/** tempDir()'s default prefix (test/helpers.ts). */
export const TEMP_PREFIX = "t-";
/** Sandboxes an older layout made; the sweep still removes them. */
const OLD_SANDBOX_PREFIXES = ["orchid-test-state-"];

/** The most bytes a Unix socket's path may hold: src/daemon/socket-path.ts's limit (103 on macOS, 107 on Linux). */
export function socketPathMax(platform: NodeJS.Platform = process.platform): number {
  return socketLimit(platform);
}

/**
 * Room a test may use below a temp folder for a socket, slash included. The deepest today:
 * tempRepo()'s /repo/.orchid/run/agent.sock (28) and sandbox-bwrap's /code/proj/.orchid/run/A.sock (29).
 */
export const SOCKET_TAIL = 30;

/** The longest socket path a test may make when the suite's temp root is `root` (already real). */
export function deepestSocket(root: string): string {
  return path.posix.join(root, `${SANDBOX_PREFIX}XXXXXX`, SANDBOX_TEMP + POOL_ID_ROOM, `${TEMP_PREFIX}XXXXXX`) + "/" + "s".repeat(SOCKET_TAIL - 1);
}

/** The longest temp folder whose sockets still fit: 44 bytes on macOS, 48 on Linux. */
export function longestTemp(platform: NodeJS.Platform = process.platform): number {
  // deepestSocket("") lacks only the slash after the root.
  return socketPathMax(platform) - Buffer.byteLength(deepestSocket("")) - 1;
}

/**
 * Where the suite makes its sandbox: the temp folder `tmp`, unless its real path is too long for
 * the sockets tests make (macOS's own, /var/folders/xx/.../T, is 56 characters once real), then
 * `short` (/tmp). Windows has named pipes instead of socket files, so keeps `tmp`.
 */
export function suiteTemp(tmp: string, platform: NodeJS.Platform = process.platform, short = "/tmp"): string {
  if (platform === "win32") return tmp;
  // A layout simulated for another platform is measured as written: canonical() would resolve it
  // against this machine (on Windows, "/private/..." becomes "C:\\private\\...", two bytes longer).
  const real = platform === process.platform ? canonical(tmp) : tmp;
  return Buffer.byteLength(real) <= longestTemp(platform) ? tmp : short;
}

/** Where sandboxes go: the outermost run's temp folder, else this process's. */
export function realTemp(env: NodeJS.ProcessEnv): string {
  return env[REAL_TMP_VAR] || suiteTemp(os.tmpdir());
}

/** Sandboxes of earlier runs that were killed before their teardown, a day old or more. */
function sweepStaleSandboxes(tmp: string, now = Date.now()): void {
  for (const name of readdirSync(tmp)) {
    if (![SANDBOX_PREFIX, ...OLD_SANDBOX_PREFIXES].some((p) => name.startsWith(p))) continue;
    const dir = path.join(tmp, name);
    try {
      if (now - statSync(dir).mtimeMs > 86_400_000) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* gone already, or another run's */
    }
  }
}

/**
 * Free space the suite asks of its temp folder before it starts (#196). A full run measured about
 * 12 MB at its peak (sampled once a second); the rest is room for a run alongside and for whatever
 * else shares the folder.
 */
export const SUITE_TEMP_MB = 256;

/**
 * Why the suite can't run in `tmp`, or undefined. A temp folder nearly full (a small tmpfs /tmp)
 * failed a dozen unrelated tests with "database or disk is full", "disk I/O error" or ENOSPC from
 * git, some runs and not others (#196): the run now stops first and says why.
 */
export function tempSpaceProblem(tmp: string, needMb = SUITE_TEMP_MB, stats: { bavail: number; bsize: number } = statfsSync(tmp)): string | undefined {
  const freeMb = Math.floor((stats.bavail * stats.bsize) / 1024 / 1024);
  if (freeMb >= needMb) return undefined;
  return `The temp folder ${tmp} has ${freeMb} MB free, and the test suite needs about ${needMb} MB there. Free some space in it (tsx's cache, ${path.join(tmp, "tsx-*")}, can go), or point TMPDIR at a folder with room whose path is at most ${longestTemp()} characters (a longer one is passed over for /tmp, to keep socket paths short).`;
}

/**
 * A run killed before its teardown leaves its sandbox behind; the next run removes the ones a day
 * old or more (#178), never a sandbox a run going on now may still use.
 */
export default function setup(): () => void {
  // A nested run killed before its teardown left its sandbox in the real temp folder too, and an
  // older layout's sandbox may sit in TMPDIR when the suite now passes it over for /tmp.
  const tmp = realTemp(process.env);
  for (const dir of new Set([tmp, os.tmpdir()])) sweepStaleSandboxes(dir);
  const short = tempSpaceProblem(tmp);
  if (short) throw new Error(short);
  const sandbox = prepare(process.env, true);
  // Workers' temp folders (#498) need a root short enough for the sandbox's sockets, which the
  // sandbox's own folders are not: a fresh one of this run's in /tmp, never the per-user
  // orchid-tmp-<uid> a real Orchid uses. A nested run uses its parent's.
  const ownWorkerRoot = process.platform !== "win32" && !process.env[WORKER_TMP_VAR] ? realpathSync.native(mkdtempSync(path.join(realpathSync.native("/tmp"), "orchid-wt-"))) : undefined;
  if (ownWorkerRoot) process.env[WORKER_TMP_VAR] = ownWorkerRoot;
  return () => {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (ownWorkerRoot) rmSync(ownWorkerRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
}
