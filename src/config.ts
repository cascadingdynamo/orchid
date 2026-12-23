import { DEFAULT_IDENTITY, identityConfig, type IdentityConfig } from "./identity/identity-config.js";
import { DEFAULT_RELEASE, releaseConfig, type ReleaseConfig } from "./release/config.js";
import { releaseDefault, resolveBaseBranch, type BaseBranch, type ConfiguredBase } from "./git/base-branch.js";
import { docsConfig, type DocsConfig } from "./docs/docs-config.js";
import { visibleText } from "./plugin/plugin.js";
import { existsSync } from "node:fs";
import { notRegularFile, PROJECT_FILE_MAX, readRegularFile } from "./fs/regular-file.js";
import path from "node:path";
import { inAgentCall } from "./authority/applied.js";
import { placeProblem } from "./authority/places.js";
import { AGENT_STATE, withOwnerKeys } from "./authority/paths.js";
import { trustedConfig } from "./authority/trusted-config.js";
import { DEFAULT_ROADMAP, roadmapRel } from "./authority/owner-files.js";
import { DEFAULT_BUGS, type BugsConfig } from "./bugs/bugs-config.js";
import { DEFAULT_REUSE, type ReuseConfig } from "./reuse/reuse-config.js";
import { DEFAULT_CHECKS, PATTERN_PRESETS, type ChecksConfig, type PatternRule } from "./checks/rules.js";
import { DEFAULT_USAGE, MAX_HARD_LIMIT, USAGE_MODES, type UsageConfig } from "./streams/usage-config.js";
import type { ClaudeCodeConfig } from "./update/versions.js";
import { modelsConfig, type ModelsConfig } from "./models/config.js";
import type { GateName } from "./ledger/gate-names.js";
import type { SandboxConfig } from "./sandbox/sandbox.js";
import { backupsConfig, DEFAULT_BACKUPS, type BackupOptions } from "./backup/index.js";
import { agentSandboxConfig, DEFAULT_AGENT_SANDBOX, type AgentSandboxConfig } from "./authority/sandbox.js";
import { healthConfig, type HealthConfig } from "./maintenance/health-config.js";
import { actorSwitches, idleConfig, type ActorSwitches, type IdleConfig } from "./actors/index.js";
import { checkTimeZone } from "./actors/hours.js";
import { sentence } from "./text/sentence.js";
import { attributionConfig, DEFAULT_ATTRIBUTION, type AttributionConfig } from "./attribution/attribution.js";

/** A config error that knows its fix, for doctor's fix line. */
export class ConfigError extends Error {
  constructor(
    /** The problem alone; `message` adds the fix. */
    readonly detail: string,
    readonly fix: string,
  ) {
    super(`${detail} ${fix}`);
    this.name = "ConfigError";
  }
}

/** Committed files built from others, and the command that rebuilds them (`generated`, #339 P8). */
export interface GeneratedRule {
  paths: string[];
  command: string;
}

/** A kind of test, build or check run through `orchid run`. */
export interface JobKind {
  /** Pool whose slots this kind uses. */
  pool: string;
  /** Command prefixes that count as this kind, for spotting runs that skip `orchid run`. */
  patterns: string[];
  /** Wait while free memory is below this, in MB. */
  minFreeMb?: number;
  /**
   * Room in MB kept for the owner's own use on top of this kind's measured peak memory, before a
   * job of it starts beside other running jobs (default 1024; see docs/guide/quality.md).
   */
  headroomMb?: number;
  /** Give up waiting for a slot after this many minutes (exit 75). Default 20. */
  maxWaitMinutes?: number;
}

export interface CompactionsAllowed {
  orchestrator: number;
  stream: number;
}

/**
 * How strictly a gate is applied. Projects and streams use off, warn or block; strict is for one
 * task only (block, no ratchet exceptions, a clean adversarial review, evidence on the final commit).
 */
export type Enforcement = "off" | "warn" | "block" | "strict";

/** Project settings, read from `orchid.config.json` at the repository root. */
export interface ApiBudget {
  monthlyUsd: number;
  accountMonthlyUsd?: number;
}

