import { spawnGit } from "../git/daemon-git.js";
import { failureOf, type Checked, type FailureKind } from "../git/process.js";
import { IDENTITY_FIX, NO_IDENTITY_SAID } from "../git/unborn.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultJobsDbPath } from "../jobs/queue.js";
import { BESIDE_JOBS_DB } from "../setup/user-paths.js";
import { outsideProjects } from "../setup/empty-dir.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { programPath } from "../fs/program.js";
import { countMigrations, SCHEMA_SOURCE, schemaRefusal, type LedgerAt } from "./schema-guard.js";

/**
 * Safe live updates (design doc, "Live updates"). `orchid update` moves the Orchid checkout to
 * a release tag (or another ref), reinstalls its dependencies and smoke tests it; dist/ is
 * committed, so there is no build step. When a supervisor is running, the update waits for a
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
  /** How a run failed when it never gave an exit of its own (git timed out, was stopped or refused): the real shell's git sets it. */
  failure?: { why: string; fix: string; kind: FailureKind };
}
export interface Shell {
  /** `env` replaces the inherited environment when given. Git goes through shellGit, never this directly. */
  run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): ShellResult;
}

/**
 * Whether `cmd` names git, however it is spelled: by name or path (`/usr/bin/git`, `C:\\Git\\git.exe`),
 * in any case, with or without `.exe`. Every such run goes through the git runner (#382 review), so
 * no spelling of git gets past its budget, its kill or its write-lock refusal.
 */
export function isGitProgram(cmd: string): boolean {
  const base = cmd.split(/[\\/]/).pop()!.toLowerCase();
  return base === "git" || base === "git.exe";
}

/** How long one shell step may take: an npm install, a smoke test, a fetch. */
const STEP_BUDGET_MS = 15 * 60_000;

export const realShell: Shell = {
  run(cmd, args, cwd, env) {
    // git goes through the one git runner (src/git/daemon-git.ts), like every git Orchid starts;
    // anything else by its absolute path (src/fs/program.ts), never one found in `cwd` (#237).
    if (isGitProgram(cmd)) {
      // git's own default budget (src/git/process.ts), not a shell step's: a git that hangs is stopped sooner.
      const r = spawnGit(args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      // An exit of git's own is handed back as it is; shellGit decides which are answers.
      if (typeof r.status === "number" && !r.error) return { code: r.status, stdout: r.stdout, stderr: r.stderr };
      // No exit of its own: timed out, stopped, missing, or refused by Orchid (spawnGit's pid 0).
      const f = failureOf(r.pid === 0 && r.error ? r.error : r);
      const why = `git ${args[0] ?? ""} failed: ${f.cause || r.error?.message || "no exit status"}`;
      return { code: 1, stdout: "", stderr: why, failure: { why, fix: f.fix, kind: f.kind } };
    }
    const options = { cwd, env, encoding: "utf8" as const, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], timeout: STEP_BUDGET_MS };
    let program: string;
    try {
      program = programPath(cmd);
    } catch (err) {
      return { code: 1, stdout: "", stderr: (err as Error).message };
    }
    const r = spawnSync(program, args, options);
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
  },
};

/** One git run through a Shell: its output and exit status, or why it failed, with all git said (`detail`). */
export type ShellGit = { ok: true; out: string; status: number } | ({ ok: false; detail: string } & Exclude<Checked<string>, { ok: true }>);

/**
 * Git through a Shell, checked (#364): the one way Orchid's shell steps (release, update, setup,
 * the doctor) run git. `ok` with what git printed, or not, with why: a failed run has no output to
 * read as "no tag" or "no commits". An exit besides 0 is an answer only when the caller names it
 * (`answers`, with what it may say on stderr in `quiet`); `status` then says which.
 */
