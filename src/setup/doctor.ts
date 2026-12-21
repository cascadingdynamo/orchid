import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import { worktreesRoot } from "../git/admin.js";
import { sandboxLoosened } from "../models/subagent.js";
import { firstRun, firstRunProblem } from "../git/first-run.js";
import { FIRST_COMMIT, IDENTITY_FIX, shortBranch } from "../git/unborn.js";
import os from "node:os";
import path from "node:path";
import { CONFIG_FILE, ConfigError, loadConfig, narrowedWorkerBash, type OrchidConfig } from "../config.js";
import { claudeAttributionProblem } from "../attribution/attribution.js";
import { ORCHID_PLUGIN, ownerCommand, pluginInstallCommands, visibleText } from "../plugin/plugin.js";
import { groupLabel, missingHookGroups, settingsRunOrchid } from "../hooks/hook-set.js";
import { listSkills, type SessionLoaded } from "../skills/skills.js";
import { authProblem, billingKind, loginKind, parseAuthStatus } from "../supervisor/auth.js";
import { usd } from "../streams/spend.js";
import { modeText } from "../streams/usage-hold.js";
import { tryReal } from "../authority/real-path.js";
import { ORCHID_SOURCE, orchidRoot, shellGit, type Shell } from "../update/update.js";
import { claudeVersionProblem, parseClaudeVersion } from "../update/versions.js";
import { orchidEnvFile, readEnvFile, SECRET_VARS } from "./env.js";
import { dashboardSettingsFile, listenAddress, readDashboardSettings, whoCanSee } from "../dashboard-settings.js";
import { lockfileConflict, lockfileIn, lockfileList } from "./lockfile.js";
import { Ledger } from "../ledger/ledger.js";
import { emptyDir } from "./empty-dir.js";
import { envDir, holds, orchidUserDir, ownerUserDir, readRunningRecord, readRunningRecords, runningUserDirRecord, secretsFolderProblem } from "./user-paths.js";
import { agentReach, agentWriteAreas, defaultDomains, installHelp, projectWritable, sandboxSupport, UNSANDBOXED_BADGE } from "../authority/sandbox.js";
import { detectForge, forgeNamingProblem } from "../forge/forge.js";
import { githubToken, GITHUB_TOKEN_VAR, runForgeSync } from "../forge/cli.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { ignoresOrchid } from "../init.js";

/** Where to get git, by platform. */
export const GIT_INSTALL =
  process.platform === "win32"
    ? "Install it from https://git-scm.com/download/win (or: winget install Git.Git)."
    : process.platform === "darwin"
      ? "Install it with: xcode-select --install (or brew install git, or https://git-scm.com/download/mac)."
      : "Install it with your package manager (sudo apt install git, sudo dnf install git, ...) or see https://git-scm.com/download/linux.";

/**
 * `orchid doctor`: everything Orchid needs, each with how to fix it. `orchid setup` runs the
 * same checks first. Secrets are reported as set or missing, never shown.
 */

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  level: CheckLevel;
  detail: string;
  fix?: string;
  /** A failure here stops `orchid setup`: nothing after it can work. Others it reports and goes on. */
  blocking?: boolean;
}

export interface DoctorOptions {
  /** The project folder (a git checkout), or undefined to check only the machine. */
  root?: string;
  env: NodeJS.ProcessEnv;
  shell: Shell;
  home?: string;
  nodeVersion?: string;
  /** Orchid's plugin folder. */
  orchidPlugin?: string;
  /** The platform the sandbox check reads (default this one). */
  platform?: NodeJS.Platform;
  /** What the last supervised session loaded (readLoaded): its failed MCP servers and plugin errors get a line each (#266). */
  loaded?: SessionLoaded;
  /** CPU threads (os.cpus().length) and total memory in MB the test-slot recommendation reads (default this machine's). */
  threads?: number;
  totalMb?: number;
}

/** Memory kept for the owner, and assumed per test run, in the test-slot heuristic. */
const OWNER_GB = 4;
const GB_PER_TEST_RUN = 4;

/**
 * A heuristic, not a measurement: half the CPU threads (a test runner uses several), and the memory left
 * after OWNER_GB for the owner at GB_PER_TEST_RUN each; the smaller wins, at least 1. The queue then
 * runs fewer when measured free memory is short (docs/guide/quality.md); this only sets the ceiling.
 */
export function recommendTestSlots(threads: number, totalMb: number): { slots: number; reason: string } {
  const gb = Math.round(totalMb / 1024);
  const slots = Math.max(1, Math.min(Math.floor(threads / 2), Math.floor((gb - OWNER_GB) / GB_PER_TEST_RUN)));
  return { slots, reason: `${threads} CPU threads, ${gb} GB: ${slots} test slot${slots === 1 ? "" : "s"}` };
}

/** The recommendation as a doctor line, next to what the project's config has. */
export function testSlotsCheck(o: DoctorOptions, config: OrchidConfig | undefined): Check {
  const threads = o.threads ?? (os.availableParallelism?.() ?? os.cpus().length);
  const r = recommendTestSlots(threads, o.totalMb ?? Math.round(os.totalmem() / 1024 / 1024));
  const set = config?.pools.test;
  const now = set === undefined ? "" : set === r.slots ? "; pools.test matches" : `; pools.test is ${set} (set it in ${CONFIG_FILE} to follow this)`;
  return { name: "Test slots", level: "ok", detail: `${r.reason} recommended (a heuristic: half the CPU threads, ${GB_PER_TEST_RUN} GB a run after ${OWNER_GB} GB for you)${now}` };
}

/** The places agents work in, beside the project. */
function placesOf(root: string): string[] {
  try {
    return readdirSync(worktreesRoot(root)).map((n) => path.join(worktreesRoot(root), n));
  } catch {
    return [];
  }
}

/**
 * The OS sandbox around agents' commands (docs/guide/sandbox.md): present, missing and required
 * (agents do not start), or missing and turned off by the owner (restricted mode, a lasting badge).
 */