export interface OrchidConfig {
  /** Roadmap file the orchestrator works from, relative to the root. */
  roadmap: string;
  /**
   * A regular expression for the roadmap headings that are units of work, such as "^Task \\d+:"
   * for a plan file whose other sections are prose. Default: every leaf heading.
   */
  roadmapTasks?: string;
  /** Rules files the orchestrator must follow (your existing rules tooling plugs in here). */
  rules: string[];
  /**
   * Clear the orchestrator once context use passes this fraction of the window. Only applies
   * once the compaction allowance is used up (or when it is 0).
   */
  contextThreshold: number;
  /**
   * Compactions a session may go through before Orchid checkpoints and clears it (the
   * orchestrator) or hands its work to a fresh agent (stream agents). Default 1 for the
   * orchestrator, 2 for stream agents.
   * A single number in the config file sets both.
   */
  compactionsAllowed: CompactionsAllowed;
  /** How many streams may be open at once: your cap. The usage budget lowers it when ahead of pace (or raises it near a reset if usage.pace.boostStreams is set). */
  maxStreams: number;
  /** Stream slots each lane is guaranteed. A lane may borrow another's idle slot. */
  lanes: Record<string, { min: number }>;
  /** Usage budget: pace against the 5-hour and 7-day windows, with a hard limit. See src/streams/usage.ts. */
  usage: UsageConfig;
  /** A running stream agent with no tool call for this many minutes counts as stalled. */
  stallMinutes: number;
  /** Fresh agents a task gets after one stalls or fails, before it pauses and asks you. */
  retryBudget: number;
  /** The same test failure this many runs in a row escalates the task to you. */
  repeatFailureLimit: number;
  /** Open follow-up tasks a feature may collect before it pauses for your review. */
  followUpCap: number;
  /**
   * Spikes (#136): a cheap spike is one task and one agent within this budget. At the budget the
   * agent is told once to record its finding and stop, and the stream's thread says so once; it is
   * never stopped or blocked. Above it, the orchestrator asks you first.
   */
  spikes: { budget: { minutes: number; toolCalls: number } };
  /** Bugs by class: when a recurring failure gets a root-cause task, what counts as a test file, report window. */
  bugs: BugsConfig;
  /**
   * GitHub issues as intake. Off unless `repo` is set. Only issues with `label` sync
   * (default "orchid"). Uses the `gh` CLI's login; Orchid stores no GitHub token.
   */
  github?: {
    /** owner/name on any forge (group/subgroup/name on GitLab). The section keeps its name for every host. */
    repo: string;
    label?: string;
    syncMinutes?: number;
    /** File an issue for each inbox item (default true). */
    fileInbox?: boolean;
    /** Keep roadmap phases as milestones with epic issues (default true). */
    roadmap?: boolean;
    /** Preview only: `orchid issues sync` changes nothing without --apply, and the daemon does not sync. */
    dryRun?: boolean;
    /** A GitHub Projects (v2) board to mirror tasks onto. */
    project?: { owner: string; number: number };
  };
  /**
   * Which forge hosts the repository: github (gh), gitlab (glab) or gitea (tea, for Gitea and
   * Forgejo). Read from the origin remote when omitted; set it for a self-hosted server whose
   * name doesn't say. Each CLI keeps its own login, so Orchid stores no token.
   */
  forge?: { kind?: "github" | "gitlab" | "gitea"; host?: string; login?: string };
  /** How streams land on main: docs/guide/merging.md. */
  merge?: { requirePr?: boolean; requiredChecks?: string[]; base?: string };
  /**
   * Branch upkeep (docs/guide/worktrees.md): with `cleanup` on, a merged stream's branch and
   * clean worktree are deleted, and a daily pass archives unmerged branches idle for
   * `archiveAfterDays` as refs/archive/<name>. Unmerged branches are never deleted.
   */
  branches: { cleanup: boolean; archiveAfterDays: number };
  /** Switches for the parts that act on their own (src/actors/registry.ts); each is on unless set to false. */
  actors: ActorSwitches;
  /** Idle mode: the orchestrator chats, nothing develops. `after` turns it on once that release tag exists. */
  idle: IdleConfig;
  /** Remind the owner once about a question left open this many minutes while the orchestrator is idle. 0 turns it off. */
  questionReminderMinutes: number;
  /**
   * Questions in Discord, in minutes after answering (0 turns each off). `changeWindowMinutes`: the
   * owner can press Change answer. `noteWindowMinutes`: Note and thread replies attach to the
   * question; later ones go to the orchestrator as new messages. Reverting an older decision is a
   * new request, not a change.
   */
  questions: { changeWindowMinutes: number; noteWindowMinutes: number };
  /** If set, overrides contextThreshold with an absolute token count (context windows differ by model and plan). */
  contextThresholdTokens?: number;
  /** If set, overrides boundaryMinFraction with an absolute token count. */
  boundaryMinTokens?: number;
  /**
   * Paths (relative to the root) the orchestrator may edit itself. A path ending in
   * `/` covers everything under it. Everything else must go through a worker.
   */
  orchestratorEditable: string[];
  /** Deny the Agent tool unless its prompt names a queued ledger agent. */
  requireLedgerEntryForAgents: boolean;
  /** Command that runs Orchid, used in the hooks `orchid init` writes. */
  hookCommand: string;
  /** Optional owner-only communication or workflow note in the orchestrator's preferences. */
  roleNote?: string;
  /**
   * Skip a task-boundary clear while context use is below this fraction, so a
   * nearly empty session is not thrown away after every small round. Raised to 150k tokens
   * where 150k is still under the clear threshold (a 400k or 1M window; #637).
   */
  boundaryMinFraction: number;
  /** Passed to the Agent SDK for the orchestrator session, for example "acceptEdits". */
  permissionMode?: string;
  /** Model for every session (workers inherit it). Default: Claude Code's default. Not with `models`. */
  model?: string;
  /**
   * Models per role by capability tier, with a floor for critical work (#256, src/models/). Unset:
   * every session runs on `model`, as before.
   */
  models?: ModelsConfig;
  /** Programs the supervised orchestrator may run with Bash (besides Orchid itself). */
  orchestratorBash: string[];
  /** Programs supervised workers may run with Bash (besides Orchid itself). */
  workerBash: string[];
  /** Extra tools allowed without asking in supervised sessions, in Claude Code rule syntax. */
  allowedTools: string[];
  /**
   * Off by default: the orchestrator runs on your Claude Code subscription login, and
   * API key variables are removed from its environment. True allows API billing.
   */
  allowApiBilling: boolean;
  /**
   * The monthly API spending budget in USD (#142), for API billing only. `monthlyUsd` is this
   * project's (0, the default: Orchid spends nothing on the API until it is set);
   * `accountMonthlyUsd`, when set, caps every project on this machine together. Calendar months,
   * UTC. Spend is Claude Code's estimate, not the invoice.
   */
  apiBudget: ApiBudget;
  /** Path to the `claude` CLI. Default: the one on PATH. */
  claudePath?: string;
  /** off, warn (log what would have been refused) or block. Default warn. */
  enforcement: Enforcement;
  /**
   * Per-gate modes that override `enforcement`, so each gate can move from warn to block on
   * its own (`orchid gates report` says which are ready). Gates: promote, plan, approval,
   * order, deps, evidence, regression, unwrapped_run, reuse, patterns, duplicates, boundaries,
   * pr_links (a stream PR must link its tasks' issues; block holds the merge).
   */
  gates: Record<string, Enforcement>;
  /** The reuse catalog and search-before-create. */
  reuse: ReuseConfig;
  /**
   * Checks on what a branch adds (`orchid check`): pattern rules (a preset name such as
   * "raw-colour" or a full rule), module boundaries, near-duplicates, and the run kinds the
   * done gate requires.
   */
  checks: ChecksConfig;
  /**
   * Slots per pool for `orchid run`. Pools are machine-wide: every project on the
   * machine shares them, and the largest count any project sets wins.
   */
  pools: Record<string, number>;
  /** Job kinds for `orchid run <kind>`. */
  jobKinds: Record<string, JobKind>;
  /** Installs a fresh stream worktree needs, since `git worktree add` copies no node_modules (src/streams/prepare.ts). */
  worktreeSetup: string[];
  /**
   * Files the project commits but builds from other files, with the command that rebuilds them
   * (#339 P8): `[{ "paths": ["dist/**"], "command": "npm run compile" }]`. A merge whose conflicts
   * are all in these paths is resolved by running the command (`orchid stream regenerate`), never
   * by hand; CI's own check that the built files match their sources verifies it. Default: none.
   * Owner-only (OWNER_CONFIG_KEYS): a merge settles these paths by rebuilding them.
   */
  generated: GeneratedRule[];
  /** Claude Code CLI version rules for new sessions: a minimum, or a pinned version. Default: any. */
  claudeCode?: ClaudeCodeConfig;
  /** Live updates (`orchid update`). */
  updates: {
    /**
     * When a changed plugin reaches a running session: "idle" reloads it when the session is idle
     * unless that would change the tool list and cost the prompt cache (then at the next clear),
     * "idle-force" reloads when idle regardless, "next-session" only in new sessions.
     */
    pluginReload: "idle" | "idle-force" | "next-session";
  };
  /**
   * Programs a session may run with Bash while it is using a skill (up to 10 minutes after the
   * Skill call), on top of its role's list. Projects add the commands their own skills run. A
   * listed program runs with any arguments, so a read-only program (ls, grep, find...) belongs
   * here only if a skill needs arguments the read-only check refuses.
   */
  skillBash: string[];
  /** Code health: budgets per metric, and ratchets for code already outside them (src/maintenance/health.ts). */
  health: HealthConfig;
  /** The maintenance lane: its share of stream time, the weekly sweep and the candidate poll. */
  /** Modularity review at done: a run of this many meaningful added lines found elsewhere is duplicated logic. */
  modularity: { window: number };
  /** Comment hygiene: the most of a new file that may be comments. In an existing file, comments that grew are flagged: check each says why. */
  comments: { maxRatio: number };
  /** Feature intake: plans that touch this many files (or more) need a spec, like features and foundations. */
  intake: { specFiles: number };
  /** The time zone schedules read their times in (an IANA name such as "Europe/Berlin"). Default: the machine's. */
  timeZone?: string;
  /** Places stream commands can run instead of here: Docker images or SSH hosts, by name (src/sandbox/sandbox.ts). */
  sandboxes?: Record<string, SandboxConfig>;
  /** The sandbox every stream uses unless `orchid stream sandbox` names another or "off". Unset: streams run here. */
  sandbox?: string;
  /**
   * The operating-system sandbox around agents' shell commands (docs/guide/sandbox.md): required by
   * default; the hosts they may reach, extra write and deny-read paths, and the exact commands
   * restricted mode runs without asking. Owner keys. Not the same as `sandbox` above.
   */
  agentSandbox: AgentSandboxConfig;
  /** Snapshots of agents' worktrees in .orchid/backup.git: how long they are kept, how often, the largest file. Owner keys. */
  backups: BackupOptions;
  /** Project skills: at most `cap` of them, and a retire question for one unused for `retireAfterDays`. */
  skills: { cap: number; retireAfterDays: number };
  maintenance: {
    /** The window the upkeep share (stream-hours in maintenance streams) is measured over. It has no limit (#103 rule 4). */
    windowDays: number;
    /** Days between health sweeps (`orchid sweep`) the daemon runs. 0 turns it off. */
    sweepDays: number;
    /** Candidates promoted from each weekly poll. */
    pollWinners: number;
  };
  /**
   * common standard checks, as presets `orchid standards` runs: "conventional-commits",
   * "docs-check", "contract-kits" (with `contracts`), and "risk-review" (review depth by risk).
   */
  standards: string[];
  /** Doc staleness and size checks (`orchid docs`): which docs cover which code, hubs, history, thresholds. */
  docs: DocsConfig;
  /** Contract test kits: every file in a registry needs its kit's tests ({name} is the file's base name). */
  contracts: { registry: string; tests: string }[];
  /** Visual identity: which paths are UI work, the project's look tests, and when screenshots are required. */
  identity: IdentityConfig;
  /**
   * The base branch streams land on, resolved when the config is loaded (src/git/base-branch.ts,
   * #497): merge.base, else release.branch, else the daemon's or the kept answer, else git's.
   * Never in orchid.config.json itself; read it through baseOf.
   */
  base?: string;
  /** Versioning and releases (`orchid release`): scheme, bumps, tags, version files, changelog, gates. A preset plus overrides. */
  release: ReleaseConfig;
  /** Claude Code plugins every session in this project needs, as "name@marketplace". `orchid init` enables them; `orchid skills` flags missing ones. */
  requiredPlugins: string[];
  /**
   * Credit lines (src/attribution/attribution.ts). `claude`: Claude Code's Co-Authored-By and
   * "Generated with Claude Code" lines, set through .claude/settings.json by orchid init. `orchid`:
   * a "via Orchid" line on the PRs and releases Orchid creates. Both on by default.
   */
  attribution: AttributionConfig;
  /**
   * Discord: `showAgentImages` posts the pictures agents open to check their work (screenshots,
   * look-check images) in the stream's thread, silently (src/discord/agent-images.ts). On by default.
   */
  discord: { showAgentImages: boolean };
}

