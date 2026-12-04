import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultJobsDbPath } from "../jobs/queue.js";

/**
 * Safe live updates (design doc, "Live updates"). `orchid update` moves the Orchid checkout to
 * origin/main, builds it and smoke tests it. When a supervisor is running, the update waits for a
 * task boundary: the daemon checkpoints the orchestrator, exits with RESTART_CODE, and the keeper
 * process that started it applies the update and starts the new version. A new version that
 * fails its smoke test, or exits soon after starting, is rolled back automatically.
 *
 * Every git and npm call goes through `Shell`, so the steps are tested with a fake.
 */

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
}
export interface Shell {
  run(cmd: string, args: string[], cwd: string): ShellResult;
}

export const realShell: Shell = {
  run(cmd, args, cwd) {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15 * 60_000 });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
  },
};

/** The daemon exits with this code to ask its keeper for a restart (75: try again). */
export const RESTART_CODE = 75;

/** Where Orchid itself is checked out: two levels above this file in src/ or dist/. */
export function orchidRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** Machine-wide Orchid state, next to the jobs queue. */
export function orchidHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.dirname(defaultJobsDbPath(env));
}

export type UpdateStatus = "requested" | "ready" | "applied" | "failed" | "rolled-back" | "done";

/** The update in flight, shared by `orchid update`, the daemon and its keeper. */
export interface UpdateState {
  status: UpdateStatus;
  from: string;
  to: string;
  /** The ledger schema changes; the owner allowed the migration. */
  allowMigration: boolean;
  /** Only the plugin (or docs) changed: no build and no restart, sessions reload the plugin. */
  pluginOnly: boolean;
  requestedAt: string;
  appliedAt?: string;
  error?: string;
  /** Project roots whose ledgers the new version may migrate, for restoring backups on rollback. */
  projects?: string[];
  /** The daemon said so once already. */
  announced?: boolean;
}

export function updateStateFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(orchidHome(env), "update.json");
}

export function readUpdateState(env: NodeJS.ProcessEnv = process.env): UpdateState | undefined {
  const file = updateStateFile(env);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as UpdateState;
  } catch {
    return undefined;
  }
}