export function sandboxCheck(o: DoctorOptions, config: OrchidConfig | undefined): Check[] {
  const platform = o.platform ?? process.platform;
  const support = sandboxSupport(platform, (n) => Boolean(which(o.shell, n, o.env)));
  const required = config?.agentSandbox.required ?? true;
  const out: Check[] = [];
  if (support.supported) out.push({ name: "Agent sandbox", level: "ok", detail: platform === "darwin" ? "macOS Seatbelt" : "bubblewrap and socat found" });
  else if (required) out.push({ name: "Agent sandbox", level: "fail", detail: `${support.reason}; Orchid starts no agents without it`, fix: [...installHelp(support), ...(support.missing.length ? [] : ["Run Orchid under WSL2 or Linux, or set agentSandbox.required to false in orchid.config.json for restricted mode (every command past reading asks you)."])].join("\n    ") });
  else out.push({ name: "Agent sandbox", level: "warn", detail: `${UNSANDBOXED_BADGE}: ${support.reason}, and agentSandbox.required is off, so agents run unsandboxed and every command past reading asks you`, fix: installHelp(support).join("\n    ") || undefined });
  // Why sandboxed workers are still held to the strict command checks (sandboxIsControl), for every settings file a session reads.
  if (support.supported && required) {
    const places = o.root ? [o.root, ...placesOf(o.root)] : [];
    const loosened = sandboxLoosened(places, o.env, o.home ?? os.homedir(), platform);
    const narrowed = config ? narrowedWorkerBash(config) : [];
    const why = [...loosened, ...(narrowed.length ? [`workerBash lacks ${narrowed.join(", ")}`] : [])];
    if (why.length) out.push({ name: "Worker commands", level: "warn", detail: `workers may run only the programs in workerBash, because ${why.join(" and ")}`, fix: "Remove those sandbox settings, or put the programs back, if you want sandboxed workers to run any program." });
  }
  return out;
}

/**
 * The environment of a program doctor runs that is not a forge CLI: without Orchid's secrets (the
 * bot token, the push URL, every GitHub login), which only Orchid and the forge helper use (#80).
 */
export function plainEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of SECRET_VARS) delete out[k];
  return out;
}

const which = (shell: Shell, cmd: string, env?: NodeJS.ProcessEnv) => {
  // `where` looks in its working folder first: Orchid's empty folder, not the temp folder agents write to (#184).
  const r = shell.run(process.platform === "win32" ? "where" : "which", [cmd], emptyDir(env), env && plainEnv(env));
  return r.code === 0 ? r.stdout.split(LINE_BREAK)[0]?.trim() : undefined;
};

/** The project's config as the checks see it: absent, loaded, or the reason it would not load. */
type ConfigRead = { config?: OrchidConfig; check?: Check };

function readConfig(root: string | undefined): ConfigRead {
  if (!root || !existsSync(path.join(root, CONFIG_FILE))) return {};
  try {
    return { config: loadConfig(root) };
  } catch (err) {
    const fix = err instanceof ConfigError ? err.fix : `Correct ${path.join(root, CONFIG_FILE)}`;
    return { check: { name: "Config", level: "fail", blocking: true, detail: err instanceof ConfigError ? err.detail : (err as Error).message, fix: `${fix.replace(/\.$/, "")} (\`orchid doctor\` again to check).` } };
  }
}

/** API billing's spending budget (#142): what it is, or that none is set, so Orchid spends nothing. */
function apiBudgetCheck(config: OrchidConfig): Check {
  const { monthlyUsd, accountMonthlyUsd } = config.apiBudget;
  const account = accountMonthlyUsd !== undefined ? `, ${usd(accountMonthlyUsd)} for all projects together` : "";
  return monthlyUsd > 0
    ? { name: "API budget", level: "ok", detail: `${usd(monthlyUsd)} a month for this project${account}` }
    : { name: "API budget", level: "warn", detail: "API billing is on and no budget is set, so Orchid spends nothing", fix: "Set apiBudget.monthlyUsd in orchid.config.json (US dollars a month), or run orchid setup." };
}

/**
 * The usage mode and hard limit (#232), so the owner sees how Orchid paces without reading the
 * config, and what happens if usage reaches 100%. `orchid setup` shows it with the project checks.
 */
export function usagePacingCheck(config: OrchidConfig): Check {
  return {
    name: "Usage pacing",
    level: "ok",
    detail: `${modeText(config.usage)}. At 100% of a limit, your account's usage limit stops every session, the orchestrator's too, until that limit resets`,
  };
}

/**
 * git's version. Orchid's git in agents' repositories sets GIT_NO_LAZY_FETCH (src/git/daemon-git.ts),
 * which git honours from 2.45.1: an older git may fetch a missing object from a promisor remote an
 * agent's config names, running that remote's upload-pack. A warning, not a minimum (PR #283 review).
 */
function gitVersionCheck(text: string): Check {
  const [major = 0, minor = 0, patch = 0] = (/(\d+)\.(\d+)(?:\.(\d+))?/.exec(text)?.slice(1) ?? []).map((n) => Number(n ?? 0));
  const ok = major > 2 || (major === 2 && (minor > 45 || (minor === 45 && patch >= 1)));
  if (ok) return { name: "git", level: "ok", detail: text };
  return { name: "git", level: "warn", detail: `${text}; git before 2.45.1 ignores GIT_NO_LAZY_FETCH, so Orchid's git in an agent's repository could fetch a missing object from a remote that repository's config names`, fix: `Update git to 2.45.1 or newer. ${GIT_INSTALL}` };
}

/**
 * One check of the doctor's: the name its line takes if it throws, and what it reports (one line,
 * several, or none). Every check runs through runSteps, so none can stop the doctor (#303 review,
 * round 4): a bad secrets file once made `gh auth status` throw, and the doctor printed only that.
 */
export interface DoctorStep {
  name: string;
  run: () => Check | Check[] | undefined;
  /** A throw here stops `orchid setup`, as this check's own failure would. */
  blocking?: boolean;
}

/**
 * Run each step in its own try: a step that throws becomes a failed line with its message, and
 * every step after it still runs. The one way the doctor's checks are run (machineChecks,
 * projectChecks, runDoctor); test/setup/doctor-steps.test.ts makes each step throw in turn.
 */