export const CONFIG_FILE = "orchid.config.json";

export const DEFAULT_CONFIG: OrchidConfig = {
  roadmap: DEFAULT_ROADMAP,
  rules: ["CLAUDE.md"],
  contextThreshold: 0.6,
  compactionsAllowed: { orchestrator: 1, stream: 2 },
  questionReminderMinutes: 30,
  questions: { changeWindowMinutes: 5, noteWindowMinutes: 10 },
  maxStreams: 4,
  lanes: { fix: { min: 1 }, feature: { min: 2 } },
  usage: DEFAULT_USAGE,
  stallMinutes: 20,
  retryBudget: 2,
  repeatFailureLimit: 3,
  followUpCap: 3,
  spikes: { budget: { minutes: 45, toolCalls: 60 } },
  bugs: DEFAULT_BUGS,
  orchestratorEditable: [...AGENT_STATE, "ROADMAP.md", "docs/"],
  requireLedgerEntryForAgents: true,
  hookCommand: "orchid",
  boundaryMinFraction: 0.15,
  orchestratorBash: ["git"],
  // No read-only program (ls, cat, grep, find...) in these lists: every agent already runs them with
  // safe arguments, and a listed program runs with any arguments, which drops that check (#279).
  workerBash: ["git", "npm", "npx", "node", "pnpm", "yarn", "pytest", "python", "python3", "pip", "pip3", "uv", "cargo", "go", "make"],
  allowedTools: [],
  allowApiBilling: false,
  apiBudget: { monthlyUsd: 0 },
  enforcement: "warn",
  gates: {},
  reuse: DEFAULT_REUSE,
  checks: DEFAULT_CHECKS,
  pools: { test: 2, heavy: 1 },
  updates: { pluginReload: "idle" },
  skillBash: ["node", "npx", "python3", "python"],
  requiredPlugins: [],
  attribution: DEFAULT_ATTRIBUTION,
  discord: { showAgentImages: true },
  health: healthConfig(undefined),
  docs: docsConfig(undefined),
  intake: { specFiles: 5 },
  skills: { cap: 10, retireAfterDays: 30 },
  modularity: { window: 6 },
  branches: { cleanup: true, archiveAfterDays: 14 },
  actors: {},
  idle: {},
  comments: { maxRatio: 0.35 },
  maintenance: { windowDays: 7, sweepDays: 7, pollWinners: 2 },
  standards: ["risk-review"],
  contracts: [],
  release: DEFAULT_RELEASE,
  identity: DEFAULT_IDENTITY,
  worktreeSetup: [],
  generated: [],
  agentSandbox: DEFAULT_AGENT_SANDBOX,
  backups: DEFAULT_BACKUPS,
  jobKinds: {
    commit: { pool: "test", patterns: [], maxWaitMinutes: 20 },
    /** The project's own look tests (identity.lookTests), as evidence for UI work. */
    look: { pool: "test", patterns: [], maxWaitMinutes: 20 },
    test: {
      pool: "test",
      patterns: ["npm test", "npm run test", "npx vitest", "vitest", "pnpm test", "pnpm run test", "yarn test", "yarn run test", "pytest", "python -m pytest", "python3 -m pytest", "bun run test", "bun test", "cargo test", "go test", "make test", "make check"],
      maxWaitMinutes: 20,
    },
    // Known make targets only: a bare "make" prefix made `make deploy` and `make clean` builds, and evidence (#250).
    build: { pool: "heavy", patterns: ["npm run build", "pnpm build", "yarn build", "make build"], minFreeMb: 2400, maxWaitMinutes: 20 },
  },
};