export function shellGit(shell: Shell, args: string[], cwd: string, o: { env?: NodeJS.ProcessEnv; answers?: number[]; quiet?: RegExp; what?: string } = {}): ShellGit {
  const r = shell.run("git", args, cwd, o.env);
  const what = o.what ?? `git ${args[0] ?? ""}`.trim();
  if (r.failure) return { ok: false, why: r.failure.why, fix: r.failure.fix, kind: r.failure.kind, detail: r.failure.why };
  const said = r.stderr.split(GIT_OUTPUT).map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  if (r.code === 0) return { ok: true, out: r.stdout, status: 0 };
  if ((o.answers ?? []).includes(r.code) && said.every((l) => o.quiet?.test(l))) return { ok: true, out: r.stdout, status: r.code };
  // No name and email to commit with: said plainly, with what to set, never git's own lines (#489).
  if (NO_IDENTITY_SAID.test(r.stderr)) return { ok: false, why: `${what} failed: git has no name and email to commit with. ${IDENTITY_FIX}`, fix: IDENTITY_FIX, kind: "no-identity", detail: `${r.stderr}\n${r.stdout}`.trim() };
  return { ok: false, why: `${what} failed: ${said[0] ?? `exit ${r.code}`}`, fix: "Run the same git command in the checkout to see what is wrong.", kind: "error", detail: `${r.stderr}\n${r.stdout}`.trim() };
}

/** shellGit's output, or a throw with why: for a step that can't go on without it. */
export function shellGitOut(shell: Shell, args: string[], cwd: string, o: { env?: NodeJS.ProcessEnv; what?: string } = {}): string {
  const r = shellGit(shell, args, cwd, o);
  if (!r.ok) throw new Error(r.why);
  return r.out;
}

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
  /** How Orchid is installed: a git checkout (default) or a global npm install, which moves by reinstalling. */
  kind?: InstallKind;
  /**
   * The install this record moves (installIdentity): several Orchid checkouts can share one state
   * folder, and only this one may act on it (#488). Records written before it have none.
   */
  root?: string;
}

/** An install's identity for update records: its real path, case-folded where the file system ignores case. */
export function installIdentity(root: string): string {
  let real: string;
  try {
    real = realpathSync.native(root);
  } catch {
    real = path.resolve(root);
  }
  return process.platform === "win32" || process.platform === "darwin" ? real.toLowerCase() : real;
}

export type InstallKind = "checkout" | "npm";