export function runSteps(steps: DoctorStep[]): Check[] {
  const out: Check[] = [];
  for (const step of steps) {
    try {
      const r = step.run();
      if (r) out.push(...(Array.isArray(r) ? r : [r]));
    } catch (err) {
      out.push({ name: step.name, level: "fail", detail: err instanceof Error ? err.message : String(err), ...(step.blocking ? { blocking: true } : {}) });
    }
  }
  return out;
}

/** `make()` run once, on first use: what several steps share, so no step depends on another having run. */
function once<T>(make: () => T): () => T {
  let done: { v: T } | undefined;
  return () => (done ??= { v: make() }).v;
}

const INSTALL_ORCHID = `npm install -g "${ORCHID_SOURCE}#semver:*"`;

/** The all-Windows case never reaches Node. The README checks it in the shell (#551). */
export function wslStep(o: DoctorOptions, roots = o.root ? [o.root] : []): DoctorStep {
  return {
    name: "WSL",
    run: () => {
      if ((o.platform ?? process.platform) !== "linux" || !(o.env.WSL_DISTRO_NAME || /microsoft/i.test(os.release() + os.version()))) return [];
      const out: Check[] = [];
      const warn = (name: string, paths: (string | undefined)[], fix: string) => {
        for (const file of paths) {
          if (!file) continue;
          const drive = [file, tryReal(file)].find((p) => p && /^\/mnt\/[a-z](?:\/|$)/i.test(p));
          if (drive) {
            out.push({ name: "WSL", level: "warn", detail: `${name} is on a Windows drive (${drive})`, fix });
            break;
          }
        }
      };
      const first = (name: string) => which(o.shell, name, o.env);
      const node = "Install Linux Node.js 22.13+ with npm inside WSL (nvm install --lts), then reopen the WSL terminal.";
      warn("node", [process.execPath, first("node")], node);
      warn("npm", [first("npm")], node);
      warn("claude", [first("claude")], "Use the Claude Code Linux installer in WSL (https://code.claude.com/docs/en/setup) and log in there.");
      warn("orchid", [process.argv[1], orchidRoot(), first("orchid")], `Use Linux npm inside WSL to run ${INSTALL_ORCHID}, then run hash -r.`);
      for (const root of roots) warn("Project", [root], "Work in a checkout under your WSL home folder, for example ~/projects.");
      return out;
    },
  };
}

/** The machine's checks, each a step (runSteps). */
export function machineSteps(o: DoctorOptions): DoctorStep[] {
  // Read the project config once, on first use: a bad config is its own line, never a login or version problem.
  const read = once(() => readConfig(o.root));
  const config = () => read().config;
  return [
    { name: "Config", blocking: true, run: () => read().check },
    wslStep(o),
    {
      name: "Node.js",
      blocking: true,
      run: () => {
        const node = o.nodeVersion ?? process.version;
        const [major = 0, minor = 0] = (/^v?(\d+)\.(\d+)/.exec(node)?.slice(1) ?? []).map(Number);
        // node:sqlite (the ledger and job queue) is unflagged from 22.13.
        const nodeOk = major > 22 || (major === 22 && minor >= 13);
        return nodeOk ? { name: "Node.js", level: "ok", detail: node } : { name: "Node.js", level: "fail", blocking: true, detail: `${node}; Orchid needs 22.13 or newer`, fix: "Install Node.js 22.13 or newer, ideally the current LTS (https://nodejs.org)." };
      },
    },
    {
      name: "git",
      blocking: true,
      run: () => {
        const git = shellGit(o.shell, ["--version"], emptyDir(o.env), { env: plainEnv(o.env) });
        if (git.ok) return gitVersionCheck(git.out.trim());
        // git that is there but hangs or is stopped is not "not found".
        if (git.kind === "timeout" || git.kind === "signal" || git.kind === "refused") return { name: "git", level: "fail", blocking: true, detail: git.why, fix: git.fix };
        return { name: "git", level: "fail", blocking: true, detail: "not found; Orchid keeps every change on a git branch", fix: GIT_INSTALL };
      },
    },
    {
      name: "orchid on PATH",
      run: () => {
        const orchid = which(o.shell, "orchid", o.env);
        return orchid
          ? { name: "orchid on PATH", level: "ok", detail: orchid }
          : { name: "orchid on PATH", level: "fail", detail: "Claude Code's hooks call `orchid`, which is not on PATH", fix: INSTALL_ORCHID + " (or `npm link` in your Orchid checkout)." };
      },
    },
    { name: "Claude Code", blocking: true, run: () => claudeChecks(o, config()) },
    { name: "Agent sandbox", run: () => sandboxCheck(o, config()) },
    { name: "Agents' PATH", run: () => agentPathCheck(o.env, o.home) },
    { name: "Agents' cd", run: () => agentCdCheck(o.env, o.home) },
    { name: "Test slots", run: () => testSlotsCheck(o, config()) },
    {
      name: "GitHub CLI",
      run: () => {
        const gh = which(o.shell, "gh", o.env);
        if (!gh) return { name: "GitHub CLI", level: "warn", detail: "not found; only needed for the GitHub sync and `orchid ci sync`", fix: "Install gh (https://cli.github.com) and run `gh auth login`." };
        const status = runForgeSync(o.shell, gh, ["auth", "status"], emptyDir(o.env), o.env);
        return status.code === 0 ? { name: "GitHub CLI", level: "ok", detail: "logged in" } : { name: "GitHub CLI", level: "warn", detail: "not logged in; only needed for the GitHub sync", fix: "gh auth login" };
      },
    },
    { name: "Discord", run: () => discordChecks(o.env) },
    { name: "Orchid's folder", run: () => userDirCheck(o.env, o.platform, o.home) },
    {
      name: "Secrets file",
      run: () => {
        const home = o.home ?? os.homedir();
        return envFileCheck(o.env, home, o.root ? agentPlaces(o.root, config(), home) : undefined);
      },
    },
    { name: "Dashboard", run: () => dashboardCheck(o.env, o.home) },
  ];
}

export function machineChecks(o: DoctorOptions): Check[] {
  return runSteps(machineSteps(o));
}