/**
 * The stream slots the lanes are guaranteed between them. `loadConfig` refuses a `maxStreams`
 * below it, so anything that drafts a config derives its stream count from here (#19).
 */
export function laneMinimum(lanes: OrchidConfig["lanes"]): number {
  return Object.values(lanes).reduce((n, l) => n + (l?.min ?? 0), 0);
}

/** orchid.config.json is not a file Orchid can read: a config problem, with its fix. */
function notConfigFile(kind: string): ConfigError {
  return new ConfigError(`${CONFIG_FILE} is ${kind}, not a file.`, `Orchid reads its config only from a regular file: move it out of the way and put the config back as a file (or remove it for the defaults).`);
}

/**
 * The config file's raw JSON while a watch over `root` runs in this process: what is on disk with
 * every owner key as the owner approved it (src/authority/trusted-config.ts, #343 review), so a
 * config a program rewrote between the watch's looks never steers what Orchid protects, restores
 * or writes. A file that is missing or can't be read gives the baseline whole. Undefined when no
 * watch runs here: the file on disk is then the config.
 */
function ownerApproved(root: string, file: string): Record<string, unknown> | undefined {
  const trusted = trustedConfig(root);
  if (!trusted) return undefined;
  let disk: Record<string, unknown> | undefined;
  try {
    const raw = existsSync(file) ? (JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as unknown) : {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) disk = raw as Record<string, unknown>;
  } catch {
    // Unreadable (it may be forged): the owner's baseline stands for all of it.
  }
  return withOwnerKeys(disk ?? trusted.config, trusted.config);
}