export function updateStateFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(orchidHome(env), BESIDE_JOBS_DB.update);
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
  kind?: InstallKind;
  /** The release the plan moves to, when it follows a tag. */
  tag?: string;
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
  if (isGitProgram(cmd)) {
    const g = shellGit(shell, args, cwd, { what });
    if (!g.ok) throw new Error(g.why);
    return g.out.trim();
  }
  const r = shell.run(cmd, args, cwd);
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().split(GIT_OUTPUT).slice(-5).join("\n")}`);
  return r.stdout.trim();
}

/** Files that need neither a build nor a restart when they change. */
const NO_RESTART = [/^plugin\//, /^docs\//, /\.md$/, /^\.claude-plugin\//];

/** Fetch and compare. Throws when the checkout has local changes or has diverged from `ref`; one that already contains `ref` is up to date. */
export function planUpdate(shell: Shell, root: string, ref = "origin/main"): UpdatePlan {
  const dirty = must(shell, "git", ["status", "--porcelain", "--untracked-files=no"], root, "git status");
  if (dirty) throw new Error(`The Orchid checkout at ${root} has uncommitted changes; commit or stash them first:\n${dirty}`);
  const isTag = !ref.includes("/");
  if (isTag) must(shell, "git", ["fetch", "-q", "origin", `refs/tags/${ref}:refs/tags/${ref}`], root, "git fetch");
  else {
    const [remote, ...branch] = ref.split("/");
    must(shell, "git", ["fetch", remote!, branch.join("/")], root, "git fetch");
  }
  const from = must(shell, "git", ["rev-parse", "HEAD"], root, "git rev-parse");
  const to = must(shell, "git", ["rev-parse", `${ref}^{commit}`], root, "git rev-parse");
  const tag = isTag ? ref : undefined;
  const current: UpdatePlan = { kind: "checkout", tag, root, from, to, ref, commits: [], files: [], upToDate: true, schemaChanged: false, pluginOnly: false };
  if (from === to) return current;
  // 1: not an ancestor. Any other failure stops the plan: never read as "has commits of its own".
  const ahead = shellGit(shell, ["merge-base", "--is-ancestor", from, to], root, { answers: [1] });
  if (!ahead.ok) throw new Error(ahead.why);
  if (ahead.status !== 0) {
    // Already contains it: a release is tagged on its branch, so main's merge of it is one commit past the tag.
    const contains = shellGit(shell, ["merge-base", "--is-ancestor", to, from], root, { answers: [1] });
    if (!contains.ok) throw new Error(contains.why);
    if (contains.status === 0) return current;
    throw new Error(`The Orchid checkout has commits that ${ref} does not (${from.slice(0, 7)}). Orchid only fast-forwards; sort the branch out by hand.`);
  }
  const commits = must(shell, "git", ["log", "--oneline", `${from}..${to}`], root, "git log").split(GIT_OUTPUT).filter(Boolean);
  const files = must(shell, "git", ["diff", "--name-only", from, to], root, "git diff").split(GIT_OUTPUT).filter(Boolean);
  return {
    kind: "checkout",
    tag,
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

/**
 * Install and smoke test the checkout as it is now. Throws on the first failure. There is no build
 * step: dist/ is committed (a `prepare` script would break git installs), and an older commit
 * without a committed dist/ builds it in its own `prepare` during `npm install`.
 */
function installAndSmoke(shell: Shell, root: string, expectSha: string, log: string[]): void {
  log.push("npm install");
  must(shell, "npm", ["install", "--no-audit", "--no-fund"], root, "npm install");
  log.push("smoke test: orchid --version");
  const out = must(shell, process.execPath, [path.join(root, "dist", "cli", "main.js"), "--version"], root, "smoke test (orchid --version)");
  if (!out.includes(expectSha.slice(0, 7))) throw new Error(`smoke test: the new build reports "${out}", not ${expectSha.slice(0, 7)}`);
}

/**
 * Fast-forward to the plan's target, install and smoke test; on failure go back to where it was,
 * unless that would move below a ledger (`ledgers`, read only if it goes back: see rollback).
 */
export function applyUpdate(shell: Shell, plan: Pick<UpdatePlan, "root" | "from" | "to" | "pluginOnly" | "kind">, ledgers: () => LedgerAt[]): ApplyResult {
  if (plan.kind === "npm") return applyNpmUpdate(shell, plan.root, plan.from, plan.to);
  const log: string[] = [];
  try {
    log.push(`git merge --ff-only ${plan.to.slice(0, 7)}`);
    must(shell, "git", ["merge", "--ff-only", plan.to], plan.root, "git merge --ff-only");
    if (!plan.pluginOnly) installAndSmoke(shell, plan.root, plan.to, log);
    return { ok: true, log };
  } catch (err) {
    const error = (err as Error).message;
    log.push(`failed: ${error}`);
    const back = rollback(shell, plan.root, plan.from, { skipBuild: plan.pluginOnly, ledgers });
    log.push(...back.log);
    return { ok: false, error: back.refused ? `${error}\n${back.refused}` : error, rolledBack: back.ok, log };
  }
}

/** A global npm install moves by reinstalling from the repository at the release tag, then checks the version it reports. */
function applyNpmUpdate(shell: Shell, root: string, from: string, to: string): ApplyResult {
  const log: string[] = [];
  const install = (tag: string) => {
    log.push(`npm install -g ${ORCHID_SOURCE}#${tag}`);
    must(shell, "npm", ["install", "-g", "--no-audit", "--no-fund", `${ORCHID_SOURCE}#${tag}`], root, "npm install -g");
    log.push("smoke test: orchid --version");
    const out = must(shell, "orchid", ["--version"], root, "smoke test (orchid --version)");
    if (!out.startsWith(tag.replace(/^v/, ""))) throw new Error(`smoke test: the new install reports "${out}", not ${tag}`);
  };
  try {
    install(to);
    return { ok: true, log };
  } catch (err) {
    const error = (err as Error).message;
    log.push(`failed: ${error}`);
    try {
      install(from);
      return { ok: false, error, rolledBack: true, log };
    } catch (back) {
      log.push(`rollback failed: ${(back as Error).message}`);
      return { ok: false, error, rolledBack: false, log };
    }
  }
}

/**
 * The ledger schema the code at `sha` reads (its SCHEMA_VERSION), from its source and without
 * running it: the length of the MIGRATIONS list in its src/ledger/schema.ts (#488).
 */