export function writeUpdateState(state: UpdateState, env: NodeJS.ProcessEnv = process.env): void {
  const file = updateStateFile(env);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify(state, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

export interface UpdatePlan {
  root: string;
  from: string;
  to: string;
  ref: string;
  commits: string[];
  files: string[];
  upToDate: boolean;
  /** src/ledger/schema.ts changed: the new version may migrate the ledger. */
  schemaChanged: boolean;
  pluginOnly: boolean;
}

function must(shell: Shell, cmd: string, args: string[], cwd: string, what: string): string {
  const r = shell.run(cmd, args, cwd);
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n")}`);
  return r.stdout.trim();
}

/** Files that need neither a build nor a restart when they change. */
const NO_RESTART = [/^plugin\//, /^docs\//, /\.md$/, /^\.claude-plugin\//];

/** Fetch and compare. Throws when the checkout has local changes or commits origin does not have. */
export function planUpdate(shell: Shell, root: string, ref = "origin/main"): UpdatePlan {
  const dirty = must(shell, "git", ["status", "--porcelain", "--untracked-files=no"], root, "git status");
  if (dirty) throw new Error(`The Orchid checkout at ${root} has uncommitted changes; commit or stash them first:\n${dirty}`);
  const [remote, ...branch] = ref.split("/");
  must(shell, "git", ["fetch", remote!, branch.join("/")], root, "git fetch");
  const from = must(shell, "git", ["rev-parse", "HEAD"], root, "git rev-parse");
  const to = must(shell, "git", ["rev-parse", ref], root, "git rev-parse");
  if (from === to) return { root, from, to, ref, commits: [], files: [], upToDate: true, schemaChanged: false, pluginOnly: false };
  if (shell.run("git", ["merge-base", "--is-ancestor", from, to], root).code !== 0) {
    throw new Error(`The Orchid checkout has commits that ${ref} does not (${from.slice(0, 7)}). Orchid only fast-forwards; sort the branch out by hand.`);
  }
  const commits = must(shell, "git", ["log", "--oneline", `${from}..${to}`], root, "git log").split("\n").filter(Boolean);
  const files = must(shell, "git", ["diff", "--name-only", from, to], root, "git diff").split("\n").filter(Boolean);
  return {
    root,
    from,
    to,
    ref,
    commits,
    files,
    upToDate: false,
    schemaChanged: files.includes("src/ledger/schema.ts"),
    pluginOnly: files.length > 0 && files.every((f) => NO_RESTART.some((re) => re.test(f))),
  };
}

export interface ApplyResult {
  ok: boolean;
  error?: string;
  rolledBack?: boolean;
  log: string[];
}

/** Install, build and smoke test the checkout as it is now. Throws on the first failure. */
function buildAndSmoke(shell: Shell, root: string, expectSha: string, log: string[]): void {
  log.push("npm install");
  must(shell, "npm", ["install", "--no-audit", "--no-fund"], root, "npm install");
  log.push("npm run build");
  must(shell, "npm", ["run", "build"], root, "npm run build");
  log.push("smoke test: orchid --version");
  const out = must(shell, process.execPath, [path.join(root, "dist", "cli", "main.js"), "--version"], root, "smoke test (orchid --version)");
  if (!out.includes(expectSha.slice(0, 7))) throw new Error(`smoke test: the new build reports "${out}", not ${expectSha.slice(0, 7)}`);
}

/** Fast-forward to the plan's target, build and smoke test; on failure go back to where it was. */
export function applyUpdate(shell: Shell, plan: Pick<UpdatePlan, "root" | "from" | "to" | "pluginOnly">): ApplyResult {
  const log: string[] = [];
  try {
    log.push(`git merge --ff-only ${plan.to.slice(0, 7)}`);
    must(shell, "git", ["merge", "--ff-only", plan.to], plan.root, "git merge --ff-only");
    if (!plan.pluginOnly) buildAndSmoke(shell, plan.root, plan.to, log);
    return { ok: true, log };
  } catch (err) {
    const error = (err as Error).message;
    log.push(`failed: ${error}`);
    const back = rollback(shell, plan.root, plan.from, plan.pluginOnly);
    log.push(...back.log);
    return { ok: false, error, rolledBack: back.ok, log };
  }
}

/** Put the checkout back on `sha` and rebuild it. */
export function rollback(shell: Shell, root: string, sha: string, skipBuild = false): ApplyResult {
  const log = [`rollback: git reset --keep ${sha.slice(0, 7)}`];
  try {
    must(shell, "git", ["reset", "--keep", sha], root, "git reset --keep");
    if (!skipBuild) buildAndSmoke(shell, root, sha, log);
    return { ok: true, log };
  } catch (err) {
    log.push(`rollback failed: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message, log };
  }
}

/** A short text for `orchid update --check` and the alerts. */
export function describePlan(plan: UpdatePlan): string {
  if (plan.upToDate) return `Orchid is up to date (${plan.from.slice(0, 7)}).`;
  return [
    `Orchid ${plan.from.slice(0, 7)} → ${plan.to.slice(0, 7)} (${plan.commits.length} commit(s)):`,
    ...plan.commits.slice(0, 15).map((c) => `  ${c}`),
    ...(plan.commits.length > 15 ? [`  … and ${plan.commits.length - 15} more`] : []),
    plan.pluginOnly ? "Only the plugin or docs change: no build or restart; running sessions reload the plugin when idle." : "",
    plan.schemaChanged ? "The ledger schema changes. The new version backs up each ledger, then migrates it; this needs --allow-migration." : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The daemon's keeper, if one is running: { pid } in daemon.json, checked for life. */
export function runningKeeper(env: NodeJS.ProcessEnv = process.env, alive: (pid: number) => boolean = isAlive): number | undefined {
  const file = path.join(orchidHome(env), "daemon.json");
  if (!existsSync(file)) return undefined;
  try {
    const { pid } = JSON.parse(readFileSync(file, "utf8")) as { pid: number };
    return Number.isInteger(pid) && alive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

export function writeKeeperPid(pid: number, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(orchidHome(env), { recursive: true });
  writeFileSync(path.join(orchidHome(env), "daemon.json"), JSON.stringify({ pid, startedAt: new Date().toISOString() }) + "\n");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