/** Claude Code's version and login, and API billing's budget when sessions bill the API. */
function claudeChecks(o: DoctorOptions, config: OrchidConfig | undefined): Check[] {
  const out: Check[] = [];
  const claude = which(o.shell, "claude", o.env);
  if (!claude) return [{ name: "Claude Code", level: "fail", blocking: true, detail: "the `claude` CLI is not on PATH", fix: "Install Claude Code (https://code.claude.com) and run `claude` once to log in." }];
  const version = parseClaudeVersion(o.shell.run(claude, ["--version"], emptyDir(o.env), plainEnv(o.env)).stdout);
  const problem = config ? claudeVersionProblem(version, config.claudeCode) : undefined;
  out.push(problem ? { name: "Claude Code", level: "fail", blocking: true, detail: problem } : { name: "Claude Code", level: "ok", detail: `${version ?? "unknown version"} at ${claude}` });
  const env = plainEnv(o.env);
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  // Without the API variables, so the status shows the subscription login sessions will use (#20).
  const auth = o.shell.run(claude, ["auth", "status"], emptyDir(o.env), env);
  let status: ReturnType<typeof parseAuthStatus> | undefined;
  try {
    status = parseAuthStatus(auth.stdout);
  } catch {
    status = undefined;
  }
  const p = status && authProblem(status, config?.allowApiBilling ?? false, o.env);
  // API billing: an API login, or an API key in the environment sessions start with (set and non-empty, #142).
  const billing = status ? billingKind({ allowApiBilling: config?.allowApiBilling ?? false }, loginKind(status), o.env) : "subscription";
  out.push(
    !status
      ? { name: "Claude login", level: "fail", blocking: true, detail: "could not read `claude auth status`", fix: "Run `claude` once and log in with your Claude account." }
      : p
        ? { name: "Claude login", level: "fail", blocking: true, detail: p }
        : { name: "Claude login", level: "ok", detail: status.loggedIn ? `${status.authMethod ?? "logged in"} (${billing === "api" ? "API billing" : "your subscription"})` : "not logged in; sessions use the API key in the environment (API billing)" },
  );
  if (status && !p && billing === "api" && config) out.push(apiBudgetCheck(config));
  return out;
}

/** Discord's three values, from the environment or the secrets file; a file Orchid must not read is its own failed line. */
function discordChecks(env: NodeJS.ProcessEnv): Check[] {
  const out: Check[] = [];
  const file = orchidEnvFile(env);
  let saved: Record<string, string> = {};
  try {
    saved = readEnvFile(file);
  } catch (err) {
    out.push({ name: "Secrets file", level: "fail", detail: (err as Error).message });
  }
  const has = (k: string) => Boolean(env[k] || saved[k]);
  const discord = ["DISCORD_TOKEN", "DISCORD_OWNER_ID", "DISCORD_GUILD_ID"];
  const missing = discord.filter((k) => !has(k));
  if (missing.length === discord.length) out.push({ name: "Discord", level: "warn", detail: "not set up; Orchid runs in the terminal (`orchid supervise --no-discord`)", fix: "orchid setup --discord" });
  else if (missing.length) out.push({ name: "Discord", level: "fail", detail: `missing ${missing.join(", ")}`, fix: "orchid setup --discord" });
  else out.push({ name: "Discord", level: "ok", detail: `token, owner and server set (${env.DISCORD_TOKEN ? "from the environment" : file})` });
  return out;
}

/** The largest shell snapshot doctor reads (round 11): a larger one is skipped, as Claude Code's are a few KiB. */
export const SNAPSHOT_CAP = 4 * 1024 * 1024;

/**
 * The newest Claude Code shell snapshot that is a regular file under SNAPSHOT_CAP, and its text
 * (round 11): an entry that is a folder, a FIFO or too big is passed over for the next newest. The
 * file is opened without waiting (O_NONBLOCK) and checked on the open descriptor, so a FIFO put in
 * its place never hangs doctor. Undefined when there is none.
 */
function newestSnapshot(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const dir = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "shell-snapshots");
  let entries: { file: string; at: number }[] = [];
  try {
    for (const f of readdirSync(dir)) {
      if (!/^snapshot-.*\.sh$/.test(f)) continue;
      try {
        entries.push({ file: path.join(dir, f), at: statSync(path.join(dir, f)).mtimeMs });
      } catch {
        // Gone, or a link to nothing: not a snapshot.
      }
    }
  } catch {
    entries = [];
  }
  entries.sort((a, b) => b.at - a.at);
  for (const { file } of entries) {
    let fd: number | undefined;
    try {
      fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > SNAPSHOT_CAP) continue;
      return readFileSync(fd, "utf8");
    } catch {
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return undefined;
}