export function schemaVersionAt(shell: Shell, root: string, sha: string): { version: number } | { why: string } {
  const r = shellGit(shell, ["show", `${sha}:${SCHEMA_SOURCE}`], root, { what: "git show" });
  if (!r.ok) return { why: r.why };
  const version = countMigrations(r.out);
  return version === undefined ? { why: `${SCHEMA_SOURCE} at ${sha.slice(0, 7)} has no MIGRATIONS list Orchid can read` } : { version };
}

/**
 * Why moving the checkout back to `sha` must not happen, or undefined when it may: a known ledger
 * (`ledgers`, as the rollback would leave them) is at a schema `sha`'s code cannot open (#488).
 */
export function rollbackRefusal(shell: Shell, root: string, sha: string, ledgers: LedgerAt[]): string | undefined {
  // Nothing to protect: no need to read the target's schema at all.
  if (!ledgers.some((l) => l.unreadable || (l.version ?? 0) > 0)) return undefined;
  const at = schemaVersionAt(shell, root, sha);
  const head = shellGit(shell, ["rev-parse", "HEAD"], root);
  return schemaRefusal({ root, sha, target: "version" in at ? at.version : undefined, why: "why" in at ? at.why : undefined, ledgers, stays: head.ok ? head.out.trim() : undefined });
}

/**
 * Put the checkout back on `sha`, reinstall and smoke test it. The one way Orchid moves its install
 * backwards, so it is where a move below a ledger is refused (`refused`): `ledgers` lists every known
 * ledger as the rollback would leave it (src/update/schema-guard.ts), read only now.
 */
export function rollback(shell: Shell, root: string, sha: string, o: { skipBuild?: boolean; ledgers: () => LedgerAt[] }): ApplyResult & { refused?: string } {
  const refused = rollbackRefusal(shell, root, sha, o.ledgers());
  if (refused) return { ok: false, error: refused, refused, log: [`rollback refused: ${refused}`] };
  const log = [`rollback: git reset --keep ${sha.slice(0, 7)}`];
  try {
    must(shell, "git", ["reset", "--keep", sha], root, "git reset --keep");
    if (!o.skipBuild) installAndSmoke(shell, root, sha, log);
    return { ok: true, log };
  } catch (err) {
    log.push(`rollback failed: ${(err as Error).message}`);
    return { ok: false, error: (err as Error).message, log };
  }
}