/** A config entry for an error message: control, bidi and zero-width characters escaped, at most ~80 characters. */
function shownEntry(v: unknown): string {
  const s = visibleText(JSON.stringify(v) ?? String(v));
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/**
 * The config for showing Orchid's state and for a resume: the defaults, so no working hours, when it does
 * not load. A typo never stops either (#432); loadConfig's error reaches the owner where the config is read
 * for work, and here through `problem`, to which each caller adds what it could not tell. Who lands the
 * streams is in the config too, so no merge is offered or announced that may not be the owner's.
 * A process that runs on passes the config it last read as `last`, and goes by that instead of the defaults.
 */
export function configOrDefaults(root: string, problem?: (text: string) => void, last: OrchidConfig = DEFAULT_CONFIG): OrchidConfig {
  try {
    return loadConfig(root);
  } catch (err) {
    problem?.(sentence((err as Error).message));
    return { ...last, merge: { ...last.merge, requirePr: true } };
  }
}

export function loadConfig(root: string): OrchidConfig {
  const file = path.join(root, CONFIG_FILE);
  const approved = ownerApproved(root, file);
  if (approved ? Object.keys(approved).length === 0 && !existsSync(file) : !existsSync(file)) return withBase(root, { ...DEFAULT_CONFIG }, {});
  let raw: unknown = approved;
  if (!approved) {
    // Only a regular file is read (#514): an agent or the owner can put a named pipe there, which a
    // plain read would wait on forever (the daemon loads this every minute), or a folder.
    const kind = notRegularFile(file);
    if (kind) throw notConfigFile(kind);
    let text: string;
    try {
      text = readRegularFile(file, PROJECT_FILE_MAX);
    } catch (err) {
      // Swapped after the check above: still refused without waiting.
      const swapped = notRegularFile(file);
      if (swapped) throw notConfigFile(swapped);
      throw new Error(`${CONFIG_FILE} can't be read: ${(err as Error).message}`);
    }
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`${CONFIG_FILE} is not valid JSON: ${(err as Error).message}`);
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${CONFIG_FILE} must hold a JSON object`);
  const config = { ...DEFAULT_CONFIG, ...(raw as Partial<OrchidConfig>) };
  // The roadmap as one path, the reading the protected paths use too (#343).
  config.roadmap = roadmapRel(config.roadmap);
  if (!(config.contextThreshold > 0 && config.contextThreshold < 1)) {
    throw new Error(`${CONFIG_FILE}: contextThreshold must be between 0 and 1, got ${config.contextThreshold}`);
  }
  config.health = healthConfig((raw as { health?: Partial<HealthConfig> }).health);
  config.docs = docsConfig((raw as { docs?: Partial<DocsConfig> }).docs);
  for (const key of ["notes", "history", "hubs"] as const) {
    const v: unknown = config.docs[key];
    if (!Array.isArray(v) || v.some((g) => typeof g !== "string")) throw new Error(`${CONFIG_FILE}: docs.${key} must be a list of paths or globs, such as ["docs/archive/**"]`);
  }
  config.identity = identityConfig((raw as { identity?: Partial<IdentityConfig> }).identity);
  config.release = releaseConfig((raw as { release?: Partial<ReleaseConfig> }).release);
  config.models = modelsConfig((raw as { models?: unknown }).models, CONFIG_FILE, (raw as { model?: unknown }).model);
  if (config.models === undefined) delete config.models;
  config.agentSandbox = agentSandboxConfig((raw as { agentSandbox?: unknown }).agentSandbox, CONFIG_FILE);
  config.backups = backupsConfig((raw as { backups?: unknown }).backups, CONFIG_FILE);
  config.attribution = attributionConfig((raw as { attribution?: unknown }).attribution, CONFIG_FILE);
  try {
    new RegExp(config.health.include);
  } catch {
    throw new Error(`${CONFIG_FILE}: health.include is not a valid regular expression`);
  }
  config.modularity = { ...DEFAULT_CONFIG.modularity, ...((raw as Partial<OrchidConfig>).modularity ?? {}) };
  config.comments = { ...DEFAULT_CONFIG.comments, ...((raw as Partial<OrchidConfig>).comments ?? {}) };
  const discord = (raw as { discord?: unknown }).discord;
  if (discord !== undefined && (!discord || typeof discord !== "object" || Array.isArray(discord))) throw new Error(`${CONFIG_FILE}: discord must be an object`);
  config.discord = { ...DEFAULT_CONFIG.discord, ...((discord as Partial<OrchidConfig["discord"]> | undefined) ?? {}) };
  if (typeof config.discord.showAgentImages !== "boolean") throw new Error(`${CONFIG_FILE}: discord.showAgentImages must be true or false`);
  const spikes = (raw as { spikes?: { budget?: unknown } }).spikes;
  config.spikes = { budget: { ...DEFAULT_CONFIG.spikes.budget, ...((spikes?.budget as Partial<OrchidConfig["spikes"]["budget"]> | undefined) ?? {}) } };
  for (const key of ["minutes", "toolCalls"] as const) {
    const v = config.spikes.budget[key];
    if (!Number.isInteger(v) || v < 1) throw new Error(`${CONFIG_FILE}: spikes.budget.${key} must be a whole number, 1 or more`);
  }
  config.branches = { ...DEFAULT_CONFIG.branches, ...((raw as Partial<OrchidConfig>).branches ?? {}) };
  if (typeof config.branches.cleanup !== "boolean") throw new Error(`${CONFIG_FILE}: branches.cleanup must be true or false`);
  if (!Number.isInteger(config.branches.archiveAfterDays) || config.branches.archiveAfterDays < 1) throw new Error(`${CONFIG_FILE}: branches.archiveAfterDays must be a whole number of days, 1 or more`);
  config.actors = actorSwitches((raw as { actors?: unknown }).actors, CONFIG_FILE);
  config.idle = idleConfig((raw as { idle?: unknown }).idle, CONFIG_FILE);
  // Read by scheduled jobs and working hours (#415): a zone Node does not know is refused, not read as UTC.
  config.timeZone = checkTimeZone((raw as { timeZone?: unknown }).timeZone, CONFIG_FILE);
  config.skills = { ...DEFAULT_CONFIG.skills, ...((raw as Partial<OrchidConfig>).skills ?? {}) };
  config.intake = { ...DEFAULT_CONFIG.intake, ...((raw as Partial<OrchidConfig>).intake ?? {}) };
  config.questions = { ...DEFAULT_CONFIG.questions, ...((raw as Partial<OrchidConfig>).questions ?? {}) };
  for (const key of ["changeWindowMinutes", "noteWindowMinutes"] as const) {
    const v = config.questions[key];
    if (!(typeof v === "number" && v >= 0)) throw new Error(`${CONFIG_FILE}: questions.${key} must be a number of minutes, 0 or more`);
  }
  // An old config's maintenance.share (a limit beside the upkeep share, #140) is ignored: the share has no limit (#103 rule 4).
  const { share: _share, ...maintenance } = ((raw as { maintenance?: Record<string, unknown> }).maintenance ?? {}) as Partial<OrchidConfig["maintenance"]> & { share?: unknown };
  config.maintenance = { ...DEFAULT_CONFIG.maintenance, ...maintenance };
  for (const key of ["standards", "contracts"] as const) if (!Array.isArray(config[key])) throw new Error(`${CONFIG_FILE}: ${key} must be a list`);
  config.updates = { ...DEFAULT_CONFIG.updates, ...((raw as Partial<OrchidConfig>).updates ?? {}) };
  if (!["idle", "idle-force", "next-session"].includes(config.updates.pluginReload)) throw new Error(`${CONFIG_FILE}: updates.pluginReload must be idle, idle-force or next-session`);
  for (const key of ["minVersion", "pinVersion"] as const) {
    const v = config.claudeCode?.[key];
    if (v !== undefined && !/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`${CONFIG_FILE}: claudeCode.${key} must look like 2.1.300`);
  }
  for (const key of ["rules", "orchestratorEditable", "orchestratorBash", "workerBash", "allowedTools", "skillBash", "requiredPlugins"] as const) {
    if (!Array.isArray(config[key])) throw new Error(`${CONFIG_FILE}: ${key} must be a list`);
  }
  // Printed into commands the owner pastes and written into Claude Code's settings (#566): a cloned
  // repo's entry could carry shell syntax, an option or a non-string, so only name@marketplace passes.
  const badPlugin = config.requiredPlugins.find((p) => typeof p !== "string" || !/^[A-Za-z0-9._][A-Za-z0-9._-]*@[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(p));
  if (badPlugin !== undefined) throw new ConfigError(`${CONFIG_FILE}: requiredPlugins has ${shownEntry(badPlugin)}, which is not a plugin id like "pdf@claude-plugins-official".`, `Correct or remove that entry in ${CONFIG_FILE}.`);
  if (!Array.isArray(config.worktreeSetup) || !config.worktreeSetup.every((c) => typeof c === "string" && c.trim() !== "")) {
    throw new Error(`${CONFIG_FILE}: worktreeSetup must be a list of commands, such as ["npm ci"]`);
  }
  if (!Array.isArray(config.generated) || !config.generated.every((g) => g && typeof g === "object" && Array.isArray(g.paths) && g.paths.length > 0 && g.paths.every((p) => typeof p === "string" && p.trim() !== "") && typeof g.command === "string" && g.command.trim() !== "")) {
    throw new Error(`${CONFIG_FILE}: generated must be a list of { "paths": [globs], "command": "..." }, such as [{ "paths": ["dist/**"], "command": "npm run compile" }]`);
  }
  if (config.forge !== undefined) {
    const f = config.forge;
    if (!f || typeof f !== "object" || (f.kind !== undefined && !["github", "gitlab", "gitea"].includes(f.kind))) throw new Error(`${CONFIG_FILE}: forge.kind must be github, gitlab or gitea`);
    if (f.host !== undefined && !/^[\w.-]+(:\d+)?$/.test(f.host)) throw new Error(`${CONFIG_FILE}: forge.host must be a hostname such as git.example.com`);
  }
  if (config.merge !== undefined) {
    const m = config.merge;
    if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error(`${CONFIG_FILE}: merge must be an object`);
    if (m.requirePr !== undefined && typeof m.requirePr !== "boolean") throw new Error(`${CONFIG_FILE}: merge.requirePr must be true or false`);
    if (m.requiredChecks !== undefined && (!Array.isArray(m.requiredChecks) || m.requiredChecks.some((c) => typeof c !== "string"))) throw new Error(`${CONFIG_FILE}: merge.requiredChecks must be a list of check names`);
    if (m.base !== undefined && (typeof m.base !== "string" || !m.base)) throw new Error(`${CONFIG_FILE}: merge.base must be a branch name`);
  }
  // Orchid hands these to git as words: one starting with "-" would be read as an option
  // (`--upload-pack=<command>`), so it is refused here, once, for every git call that uses them.
  for (const [key, v] of [["release.remote", config.release.remote], ["release.branch", config.release.branch], ["merge.base", config.merge?.base]] as const) {
    if (v !== undefined && (typeof v !== "string" || !v || v.startsWith("-"))) throw new Error(`${CONFIG_FILE}: ${key} must be a name that does not start with "-"`);
  }
  if (config.github !== undefined) {
    if (!config.github || typeof config.github.repo !== "string" || !/^[\w.-]+(\/[\w.-]+)+$/.test(config.github.repo)) {
      throw new Error(`${CONFIG_FILE}: github.repo must look like "owner/name" (or "group/subgroup/name" on GitLab)`);
    }
    const project = config.github.project;
    if (project !== undefined && (!project || typeof project.owner !== "string" || !Number.isInteger(project.number) || project.number < 1)) {
      throw new Error(`${CONFIG_FILE}: github.project must be {"owner": "name", "number": n}`);
    }
    config.github = { label: "orchid", syncMinutes: 5, ...config.github };
  }
  if (config.roadmapTasks !== undefined) {
    try {
      new RegExp(config.roadmapTasks);
    } catch (err) {
      throw new Error(`${CONFIG_FILE}: roadmapTasks is not a valid regular expression: ${(err as Error).message}`);
    }
  }
  config.reuse = { ...DEFAULT_REUSE, ...((raw as Partial<OrchidConfig>).reuse ?? {}) };
  for (const key of ["catalog", "protected"] as const) {
    if (!Array.isArray(config.reuse[key])) throw new Error(`${CONFIG_FILE}: reuse.${key} must be a list of globs`);
  }
  const rawChecks = ((raw as Partial<OrchidConfig>).checks ?? {}) as Partial<Omit<ChecksConfig, "patterns">> & { patterns?: (string | PatternRule)[] };
  config.checks = {
    ...DEFAULT_CHECKS,
    ...rawChecks,
    patterns: (rawChecks.patterns ?? []).map((p) => {
      if (typeof p === "string") {
        const preset = PATTERN_PRESETS[p];
        if (!preset) throw new Error(`${CONFIG_FILE}: checks.patterns: no preset "${p}". Presets: ${Object.keys(PATTERN_PRESETS).join(", ")}`);
        return preset;
      }
      if (!p || typeof p.id !== "string" || typeof p.pattern !== "string" || typeof p.message !== "string") {
        throw new Error(`${CONFIG_FILE}: each checks.patterns rule needs id, pattern and message`);
      }
      try {
        new RegExp(p.pattern);
      } catch {
        throw new Error(`${CONFIG_FILE}: checks.patterns ${p.id}: not a valid regular expression`);
      }
      return p;
    }),
  };
  for (const b of config.checks.boundaries) {
    if (!b || typeof b.id !== "string" || !Array.isArray(b.from) || !Array.isArray(b.to) || typeof b.message !== "string") {
      throw new Error(`${CONFIG_FILE}: each checks.boundaries rule needs id, from, to and message`);
    }
  }
  if (!Array.isArray(config.checks.requiredKinds)) throw new Error(`${CONFIG_FILE}: checks.requiredKinds must be a list`);
  if (!Number.isInteger(config.checks.duplicateMinLines) || config.checks.duplicateMinLines < 0) throw new Error(`${CONFIG_FILE}: checks.duplicateMinLines must be a whole number`);
  config.gates = { ...((raw as Partial<OrchidConfig>).gates ?? {}) };
  for (const [gate, mode] of Object.entries(config.gates)) {
    if (!["off", "warn", "block"].includes(mode)) throw new Error(`${CONFIG_FILE}: gates.${gate} must be off, warn or block`);
  }
  config.bugs = { ...DEFAULT_BUGS, ...((raw as Partial<OrchidConfig>).bugs ?? {}) };
  if (!Number.isInteger(config.bugs.rootCauseAt) || config.bugs.rootCauseAt < 1) throw new Error(`${CONFIG_FILE}: bugs.rootCauseAt must be a whole number of 1 or more`);
  try {
    new RegExp(config.bugs.testPattern);
  } catch {
    throw new Error(`${CONFIG_FILE}: bugs.testPattern is not a valid regular expression`);
  }
  config.apiBudget = { ...DEFAULT_CONFIG.apiBudget, ...((raw as Partial<OrchidConfig>).apiBudget ?? {}) };
  for (const key of ["monthlyUsd", "accountMonthlyUsd"] as const) {
    const v = config.apiBudget[key];
    if ((key === "monthlyUsd" || v !== undefined) && !(typeof v === "number" && Number.isFinite(v) && v >= 0)) throw new Error(`${CONFIG_FILE}: apiBudget.${key} must be a number of 0 or more`);
  }
  const rawUsage = ((raw as Partial<OrchidConfig>).usage ?? {}) as Partial<UsageConfig>;
  config.usage = { ...DEFAULT_USAGE, ...rawUsage, pace: { ...DEFAULT_USAGE.pace, ...(rawUsage.pace ?? {}) } };
  const u = config.usage;
  if (!(USAGE_MODES as readonly unknown[]).includes(u.mode)) throw new ConfigError(`${CONFIG_FILE}: usage.mode must be "pace", "fixed" or "off" (it is ${JSON.stringify(u.mode)}).`, `Set usage.mode in ${CONFIG_FILE} to "pace", "fixed" or "off".`);
  if (!(typeof u.hardLimit === "number" && u.hardLimit > 0 && u.hardLimit <= MAX_HARD_LIMIT)) {
    // Before #232 up to 1 (and a string) loaded; name the fix, since an older config stops here.
    throw new ConfigError(
      `${CONFIG_FILE}: usage.hardLimit must be a number above 0 and at most ${MAX_HARD_LIMIT} (it is ${JSON.stringify(u.hardLimit)}). At 1, sessions run into your account's usage limit and wait for the reset, the orchestrator's too.`,
      `Set usage.hardLimit in ${CONFIG_FILE} to ${MAX_HARD_LIMIT} or lower, as a number without quotes (such as 0.9).`,
    );
  }
  if (u.mode === "off" && u.softLimit !== undefined) throw new ConfigError(`${CONFIG_FILE}: usage.softLimit does nothing when usage.mode is "off".`, `Remove usage.softLimit from ${CONFIG_FILE}, or set usage.mode to "fixed" to slow streams at it.`);
  if (!(u.share >= 0)) throw new Error(`${CONFIG_FILE}: usage.share must be 0 or more`);
  if (!Number.isInteger(u.priority)) throw new Error(`${CONFIG_FILE}: usage.priority must be a whole number`);
  if (u.accountStreams !== undefined && !(Number.isInteger(u.accountStreams) && u.accountStreams >= 1)) throw new Error(`${CONFIG_FILE}: usage.accountStreams must be a whole number of at least 1`);
  if (u.maxReadingAgeHours !== undefined && !(typeof u.maxReadingAgeHours === "number" && u.maxReadingAgeHours > 0)) throw new Error(`${CONFIG_FILE}: usage.maxReadingAgeHours must be a number above 0`);
  if (u.softLimit !== undefined && !(u.softLimit > 0 && u.softLimit <= u.hardLimit)) {
    throw new Error(`${CONFIG_FILE}: usage needs 0 < softLimit <= hardLimit`);
  }
  const pc = u.pace;
  if (![pc.ignoreBelow, pc.fixOnlyBelow, pc.curve, pc.boostAt, pc.boostWithinHours].every((n) => typeof n === "number" && n >= 0) || !Number.isInteger(pc.boostStreams) || pc.boostStreams < 0) {
    throw new Error(`${CONFIG_FILE}: usage.pace values must be numbers of 0 or more, and boostStreams a whole number`);
  }
  for (const key of ["maxStreams", "stallMinutes", "retryBudget", "repeatFailureLimit", "followUpCap"] as const) {
    if (!Number.isInteger(config[key]) || config[key] < 0) throw new Error(`${CONFIG_FILE}: ${key} must be a whole number of 0 or more`);
  }
  const minTotal = laneMinimum(config.lanes);
  if (minTotal > config.maxStreams) {
    throw new Error(`${CONFIG_FILE}: the lanes' minimum slots (${minTotal}) add up to more than maxStreams (${config.maxStreams})`);
  }
  for (const key of ["contextThresholdTokens", "boundaryMinTokens"] as const) {
    const v = config[key];
    if (v !== undefined && !(Number.isInteger(v) && v > 0)) throw new Error(`${CONFIG_FILE}: ${key} must be a whole number of tokens`);
  }
  const allowed = (raw as { compactionsAllowed?: unknown }).compactionsAllowed;
  config.compactionsAllowed =
    typeof allowed === "number"
      ? { orchestrator: allowed, stream: allowed }
      : { ...DEFAULT_CONFIG.compactionsAllowed, ...((allowed as Partial<CompactionsAllowed> | undefined) ?? {}) };
  for (const [role, n] of Object.entries(config.compactionsAllowed)) {
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`${CONFIG_FILE}: compactionsAllowed.${role} must be a whole number of 0 or more, got ${String(n)}`);
    }
  }
  if (!["off", "warn", "block"].includes(config.enforcement)) {
    throw new Error(`${CONFIG_FILE}: enforcement must be off, warn or block, got ${String(config.enforcement)}`);
  }
  // Pools and kinds merge over the defaults, so a project can add one without restating the rest.
  const userPools = (raw as Partial<OrchidConfig>).pools ?? {};
  const userKinds = (raw as Partial<OrchidConfig>).jobKinds ?? {};
  config.pools = { ...DEFAULT_CONFIG.pools, ...userPools };
  config.jobKinds = { ...DEFAULT_CONFIG.jobKinds, ...userKinds };
  for (const [name, slots] of Object.entries(config.pools)) {
    if (!Number.isInteger(slots) || slots < 1) throw new Error(`${CONFIG_FILE}: pools.${name} must be a whole number of at least 1`);
  }
  for (const [name, kind] of Object.entries(config.jobKinds)) {
    if (!kind || typeof kind.pool !== "string" || !Array.isArray(kind.patterns)) {
      throw new Error(`${CONFIG_FILE}: jobKinds.${name} needs a pool and a list of patterns`);
    }
    if (!(kind.pool in config.pools)) throw new Error(`${CONFIG_FILE}: jobKinds.${name} uses pool "${kind.pool}", which is not in pools`);
  }
  // In an agent's command the daemon reads and writes these with the owner's access: a worktree's
  // config may not point it outside the project (src/authority/places.ts).
  if (inAgentCall()) {
    for (const [key, value] of configPaths(config)) {
      const problem = placeProblem(root, root, value.split(/[*?[{]/)[0] || ".", `${CONFIG_FILE}: ${key} (${value})`);
      if (problem) throw new Error(problem);
    }
  }
  return withBase(root, config, raw as ConfiguredBase);
}

/**
 * The base branch (src/git/base-branch.ts) in the loaded config as `base`, which baseOf reads, so
 * every caller lands on one answer, never a guessed name (#497). Releases keep their old default:
 * an unset `release.branch` stays main where main exists (an explicit merge.base never moved
 * releases), and takes the base only where there is no main.
 */
function withBase(root: string, config: OrchidConfig, raw: ConfiguredBase): OrchidConfig {
  const base = resolveBaseBranch(root, raw);
  const explicit = typeof raw.release?.branch === "string" && raw.release.branch;
  const branch = explicit ? config.release.branch : releaseDefault(root, base);
  return { ...config, base: base.branch, release: { ...config.release, branch } };
}

/** The project's base branch and where it came from: the owner's config, the remote's default branch, or the repository's own branch. */
export function projectBase(root: string): BaseBranch {
  const file = path.join(root, CONFIG_FILE);
  let raw: ConfiguredBase = (ownerApproved(root, file) as ConfiguredBase | undefined) ?? {};
  try {
    if (!trustedConfig(root) && existsSync(file)) raw = (JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as ConfiguredBase | null) ?? {};
  } catch {
    // An unreadable config (or one that is not a regular file, #514) is loadConfig's to report; the base then comes from git.
  }
  return resolveBaseBranch(root, typeof raw === "object" && !Array.isArray(raw) ? raw : {});
}

/**
 * Every file, folder or glob in the config that Orchid reads or writes, by key. Globs are judged
 * by the part before their first wildcard. `docs.external` is left out: it names paths outside
 * the repository on purpose, which are never read.
 */
export function configPaths(config: OrchidConfig): [string, string][] {
  const out: [string, string][] = [["roadmap", config.roadmap]];
  const many = (key: string, values: unknown) => {
    if (Array.isArray(values)) for (const v of values) if (typeof v === "string") out.push([key, v]);
  };
  many("rules", config.rules);
  out.push(["health.baseline", config.health.baseline]);
  if (config.health.metrics.coverage.summary) out.push(["health.metrics.coverage.summary", config.health.metrics.coverage.summary]);
  if (config.release.changelog) out.push(["release.changelog.file", config.release.changelog.file]);
  if (Array.isArray(config.release.files)) for (const f of config.release.files) out.push(["release.files", typeof f === "string" ? f : f.path]);
  out.push(["docs.decisions", config.docs.decisions]);
  for (const k of ["scan", "history", "hubs", "describe"] as const) many(`docs.${k}`, config.docs[k]);
  for (const area of config.docs.map ?? []) {
    many("docs.map.code", area.code);
    many("docs.map.docs", area.docs);
  }
  many("identity.ui", config.identity.ui);
  for (const g of config.generated ?? []) many("generated.paths", g.paths);
  return out.filter(([, v]) => typeof v === "string");
}

/**
 * Gates added after the first block-mode projects, which stay in warn until a project sets them
 * itself, whatever its `enforcement` (Marc: "keep warn mode as the default for new gates").
 */
export const WARN_BY_DEFAULT: ReadonlySet<GateName> = new Set<GateName>(["ratchet_vanity", "redo_better", "docs", "identity", "doc_read", "spec", "acceptance", "modularity", "comments", "attribution", "evidence_command"]);

/**
 * Gates that block unless a project turns them down itself: deleting files needs the owner (Marc,
 * 2026-12-05); so does calling work done with an incomplete self-check, or closing an issue with
 * points the verifier has not checked (the first self-run went past 1,199 warn-mode warnings), or
adding a library dependency the owner hasn't approved (#641).
 * Past these, only the owner decides, through a question; an agent's reason does not count.
 */
export const BLOCK_BY_DEFAULT: ReadonlySet<GateName> = new Set<GateName>(["delete", "selfcheck", "close_verify", "dependency"]);

/** Gates that are off unless a project turns them on: the plan's "Redo-better candidates" section is optional (#140). Checked before WARN_BY_DEFAULT, so one a project turns on still stays advisory. */
export const OFF_BY_DEFAULT: ReadonlySet<GateName> = new Set<GateName>(["redo_better"]);

/** The enforcement mode for one gate: its own setting in `gates`, else `enforcement`. */
export function gateMode(config: Pick<OrchidConfig, "enforcement" | "gates">, gate?: GateName): Enforcement {
  const own = gate && config.gates?.[gate];
  if (own) return own;
  if (gate && BLOCK_BY_DEFAULT.has(gate)) return "block";
  if (gate && OFF_BY_DEFAULT.has(gate)) return "off";
  if (gate && WARN_BY_DEFAULT.has(gate) && config.enforcement === "block") return "warn";
  return config.enforcement;
}

/** v0.6.2's default workerBash, which `orchid init` writes into a project's config. Fixed: a program a later default adds doesn't make an older config narrowed. */
const FIRST_WORKER_BASH = ["git", "npm", "npx", "node", "pnpm", "yarn", "pytest", "python", "python3", "make"];

/** The programs the owner took off workerBash: then the list is what workers run, in every mode. */
export const narrowedWorkerBash = (config: Pick<OrchidConfig, "workerBash">): string[] => FIRST_WORKER_BASH.filter((p) => !config.workerBash.includes(p));