/** A shell word's value as bash reads it: `'...'` literal, `"..."` and `$'...'` with their escapes, bare with `\` dropped. */
function shellValue(raw: string): string {
  const v = raw.trim();
  if (v.startsWith("$'") && v.endsWith("'")) {
    return v.slice(2, -1).replace(/\\(x[0-9A-Fa-f]{1,2}|[0-7]{1,3}|u[0-9A-Fa-f]{1,4}|.)/g, (_m, e: string) => {
      if (/^x/.test(e)) return String.fromCharCode(parseInt(e.slice(1), 16));
      if (/^u/.test(e)) return String.fromCharCode(parseInt(e.slice(1), 16));
      if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
      return ({ n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v" } as Record<string, string>)[e] ?? e;
    });
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1);
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) return v.slice(1, -1).replace(/\\([$`"\\])/g, "$1");
  return v.replace(/\\(.)/g, "$1");
}

/** A shell word made of quoted and bare parts (`a'b'"c"$'d'`) as bash reads it, each part by shellValue. */
function shellWord(raw: string): string {
  return [...raw.matchAll(/\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|(?:\\.|[^'"\\$]|\$(?!'))+/g)].map((m) => shellValue(m[0])).join("");
}

/**
 * Relative PATH entries in the shell Claude Code gives agents (#226 round 10). Claude Code runs an
 * agent's commands in a snapshot of the owner's shell (`<config>/shell-snapshots/snapshot-*.sh`),
 * which re-exports the PATH the owner's startup files build, over the PATH Orchid starts the session
 * with. An entry such as `.` or `./node_modules/.bin`, or an empty one, makes a program an agent
 * writes into its folder run in place of the real one: the gzip tar starts for -z, say. Reads the
 * newest snapshot only (newestSnapshot); ok when there is none yet. `export PATH=`, `declare -x
 * PATH=` and plain `PATH=` are read, with their quoting; `~` and `~/x` are absolute (round 11).
 */
export function agentPathCheck(env: NodeJS.ProcessEnv, home = os.homedir()): Check {
  const name = "Agents' PATH";
  const text = newestSnapshot(env, home);
  if (text === undefined) return { name, level: "ok", detail: "no Claude Code shell snapshot yet" };
  let value: string | undefined;
  for (const line of text.split(LINE_BREAK)) {
    // `export FOO=1 PATH=...` too (round 12): every PATH= word of an export, declare, typeset or plain assignment line.
    if (!/^(?:export\s|(?:declare|typeset)\s+-[A-Za-z]*\s|[A-Za-z_]\w*=)/.test(line.trim())) continue;
    for (const m of line.trim().matchAll(/(?:^|\s)PATH=((?:\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])*)/g)) {
      // `$PATH` and `${PATH}` are the value before (round 12): what the line adds is judged, not the inherited part.
      value = shellWord(m[1]!)
        .split(":")
        .flatMap((e) => (e === "$PATH" || e === "${PATH}" ? (value === undefined ? [] : value.split(":")) : [e]))
        .join(":");
    }
  }
  if (value === undefined) return { name, level: "ok", detail: "the shell snapshot sets no PATH" };
  const absolute = (e: string) => e.startsWith("/") || /^~[^/]*(\/|$)/.test(e) || /^\$\{?HOME\b/.test(e) || /^[A-Za-z]:[\\/]/.test(e) || e.startsWith("\\\\");
  const relative = [...new Set(value.split(":").filter((e) => !absolute(e)))];
  if (!relative.length) return { name, level: "ok", detail: "only absolute folders" };
  const shown = relative.map((e) => (e === "" ? "an empty entry" : e)).join(", ");
  return {
    name,
    level: "warn",
    detail: `the shell Claude Code gives agents has ${shown} on PATH, from your shell's startup files: a program an agent writes into its folder under a name it runs (gzip, say, which tar runs for -z) would run in place of the real one`,
    fix: "Remove the relative entries from PATH in your shell's startup files (~/.bashrc, ~/.zshrc, ~/.profile), or add them only in interactive shells.",
  };
}

/**
 * Whether the shell Claude Code gives agents makes `cd`, `pushd` or `popd` a function (round 11):
 * zoxide (`--cmd cd`) and rvm do. Orchid works out the folder a command runs in from where bash's
 * own cd goes (src/shell/walk.ts); a function may go anywhere.
 */
export function agentCdCheck(env: NodeJS.ProcessEnv, home = os.homedir()): Check {
  const name = "Agents' cd";
  const text = newestSnapshot(env, home);
  if (text === undefined) return { name, level: "ok", detail: "no Claude Code shell snapshot yet" };
  // `eval $'cd () ...` (Claude Code's form), `cd () {`, `cd() {` and `function cd {`; and an alias
  // (round 12: `alias cd=z`, `alias -- cd=z`), which a snapshot that sets expand_aliases uses.
  const defined = /^\s*(?:eval\s+\$?['"])?\s*(?:function\s+(cd|pushd|popd)\b|(cd|pushd|popd)\s*\(\s*\)|alias\s+(?:--\s+)?['"]?(cd|pushd|popd)=)/m.exec(text);
  if (!defined) return { name, level: "ok", detail: "cd is bash's own" };
  const which = defined[1] ?? defined[2] ?? defined[3];
  return {
    name,
    level: "warn",
    detail: `the shell Claude Code gives agents makes ${which} a function or an alias, from your shell's startup files (zoxide and rvm do this). Orchid works out which folder a command runs in from where bash's own ${which} goes, so it may judge a path from the wrong folder`,
    fix: `Leave ${which} as bash's own in your shell's startup files: for zoxide, use \`zoxide init bash\` without \`--cmd cd\` and type z to jump.`,
  };
}

/**
 * A warning when this shell's private folder is not the one the running Orchid recorded (#188):
 * the shell and the service set XDG_CONFIG_HOME differently, so `orchid setup` here writes a
 * secrets file the running Orchid neither reads nor hides from its agents. Also when the record is
 * ignored (#303): not yours alone, or left by an Orchid that is no longer running.
 */
export function userDirCheck(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): Check | undefined {
  // Two running Orchids, each with its own folder: this shell's and the default (review of #499).
  const live = readRunningRecords(env, platform, home).flatMap((r) => (r.state === "ok" ? [r] : []));
  if (live.length > 1 && new Set(live.map((r) => path.resolve(r.dir))).size > 1) {
    const [shell, standard] = live;
    return {
      name: "Orchid's folder",
      level: "warn",
      detail: `two running Orchids use different private folders: ${shell!.dir} (process ${shell!.pid}) and ${standard!.dir} (process ${standard!.pid}); your dashboard commands use ${standard!.dir}`,
      fix: "Stop the Orchid you don't mean to run, or set XDG_CONFIG_HOME in this shell as that Orchid has it.",
    };
  }
  const record = readRunningRecord(env, platform, home);
  const file = record.state === "none" ? runningUserDirRecord(env, platform, home) : record.file;
  if (record.state === "untrusted") {
    return {
      name: "Orchid's folder",
      level: "warn",
      detail: `Orchid ignores its record of the running Orchid's folder, because ${record.reason}; your dashboard commands use this shell's folder instead`,
      fix: `Stop Orchid, delete ${file}, and start Orchid again: it writes a new one.`,
    };
  }
  if (record.state === "stale") {
    return {
      name: "Orchid's folder",
      level: "warn",
      detail: `the record of the running Orchid's folder is stale: Orchid ${record.pid} is no longer running, so it is ignored`,
      fix: `Start Orchid, or delete ${file}.`,
    };
  }
  const running = record.state === "ok" ? record.dir : undefined;
  const here = orchidUserDir(env, platform, home);
  if (!running || path.resolve(running) === path.resolve(here)) return undefined;
  return {
    name: "Orchid's folder",
    level: "warn",
    detail: `the running Orchid keeps its private files in ${running}, but this shell's are in ${here}: \`orchid setup\` here saves secrets the running Orchid neither reads nor hides from its agents`,
    fix: "Set XDG_CONFIG_HOME the same way in your shell and for the service (or in neither), then restart Orchid.",
  };
}

/** Where a project's agents reach and write, for envFileCheck: the same lists the sandbox plan uses. */
export interface AgentPlaces {
  /** What must stay reachable (agentReach): the deny side denies a secrets file there by name. */
  reach: string[];
  /** The areas agents write in (agentWriteAreas). */
  writeAreas: string[];
}

/** The project's AgentPlaces, as its sandbox plan works them out (src/authority/sandbox.ts). */
export function agentPlaces(root: string, config: OrchidConfig | undefined, home: string = os.homedir(), tmp: string = os.tmpdir()): AgentPlaces {
  const extraWrite = config?.agentSandbox?.extraWrite ?? [];
  return { reach: agentReach(root, projectWritable(root, extraWrite, home, tmp)), writeAreas: agentWriteAreas(root, extraWrite, home, tmp) };
}

/**
 * A warning about where ORCHID_ENV_FILE puts the secrets file (#303). Inside a place agents write
 * (the worktrees or checks area, the temp folder, an extraWrite entry): an agent can rename a
 * folder above it, and on Linux that carries the file out from under the sandbox's mask. Else in a
 * folder it shares (your home, a populated ~/.config, /etc, a folder of projects), by the one rule
 * the deny side and the writer use (secretsFolderIsOrchids): agents are kept from the file, not
 * the folder, and Orchid leaves the folder open as it is. `places` are the project's (agentPlaces).
 */
export function envFileCheck(env: NodeJS.ProcessEnv, home: string = os.homedir(), places: AgentPlaces = { reach: [], writeAreas: [os.tmpdir()] }): Check | undefined {
  if (!envDir(env.ORCHID_ENV_FILE)) return undefined;
  const file = orchidEnvFile(env, process.platform, home);
  const area = places.writeAreas.find((a) => holds(a, file));
  if (area) {
    return {
      name: "Secrets file",
      level: "warn",
      detail: `${file} is inside ${area}, where agents write: an agent can rename a folder above it and read it from the new path`,
      fix: "Put ORCHID_ENV_FILE outside the project's worktrees and checks, the temp folder and agentSandbox.extraWrite, in a folder of its own.",
    };
  }
  const why = secretsFolderProblem(file, env, home, places.reach);
  if (!why) return undefined;
  const dir = path.dirname(file);
  return {
    name: "Secrets file",
    level: "warn",
    detail: existsSync(dir)
      ? `${file} is in ${dir}, which ${why}; agents are kept from the file, not from the folder`
      : `${dir}, the folder for ${file}, is not there, and it would ${why.replace(/^is /, "be ").replace(/^holds /, "hold ").replace(/^belongs /, "belong ")}. Orchid won't make it; made by hand or by \`orchid setup\`, agents are kept from the file, not from the folder`,
    fix: "Put ORCHID_ENV_FILE in a folder of its own.",
  };
}

/** Who can see the dashboard, in plain words (src/dashboard-settings.ts); a warning when sharing is asked for but has no key. Read from the running Orchid's folder (#188). */
export function dashboardCheck(env: NodeJS.ProcessEnv, home?: string): Check {
  const s = readDashboardSettings(dashboardSettingsFile(env, ownerUserDir(env, process.platform, home)));
  const refused = s.on && (listenAddress(s).refused || (s.hosts.length && !s.key));
  return refused
    ? { name: "Dashboard", level: "warn", detail: whoCanSee(s), fix: "orchid dashboard key, or orchid dashboard on --this-computer-only" }
    : { name: "Dashboard", level: "ok", detail: whoCanSee(s) };
}

/**
 * Orchid's hooks: the plugin alone (init --hooks plugin), or every required group in the settings
 * (src/hooks/hook-set.ts). Settings that run some of Orchid's hooks but lack a group fail, naming
 * it: an install from before that group (the check after an edit, say) runs without it.
 */
export function hooksCheck(root: string, pluginOn: boolean): Check {
  const inSettings = settingsRunOrchid(root);
  if (!inSettings) return pluginOn ? { name: "Hooks", level: "ok", detail: "Orchid's plugin carries its hooks" } : { name: "Hooks", level: "fail", detail: "Claude Code will not call Orchid", fix: "orchid init" };
  const missing = missingHookGroups(root);
  if (!missing.length) return { name: "Hooks", level: "ok", detail: "every Orchid hook is in .claude/settings" };
  return { name: "Hooks", level: "fail", detail: `.claude/settings lacks Orchid's ${missing.map((g) => `${groupLabel(g)} hook (${g.purpose})`).join(", ")}`, fix: "orchid init (it rewrites Orchid's hooks and keeps your own)" };
}

/** The project's checks, each a step (runSteps). Without a checkout and a valid config only the first says anything. */
export function projectSteps(o: DoctorOptions & { root: string }): DoctorStep[] {
  const root = o.root;
  const project = once((): { line?: Check; config?: OrchidConfig } => {
    if (!existsSync(path.join(root, ".git"))) return { line: { name: "Project", level: "fail", detail: `${root} is not a git checkout`, fix: "Run this in your project's repository (git init if it is new)." } };
    if (!existsSync(path.join(root, CONFIG_FILE))) return { line: { name: "Project", level: "fail", detail: `no ${CONFIG_FILE}`, fix: "orchid setup (or orchid init)" } };
    const { config, check } = readConfig(root);
    return config ? { config } : { line: check };
  });
  /** A step that runs only with a valid config. */
  const withConfig = (name: string, run: (config: OrchidConfig) => Check | Check[] | undefined): DoctorStep => ({
    name,
    run: () => {
      const config = project().config;
      return config ? run(config) : undefined;
    },
  });
  const settings = once(() => [".claude/settings.json", ".claude/settings.local.json"].map((f) => (existsSync(path.join(root, f)) ? readText(path.join(root, f)) : "")).join("\n"));
  return [
    { name: "Project", run: () => project().line ?? { name: "Project", level: "ok", detail: `${CONFIG_FILE} is valid` } },
    // What stops `orchid supervise` on a first run (#489): no commits yet, or no git name and email. Silent when neither.
    // Needs no config (#556): a project that setup could not finish still hears what git lacks.
    { name: "Commits", run: () => {
      if (!existsSync(path.join(root, ".git"))) return undefined;
      const state = firstRun(root);
      const problem = firstRunProblem(root, state);
      if (!problem) return undefined;
      const [detail, fix] = state.unborn && state.existing
        ? [`this checkout's branch ${shortBranch(state.branch ?? "HEAD")} has no commits: Orchid needs one with commits to start`, `git switch ${shortBranch(state.existing)}`]
        : state.unborn
          ? ["no commits yet: Orchid needs one to start", state.noIdentity ? `${IDENTITY_FIX} Then run: ${FIRST_COMMIT}` : `Run: ${FIRST_COMMIT}`]
          : ["git has no name and email to commit with, so agents' commits fail", IDENTITY_FIX];
      return { name: "Commits", level: "fail", blocking: false, detail, fix };
    } },
    withConfig("Usage pacing", usagePacingCheck),
    withConfig(".gitignore", () => {
      const ignore = existsSync(path.join(root, ".gitignore")) ? readRegularFile(path.join(root, ".gitignore"), PROJECT_FILE_MAX) : "";
      return ignoresOrchid(ignore) ? { name: ".gitignore", level: "ok", detail: ".orchid/ is ignored" } : { name: ".gitignore", level: "fail", detail: ".orchid/ (the ledger) is not ignored", fix: "orchid init" };
    }),
    withConfig("Hooks", () => hooksCheck(root, settings().includes(`"${ORCHID_PLUGIN}": true`))),
    withConfig("Attribution", (config) => {
      const credit = claudeAttributionProblem(root, config.attribution);
      return credit
        ? { name: "Attribution", level: "warn", detail: credit, fix: "orchid init (it writes Claude Code's attribution setting to match)" }
        : { name: "Attribution", level: "ok", detail: `Claude Code's credit lines ${config.attribution.claude ? "on" : "off"}, "via Orchid" ${config.attribution.orchid ? "on" : "off"}` };
    }),
    // Main's real head is read only from a forge the config names (#89): off GitHub, landing, syncing,
    // releases and new streams are refused until forge.kind and forge.host are set.
    withConfig("Forge", (config) => {
      if (!config.github?.repo && !config.forge) return undefined;
      const naming = forgeNamingProblem(root, config);
      return naming ? { name: "Forge", level: "warn", blocking: false, detail: `${naming}. Until then Orchid won't land, merge, sync, release or start streams`, fix: `Set "forge": {"kind": ..., "host": ...} in ${CONFIG_FILE}.` } : { name: "Forge", level: "ok", detail: "named in the config" };
    }),
    withConfig("GitHub login", (config) => githubLoginCheck(o, config)),
    withConfig("Worktree setup", (config) => worktreeSetupCheck(root, config)),
    withConfig("Lockfiles", () => lockfileConflictCheck(root)),
    withConfig("Stream branches", () => sharedBranchCheck(root)),
    withConfig("Network", (config) => networkCheck(o, root, config)),
    withConfig("Plugins", (config) => {
      const report = listSkills({ root, home: o.home, orchidPlugin: o.orchidPlugin, required: [...config.requiredPlugins, ...(settings().includes(ORCHID_PLUGIN) ? [ORCHID_PLUGIN] : [])] });
      return report.missing.length
        ? { name: "Plugins", level: "warn", detail: `not installed or not enabled: ${report.missing.map(visibleText).join(", ")}`, fix: ["run these, in order:", ...pluginInstallCommands(report.missing, report.orchidMarketplace)].join("\n    ") }
        : { name: "Plugins", level: "ok", detail: `${report.plugins.length} plugin(s), ${report.skills.length} skill(s)` };
    }),
    withConfig("Last session", () => loadedChecks(o.loaded)),
  ];
}

export function projectChecks(o: DoctorOptions & { root: string }): Check[] {
  return runSteps(projectSteps(o));
}

/** One line per MCP server that failed and per plugin that did not load cleanly in the last session (#266). */
export function loadedChecks(loaded: SessionLoaded | undefined): Check[] {
  if (!loaded) return [];
  const when = `${loaded.at.slice(0, 16).replace("T", " ")} UTC`;
  return [
    ...loaded.mcpServers
      .filter((m) => m.status === "failed")
      .map((m): Check => ({ name: `MCP server ${visibleText(m.name)}`, level: "warn", detail: `failed to start in the last session (${when}), so skills that use it do not work fully`, fix: `Check the server with ${ownerCommand({ words: ["claude", "mcp", "get", "NAME"], values: { NAME: m.name } }, true)} or with \`/mcp\` in a claude session.` })),
    ...loaded.pluginErrors.map((e): Check => ({ name: `Plugin ${visibleText(e.plugin)}`, level: "warn", detail: `did not load cleanly in the last session (${when}): ${visibleText(e.message || e.type)}`, fix: "Run `claude plugin list`, then reinstall or turn off the plugin." })),
  ];
}

/**
 * What the GitHub login Orchid uses may do (#80): GitHub's own answer for the repository, asked
 * through the forge helper, so it is the narrow token's answer when one is set. A login that is
 * an admin can change settings and delete the repository; without a token, a narrow one is
 * recommended. Nothing off GitHub, or without gh (the machine checks say so).
 */
export function githubLoginCheck(o: DoctorOptions, config: OrchidConfig): Check[] {
  const repo = config.github?.repo;
  if (!repo) return [];
  const named = detectForge(undefined, config.forge ?? {}, repo);
  if ("error" in named || named.kind !== "github") return [];
  const gh = which(o.shell, "gh", o.env);
  if (!gh) return [];
  const file = orchidEnvFile(o.env);
  const token = githubToken(o.env);
  const r = runForgeSync(o.shell, gh, ["api", `repos/${repo}`, "--jq", ".permissions"], emptyDir(o.env), o.env);
  let admin: boolean | undefined;
  try {
    admin = r.code === 0 ? (JSON.parse(r.stdout) as { admin?: boolean } | null)?.admin === true : undefined;
  } catch {
    admin = undefined;
  }
  if (admin) {
    return [{ name: "GitHub login", level: "warn", detail: `Orchid's GitHub login can change repo settings and delete the repo; create a fine-grained token for this repo only (contents, pull requests, issues: read and write) and put it in ${file} as ${GITHUB_TOKEN_VAR}.` }];
  }
  if (!token) return [{ name: "GitHub login", level: "warn", detail: `Orchid uses your gh login for ${repo}; a fine-grained token for this repo only is recommended, in ${file} as ${GITHUB_TOKEN_VAR} (docs/guide/github.md#a-narrow-github-token).` }];
  if (admin === false) return [{ name: "GitHub login", level: "ok", detail: `the token in ${file}, with no admin rights on ${repo}` }];
  const why = (r.stderr || r.stdout).trim().split(LINE_BREAK)[0] || `exit ${r.code}`;
  return [{ name: "GitHub login", level: "warn", detail: `could not read what the token in ${file} may do in ${repo} (${why})`, fix: `Check that the token is for ${repo}, has not expired, and has read access to metadata.` }];
}

/**
 * Projects set up before `worktreeSetup` existed have a lockfile but no key, so their stream
 * worktrees start without packages (BUG-1). A key the owner set, even to [], is their choice.
 */
function worktreeSetupCheck(root: string, config: OrchidConfig): Check[] {
  if (config.worktreeSetup.length) return [{ name: "Worktree setup", level: "ok", detail: `new stream worktrees run ${config.worktreeSetup.join(", ")}` }];
  const lock = lockfileIn(root);
  const raw = JSON.parse(readRegularFile(path.join(root, CONFIG_FILE), PROJECT_FILE_MAX)) as Record<string, unknown>;
  if (!lock || "worktreeSetup" in raw) return [];
  return [{ name: "Worktree setup", level: "warn", detail: `${lock.file} is here but worktreeSetup is not set, so new stream worktrees start without packages`, fix: `Add "worktreeSetup": ["${lock.command}"] to ${CONFIG_FILE}.` }];
}

/**
 * Live streams on one branch (#317): the ledger refuses a new pair, but one from before the rule
 * may hold some. Each is one piece of work counted as two streams'; the owner settles which keeps it.
 */
function sharedBranchCheck(root: string): Check[] {
  const db = path.join(root, ".orchid", "orchid.db");
  if (!existsSync(db)) return [];
  let shared: { branch: string; streams: string[] }[];
  try {
    // A diagnostic only reads (#332): no migration or backup, and SQLite refuses any write.
    const ledger = Ledger.openReadOnly(db);
    try {
      shared = ledger.sharedBranches();
    } finally {
      ledger.close();
    }
  } catch {
    return [];
  }
  if (!shared.length) return [];
  const listed = shared.map((g) => `streams ${g.streams.slice(0, -1).join(", ")} and ${g.streams.at(-1)} share branch ${g.branch}`).join("; ");
  return [{ name: "Stream branches", level: "warn", detail: `${listed}; one branch belongs to one stream`, fix: "Keep one stream on each branch: move the others with orchid stream update <name> --branch <new>, or drop them." }];
}

/** Two lockfiles that install differently: the first wins silently unless someone says so (#250). */
function lockfileConflictCheck(root: string): Check[] {
  const both = lockfileConflict(root);
  if (!both) return [];
  return [{ name: "Lockfiles", level: "warn", detail: `${lockfileList(both)} are both here and install differently; Orchid's default setup uses ${both[0]}`, fix: `Delete the lockfile you don't use, or set "worktreeSetup" in ${CONFIG_FILE} to the install you want.` }];
}

/**
 * No registry the sandbox can name: agents get no network until the owner lists what they need (#250).
 * Only where an OS sandbox runs: without one, agents are refused or unsandboxed, and no host list applies.
 */
function networkCheck(o: DoctorOptions, root: string, config: OrchidConfig): Check[] {
  if (config.agentSandbox.allowedDomains !== undefined || defaultDomains(root).length) return [];
  if (!sandboxSupport(o.platform ?? process.platform, (n) => Boolean(which(o.shell, n, o.env))).supported) return [];
  return [{ name: "Network", level: "warn", detail: "no package registry Orchid recognises is here yet; agents reach one once a worker writes package.json, pyproject.toml, Cargo.toml or go.mod", fix: `Nothing to do for those. Agents ask you before they reach any other host, or list hosts in ${CONFIG_FILE}: "agentSandbox": { "allowedDomains": ["<host>"] }.` }];
}

/** Outside any git repository there is no project to check, and doctor says so with the fix (#556). */
const NOT_A_REPOSITORY: DoctorStep = { name: "Project", run: () => ({ name: "Project", level: "fail", detail: "this folder is not in a git repository", fix: "orchid setup (it offers to make this folder one), or cd into your project" }) };

/** Every step `orchid doctor` runs: the machine's, then the project's when there is one. */
export function doctorSteps(o: DoctorOptions): { machine: DoctorStep[]; project: DoctorStep[] } {
  return { machine: machineSteps(o), project: o.root ? projectSteps({ ...o, root: o.root }) : [NOT_A_REPOSITORY] };
}

/** Run doctorSteps' steps (runSteps), the bad config shown once. */
export function runDoctorSteps(steps: { machine: DoctorStep[]; project: DoctorStep[] }): Check[] {
  const machine = runSteps(steps.machine);
  // Both halves report a bad config as a "Config" line; doctor shows it once. Setup stops on the machine one.
  const project = runSteps(steps.project).filter((c) => !(c.name === "Config" && machine.some((m) => m.name === "Config")));
  return [...machine, ...project];
}

export function runDoctor(o: DoctorOptions): Check[] {
  return runDoctorSteps(doctorSteps(o));
}

/** `summary: false` leaves out the closing count, for a caller that ends with its own list of what is left. */
export function formatChecks(checks: Check[], summary = true): string {
  const mark = { ok: "✓", warn: "!", fail: "✗" } as const;
  const lines = checks.map((c) => `${mark[c.level]} ${c.name}: ${c.detail}${c.level !== "ok" && c.fix ? `\n    fix: ${c.fix}` : ""}`);
  const fails = checks.filter((c) => c.level === "fail").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  if (summary) lines.push(fails ? `${fails} problem(s) to fix${warns ? `, ${warns} optional` : ""}.` : warns ? `Ready. ${warns} optional item(s).` : "Ready.");
  return lines.join("\n");
}