/** A short text for `orchid update --check` and the alerts. */
export function describePlan(plan: UpdatePlan): string {
  const short = (x: string) => (/^v?\d+\.\d+/.test(x) ? x : x.slice(0, 7));
  if (plan.upToDate) return `Orchid is up to date (${plan.tag ?? short(plan.from)}).`;
  if (plan.kind === "npm") return `Orchid ${plan.from} → ${plan.to} (a global npm install: it reinstalls from ${ORCHID_SOURCE}#${plan.to} and checks the version).`;
  return [
    `Orchid ${plan.from.slice(0, 7)} → ${plan.tag ?? plan.to.slice(0, 7)} (${plan.commits.length} commit(s)):`,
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
  const file = path.join(orchidHome(env), BESIDE_JOBS_DB.daemon);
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
  writeFileSync(path.join(orchidHome(env), BESIDE_JOBS_DB.daemon), JSON.stringify({ pid, startedAt: new Date().toISOString() }) + "\n");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Releases: what to update to, and noticing a new one

/** Where Orchid's releases come from. */
export const ORCHID_SOURCE = "github:cascadingdynamo/orchid";
export const ORCHID_URL = "https://github.com/cascadingdynamo/orchid";

/** A git checkout updates with git; anything else (a global npm install) by reinstalling. */
export function installKind(root: string): InstallKind {
  return existsSync(path.join(root, ".git")) ? "checkout" : "npm";
}

/** The version this install reports in its package.json. */
export function installedVersion(root: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

const SEMVER = /^v(\d+)\.(\d+)\.(\d+)$/;

export function compareTags(a: string, b: string): number {
  const x = SEMVER.exec(a)!.slice(1).map(Number);
  const y = SEMVER.exec(b)!.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/** Final release tags (vX.Y.Z, no prerelease suffix) on Orchid's remote, oldest first. */
export function remoteReleaseTags(shell: Shell, root: string): string[] {
  const kind = installKind(root);
  // 2: no remote named origin, so the official one. A failed read is not "no origin" (#364).
  const origin = kind === "checkout" ? shellGit(shell, ["remote", "get-url", "origin"], root, { answers: [2], quiet: /^error: No such remote/ }) : undefined;
  if (origin && !origin.ok) throw new Error(`Could not read the Orchid checkout's origin (${origin.why}).`);
  const remote = (origin?.ok && origin.status === 0 ? origin.out.trim() : "") || `${ORCHID_URL}.git`;
  // An install is not a repository: ls-remote runs outside every project (#184), so no config planted above the temp folder (a credential helper, core.sshCommand) runs.
  const outside = kind === "checkout" ? undefined : outsideProjects();
  const r = outside ? shellGit(shell, ["ls-remote", "--tags", "--refs", remote], outside.cwd, { env: outside.env }) : shellGit(shell, ["ls-remote", "--tags", "--refs", remote], root);
  if (!r.ok) throw new Error(`Could not list Orchid's releases (${r.why}).`);
  return r.out
    .split(GIT_OUTPUT)
    .map((l) => l.split("\t")[1]?.replace("refs/tags/", "") ?? "")
    .filter((t) => SEMVER.test(t))
    .sort(compareTags);
}

/** The ref `orchid update` moves to by default: the newest release tag, or origin/main while there are none. */
export function defaultUpdateRef(shell: Shell, root: string): { ref: string; note?: string } {
  const tags = remoteReleaseTags(shell, root);
  if (tags.length) return { ref: tags.at(-1)! };
  return { ref: "origin/main", note: "Orchid has no releases yet, so this follows origin/main." };
}

/** An update plan for this install: a git plan for a checkout, a reinstall for an npm install. */
export function planInstallUpdate(shell: Shell, root: string, ref: string): UpdatePlan {
  if (installKind(root) === "checkout") return planUpdate(shell, root, ref);
  if (ref.includes("/")) throw new Error(`An npm install follows releases only; ${ref} is a branch. Give a release tag (such as v0.2.0), or use a git checkout of Orchid.`);
  const current = `v${installedVersion(root) ?? "0.0.0"}`;
  const upToDate = SEMVER.test(current) && SEMVER.test(ref) && compareTags(current, ref) >= 0;
  return { kind: "npm", tag: ref, root, from: current, to: ref, ref, commits: [], files: [], upToDate, schemaChanged: false, pluginOnly: false };
}

export interface UpdateCheck {
  checkedAt: string;
  current: string;
  latest?: string;
  available: boolean;
  url?: string;
  error?: string;
}

const checkFile = (env: NodeJS.ProcessEnv) => path.join(orchidHome(env), BESIDE_JOBS_DB.updateCheck);

export function readUpdateCheck(env: NodeJS.ProcessEnv = process.env): UpdateCheck | undefined {
  try {
    return JSON.parse(readFileSync(checkFile(env), "utf8")) as UpdateCheck;
  } catch {
    return undefined;
  }
}

/** Look for a newer release, at most once per `everyMs` (a day by default); the result is kept machine-wide. */
export function checkForUpdate(shell: Shell, root: string, env: NodeJS.ProcessEnv = process.env, now = Date.now(), everyMs = 86_400_000): UpdateCheck {
  const last = readUpdateCheck(env);
  if (last && now - Date.parse(last.checkedAt) < everyMs) return last;
  const current = `v${installedVersion(root) ?? "0.0.0"}`;
  let result: UpdateCheck;
  try {
    const latest = remoteReleaseTags(shell, root).at(-1);
    const available = Boolean(latest && SEMVER.test(current) && compareTags(latest, current) > 0);
    result = { checkedAt: new Date(now).toISOString(), current, latest, available, url: latest ? `${ORCHID_URL}/releases/tag/${latest}` : undefined };
  } catch (err) {
    result = { checkedAt: new Date(now).toISOString(), current, available: false, error: (err as Error).message };
  }
  mkdirSync(orchidHome(env), { recursive: true });
  writeFileSync(checkFile(env), JSON.stringify(result, null, 2) + "\n");
  return result;
}
