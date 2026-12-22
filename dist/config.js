import { DEFAULT_IDENTITY, identityConfig } from "./identity/identity-config.js";
import { DEFAULT_RELEASE, releaseConfig } from "./release/config.js";
import { releaseDefault, resolveBaseBranch } from "./git/base-branch.js";
import { docsConfig } from "./docs/docs-config.js";
import { visibleText } from "./plugin/plugin.js";
import { existsSync } from "node:fs";
import { notRegularFile, PROJECT_FILE_MAX, readRegularFile } from "./fs/regular-file.js";
import path from "node:path";
import { inAgentCall } from "./authority/applied.js";
import { placeProblem } from "./authority/places.js";
import { AGENT_STATE, withOwnerKeys } from "./authority/paths.js";
import { trustedConfig } from "./authority/trusted-config.js";
import { DEFAULT_ROADMAP, roadmapRel } from "./authority/owner-files.js";
import { DEFAULT_BUGS } from "./bugs/bugs-config.js";
import { DEFAULT_REUSE } from "./reuse/reuse-config.js";
import { DEFAULT_CHECKS, PATTERN_PRESETS } from "./checks/rules.js";
import { DEFAULT_USAGE, MAX_HARD_LIMIT, USAGE_MODES } from "./streams/usage-config.js";
import { modelsConfig } from "./models/config.js";
import { backupsConfig, DEFAULT_BACKUPS } from "./backup/index.js";
import { agentSandboxConfig, DEFAULT_AGENT_SANDBOX } from "./authority/sandbox.js";
import { healthConfig } from "./maintenance/health-config.js";
import { actorSwitches, idleConfig } from "./actors/index.js";
import { checkTimeZone } from "./actors/hours.js";
import { sentence } from "./text/sentence.js";
import { attributionConfig, DEFAULT_ATTRIBUTION } from "./attribution/attribution.js";
/** A config error that knows its fix, for doctor's fix line. */
export class ConfigError extends Error {
    detail;
    fix;
    constructor(
    /** The problem alone; `message` adds the fix. */
    detail, fix) {
        super(`${detail} ${fix}`);
        this.detail = detail;
        this.fix = fix;
        this.name = "ConfigError";
    }
}
export const CONFIG_FILE = "orchid.config.json";
export const DEFAULT_CONFIG = {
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
export function laneMinimum(lanes) {
    return Object.values(lanes).reduce((n, l) => n + (l?.min ?? 0), 0);
}
/** orchid.config.json is not a file Orchid can read: a config problem, with its fix. */
function notConfigFile(kind) {
    return new ConfigError(`${CONFIG_FILE} is ${kind}, not a file.`, `Orchid reads its config only from a regular file: move it out of the way and put the config back as a file (or remove it for the defaults).`);
}
/**
 * The config file's raw JSON while a watch over `root` runs in this process: what is on disk with
 * every owner key as the owner approved it (src/authority/trusted-config.ts, #343 review), so a
 * config a program rewrote between the watch's looks never steers what Orchid protects, restores
 * or writes. A file that is missing or can't be read gives the baseline whole. Undefined when no
 * watch runs here: the file on disk is then the config.
 */
function ownerApproved(root, file) {
    const trusted = trustedConfig(root);
    if (!trusted)
        return undefined;
    let disk;
    try {
        const raw = existsSync(file) ? JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) : {};
        if (raw && typeof raw === "object" && !Array.isArray(raw))
            disk = raw;
    }
    catch {
        // Unreadable (it may be forged): the owner's baseline stands for all of it.
    }
    return withOwnerKeys(disk ?? trusted.config, trusted.config);
}
/** A config entry for an error message: control, bidi and zero-width characters escaped, at most ~80 characters. */
function shownEntry(v) {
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
export function configOrDefaults(root, problem, last = DEFAULT_CONFIG) {
    try {
        return loadConfig(root);
    }
    catch (err) {
        problem?.(sentence(err.message));
        return { ...last, merge: { ...last.merge, requirePr: true } };
    }
}
export function loadConfig(root) {
    const file = path.join(root, CONFIG_FILE);
    const approved = ownerApproved(root, file);
    if (approved ? Object.keys(approved).length === 0 && !existsSync(file) : !existsSync(file))
        return withBase(root, { ...DEFAULT_CONFIG }, {});
    let raw = approved;
    if (!approved) {
        // Only a regular file is read (#514): an agent or the owner can put a named pipe there, which a
        // plain read would wait on forever (the daemon loads this every minute), or a folder.
        const kind = notRegularFile(file);
        if (kind)
            throw notConfigFile(kind);
        let text;
        try {
            text = readRegularFile(file, PROJECT_FILE_MAX);
        }
        catch (err) {
            // Swapped after the check above: still refused without waiting.
            const swapped = notRegularFile(file);
            if (swapped)
                throw notConfigFile(swapped);
            throw new Error(`${CONFIG_FILE} can't be read: ${err.message}`);
        }
        try {
            raw = JSON.parse(text);
        }
        catch (err) {
            throw new Error(`${CONFIG_FILE} is not valid JSON: ${err.message}`);
        }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error(`${CONFIG_FILE} must hold a JSON object`);
    const config = { ...DEFAULT_CONFIG, ...raw };
    // The roadmap as one path, the reading the protected paths use too (#343).
    config.roadmap = roadmapRel(config.roadmap);
    if (!(config.contextThreshold > 0 && config.contextThreshold < 1)) {
        throw new Error(`${CONFIG_FILE}: contextThreshold must be between 0 and 1, got ${config.contextThreshold}`);
    }
    config.health = healthConfig(raw.health);
    config.docs = docsConfig(raw.docs);
    for (const key of ["notes", "history", "hubs"]) {
        const v = config.docs[key];
        if (!Array.isArray(v) || v.some((g) => typeof g !== "string"))
            throw new Error(`${CONFIG_FILE}: docs.${key} must be a list of paths or globs, such as ["docs/archive/**"]`);
    }
    config.identity = identityConfig(raw.identity);
    config.release = releaseConfig(raw.release);
    config.models = modelsConfig(raw.models, CONFIG_FILE, raw.model);
    if (config.models === undefined)
        delete config.models;
    config.agentSandbox = agentSandboxConfig(raw.agentSandbox, CONFIG_FILE);
    config.backups = backupsConfig(raw.backups, CONFIG_FILE);
    config.attribution = attributionConfig(raw.attribution, CONFIG_FILE);
    try {
        new RegExp(config.health.include);
    }
    catch {
        throw new Error(`${CONFIG_FILE}: health.include is not a valid regular expression`);
    }
    config.modularity = { ...DEFAULT_CONFIG.modularity, ...(raw.modularity ?? {}) };
    config.comments = { ...DEFAULT_CONFIG.comments, ...(raw.comments ?? {}) };
    const discord = raw.discord;
    if (discord !== undefined && (!discord || typeof discord !== "object" || Array.isArray(discord)))
        throw new Error(`${CONFIG_FILE}: discord must be an object`);
    config.discord = { ...DEFAULT_CONFIG.discord, ...(discord ?? {}) };
    if (typeof config.discord.showAgentImages !== "boolean")
        throw new Error(`${CONFIG_FILE}: discord.showAgentImages must be true or false`);
    const spikes = raw.spikes;
    config.spikes = { budget: { ...DEFAULT_CONFIG.spikes.budget, ...(spikes?.budget ?? {}) } };
    for (const key of ["minutes", "toolCalls"]) {
        const v = config.spikes.budget[key];
        if (!Number.isInteger(v) || v < 1)
            throw new Error(`${CONFIG_FILE}: spikes.budget.${key} must be a whole number, 1 or more`);
    }
    config.branches = { ...DEFAULT_CONFIG.branches, ...(raw.branches ?? {}) };
    if (typeof config.branches.cleanup !== "boolean")
        throw new Error(`${CONFIG_FILE}: branches.cleanup must be true or false`);
    if (!Number.isInteger(config.branches.archiveAfterDays) || config.branches.archiveAfterDays < 1)
        throw new Error(`${CONFIG_FILE}: branches.archiveAfterDays must be a whole number of days, 1 or more`);
    config.actors = actorSwitches(raw.actors, CONFIG_FILE);
    config.idle = idleConfig(raw.idle, CONFIG_FILE);
    // Read by scheduled jobs and working hours (#415): a zone Node does not know is refused, not read as UTC.
    config.timeZone = checkTimeZone(raw.timeZone, CONFIG_FILE);
    config.skills = { ...DEFAULT_CONFIG.skills, ...(raw.skills ?? {}) };
    config.intake = { ...DEFAULT_CONFIG.intake, ...(raw.intake ?? {}) };
    config.questions = { ...DEFAULT_CONFIG.questions, ...(raw.questions ?? {}) };
    for (const key of ["changeWindowMinutes", "noteWindowMinutes"]) {
        const v = config.questions[key];
        if (!(typeof v === "number" && v >= 0))
            throw new Error(`${CONFIG_FILE}: questions.${key} must be a number of minutes, 0 or more`);
    }
    // An old config's maintenance.share (a limit beside the upkeep share, #140) is ignored: the share has no limit (#103 rule 4).
    const { share: _share, ...maintenance } = (raw.maintenance ?? {});
    config.maintenance = { ...DEFAULT_CONFIG.maintenance, ...maintenance };
    for (const key of ["standards", "contracts"])
        if (!Array.isArray(config[key]))
            throw new Error(`${CONFIG_FILE}: ${key} must be a list`);
    config.updates = { ...DEFAULT_CONFIG.updates, ...(raw.updates ?? {}) };
    if (!["idle", "idle-force", "next-session"].includes(config.updates.pluginReload))
        throw new Error(`${CONFIG_FILE}: updates.pluginReload must be idle, idle-force or next-session`);
    for (const key of ["minVersion", "pinVersion"]) {
        const v = config.claudeCode?.[key];
        if (v !== undefined && !/^\d+\.\d+\.\d+$/.test(v))
            throw new Error(`${CONFIG_FILE}: claudeCode.${key} must look like 2.1.300`);
    }
    for (const key of ["rules", "orchestratorEditable", "orchestratorBash", "workerBash", "allowedTools", "skillBash", "requiredPlugins"]) {
        if (!Array.isArray(config[key]))
            throw new Error(`${CONFIG_FILE}: ${key} must be a list`);
    }
    // Printed into commands the owner pastes and written into Claude Code's settings (#566): a cloned
    // repo's entry could carry shell syntax, an option or a non-string, so only name@marketplace passes.
    const badPlugin = config.requiredPlugins.find((p) => typeof p !== "string" || !/^[A-Za-z0-9._][A-Za-z0-9._-]*@[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(p));
    if (badPlugin !== undefined)
        throw new ConfigError(`${CONFIG_FILE}: requiredPlugins has ${shownEntry(badPlugin)}, which is not a plugin id like "pdf@claude-plugins-official".`, `Correct or remove that entry in ${CONFIG_FILE}.`);
    if (!Array.isArray(config.worktreeSetup) || !config.worktreeSetup.every((c) => typeof c === "string" && c.trim() !== "")) {
        throw new Error(`${CONFIG_FILE}: worktreeSetup must be a list of commands, such as ["npm ci"]`);
    }
    if (!Array.isArray(config.generated) || !config.generated.every((g) => g && typeof g === "object" && Array.isArray(g.paths) && g.paths.length > 0 && g.paths.every((p) => typeof p === "string" && p.trim() !== "") && typeof g.command === "string" && g.command.trim() !== "")) {
        throw new Error(`${CONFIG_FILE}: generated must be a list of { "paths": [globs], "command": "..." }, such as [{ "paths": ["dist/**"], "command": "npm run compile" }]`);
    }
    if (config.forge !== undefined) {
        const f = config.forge;
        if (!f || typeof f !== "object" || (f.kind !== undefined && !["github", "gitlab", "gitea"].includes(f.kind)))
            throw new Error(`${CONFIG_FILE}: forge.kind must be github, gitlab or gitea`);
        if (f.host !== undefined && !/^[\w.-]+(:\d+)?$/.test(f.host))
            throw new Error(`${CONFIG_FILE}: forge.host must be a hostname such as git.example.com`);
    }
    if (config.merge !== undefined) {
        const m = config.merge;
        if (!m || typeof m !== "object" || Array.isArray(m))
            throw new Error(`${CONFIG_FILE}: merge must be an object`);
        if (m.requirePr !== undefined && typeof m.requirePr !== "boolean")
            throw new Error(`${CONFIG_FILE}: merge.requirePr must be true or false`);
        if (m.requiredChecks !== undefined && (!Array.isArray(m.requiredChecks) || m.requiredChecks.some((c) => typeof c !== "string")))
            throw new Error(`${CONFIG_FILE}: merge.requiredChecks must be a list of check names`);
        if (m.base !== undefined && (typeof m.base !== "string" || !m.base))
            throw new Error(`${CONFIG_FILE}: merge.base must be a branch name`);
    }
    // Orchid hands these to git as words: one starting with "-" would be read as an option
    // (`--upload-pack=<command>`), so it is refused here, once, for every git call that uses them.
    for (const [key, v] of [["release.remote", config.release.remote], ["release.branch", config.release.branch], ["merge.base", config.merge?.base]]) {
        if (v !== undefined && (typeof v !== "string" || !v || v.startsWith("-")))
            throw new Error(`${CONFIG_FILE}: ${key} must be a name that does not start with "-"`);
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
        }
        catch (err) {
            throw new Error(`${CONFIG_FILE}: roadmapTasks is not a valid regular expression: ${err.message}`);
        }
    }
    config.reuse = { ...DEFAULT_REUSE, ...(raw.reuse ?? {}) };
    for (const key of ["catalog", "protected"]) {
        if (!Array.isArray(config.reuse[key]))
            throw new Error(`${CONFIG_FILE}: reuse.${key} must be a list of globs`);
    }
    const rawChecks = (raw.checks ?? {});
    config.checks = {
        ...DEFAULT_CHECKS,
        ...rawChecks,
        patterns: (rawChecks.patterns ?? []).map((p) => {
            if (typeof p === "string") {
                const preset = PATTERN_PRESETS[p];
                if (!preset)
                    throw new Error(`${CONFIG_FILE}: checks.patterns: no preset "${p}". Presets: ${Object.keys(PATTERN_PRESETS).join(", ")}`);
                return preset;
            }
            if (!p || typeof p.id !== "string" || typeof p.pattern !== "string" || typeof p.message !== "string") {
                throw new Error(`${CONFIG_FILE}: each checks.patterns rule needs id, pattern and message`);
            }
            try {
                new RegExp(p.pattern);
            }
            catch {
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
    if (!Array.isArray(config.checks.requiredKinds))
        throw new Error(`${CONFIG_FILE}: checks.requiredKinds must be a list`);
    if (!Number.isInteger(config.checks.duplicateMinLines) || config.checks.duplicateMinLines < 0)
        throw new Error(`${CONFIG_FILE}: checks.duplicateMinLines must be a whole number`);
    config.gates = { ...(raw.gates ?? {}) };
    for (const [gate, mode] of Object.entries(config.gates)) {
        if (!["off", "warn", "block"].includes(mode))
            throw new Error(`${CONFIG_FILE}: gates.${gate} must be off, warn or block`);
    }
    config.bugs = { ...DEFAULT_BUGS, ...(raw.bugs ?? {}) };
    if (!Number.isInteger(config.bugs.rootCauseAt) || config.bugs.rootCauseAt < 1)
        throw new Error(`${CONFIG_FILE}: bugs.rootCauseAt must be a whole number of 1 or more`);
    try {
        new RegExp(config.bugs.testPattern);
    }
    catch {
        throw new Error(`${CONFIG_FILE}: bugs.testPattern is not a valid regular expression`);
    }
    config.apiBudget = { ...DEFAULT_CONFIG.apiBudget, ...(raw.apiBudget ?? {}) };
    for (const key of ["monthlyUsd", "accountMonthlyUsd"]) {
        const v = config.apiBudget[key];
        if ((key === "monthlyUsd" || v !== undefined) && !(typeof v === "number" && Number.isFinite(v) && v >= 0))
            throw new Error(`${CONFIG_FILE}: apiBudget.${key} must be a number of 0 or more`);
    }
    const rawUsage = (raw.usage ?? {});
    config.usage = { ...DEFAULT_USAGE, ...rawUsage, pace: { ...DEFAULT_USAGE.pace, ...(rawUsage.pace ?? {}) } };
    const u = config.usage;
    if (!USAGE_MODES.includes(u.mode))
        throw new ConfigError(`${CONFIG_FILE}: usage.mode must be "pace", "fixed" or "off" (it is ${JSON.stringify(u.mode)}).`, `Set usage.mode in ${CONFIG_FILE} to "pace", "fixed" or "off".`);
    if (!(typeof u.hardLimit === "number" && u.hardLimit > 0 && u.hardLimit <= MAX_HARD_LIMIT)) {
        // Before #232 up to 1 (and a string) loaded; name the fix, since an older config stops here.
        throw new ConfigError(`${CONFIG_FILE}: usage.hardLimit must be a number above 0 and at most ${MAX_HARD_LIMIT} (it is ${JSON.stringify(u.hardLimit)}). At 1, sessions run into your account's usage limit and wait for the reset, the orchestrator's too.`, `Set usage.hardLimit in ${CONFIG_FILE} to ${MAX_HARD_LIMIT} or lower, as a number without quotes (such as 0.9).`);
    }
    if (u.mode === "off" && u.softLimit !== undefined)
        throw new ConfigError(`${CONFIG_FILE}: usage.softLimit does nothing when usage.mode is "off".`, `Remove usage.softLimit from ${CONFIG_FILE}, or set usage.mode to "fixed" to slow streams at it.`);
    if (!(u.share >= 0))
        throw new Error(`${CONFIG_FILE}: usage.share must be 0 or more`);
    if (!Number.isInteger(u.priority))
        throw new Error(`${CONFIG_FILE}: usage.priority must be a whole number`);
    if (u.accountStreams !== undefined && !(Number.isInteger(u.accountStreams) && u.accountStreams >= 1))
        throw new Error(`${CONFIG_FILE}: usage.accountStreams must be a whole number of at least 1`);
    if (u.maxReadingAgeHours !== undefined && !(typeof u.maxReadingAgeHours === "number" && u.maxReadingAgeHours > 0))
        throw new Error(`${CONFIG_FILE}: usage.maxReadingAgeHours must be a number above 0`);
    if (u.softLimit !== undefined && !(u.softLimit > 0 && u.softLimit <= u.hardLimit)) {
        throw new Error(`${CONFIG_FILE}: usage needs 0 < softLimit <= hardLimit`);
    }
    const pc = u.pace;
    if (![pc.ignoreBelow, pc.fixOnlyBelow, pc.curve, pc.boostAt, pc.boostWithinHours].every((n) => typeof n === "number" && n >= 0) || !Number.isInteger(pc.boostStreams) || pc.boostStreams < 0) {
        throw new Error(`${CONFIG_FILE}: usage.pace values must be numbers of 0 or more, and boostStreams a whole number`);
    }
    for (const key of ["maxStreams", "stallMinutes", "retryBudget", "repeatFailureLimit", "followUpCap"]) {
        if (!Number.isInteger(config[key]) || config[key] < 0)
            throw new Error(`${CONFIG_FILE}: ${key} must be a whole number of 0 or more`);
    }
    const minTotal = laneMinimum(config.lanes);
    if (minTotal > config.maxStreams) {
        throw new Error(`${CONFIG_FILE}: the lanes' minimum slots (${minTotal}) add up to more than maxStreams (${config.maxStreams})`);
    }
    for (const key of ["contextThresholdTokens", "boundaryMinTokens"]) {
        const v = config[key];
        if (v !== undefined && !(Number.isInteger(v) && v > 0))
            throw new Error(`${CONFIG_FILE}: ${key} must be a whole number of tokens`);
    }
    const allowed = raw.compactionsAllowed;
    config.compactionsAllowed =
        typeof allowed === "number"
            ? { orchestrator: allowed, stream: allowed }
            : { ...DEFAULT_CONFIG.compactionsAllowed, ...(allowed ?? {}) };
    for (const [role, n] of Object.entries(config.compactionsAllowed)) {
        if (!Number.isInteger(n) || n < 0) {
            throw new Error(`${CONFIG_FILE}: compactionsAllowed.${role} must be a whole number of 0 or more, got ${String(n)}`);
        }
    }
    if (!["off", "warn", "block"].includes(config.enforcement)) {
        throw new Error(`${CONFIG_FILE}: enforcement must be off, warn or block, got ${String(config.enforcement)}`);
    }
    // Pools and kinds merge over the defaults, so a project can add one without restating the rest.
    const userPools = raw.pools ?? {};
    const userKinds = raw.jobKinds ?? {};
    config.pools = { ...DEFAULT_CONFIG.pools, ...userPools };
    config.jobKinds = { ...DEFAULT_CONFIG.jobKinds, ...userKinds };
    for (const [name, slots] of Object.entries(config.pools)) {
        if (!Number.isInteger(slots) || slots < 1)
            throw new Error(`${CONFIG_FILE}: pools.${name} must be a whole number of at least 1`);
    }
    for (const [name, kind] of Object.entries(config.jobKinds)) {
        if (!kind || typeof kind.pool !== "string" || !Array.isArray(kind.patterns)) {
            throw new Error(`${CONFIG_FILE}: jobKinds.${name} needs a pool and a list of patterns`);
        }
        if (!(kind.pool in config.pools))
            throw new Error(`${CONFIG_FILE}: jobKinds.${name} uses pool "${kind.pool}", which is not in pools`);
    }
    // In an agent's command the daemon reads and writes these with the owner's access: a worktree's
    // config may not point it outside the project (src/authority/places.ts).
    if (inAgentCall()) {
        for (const [key, value] of configPaths(config)) {
            const problem = placeProblem(root, root, value.split(/[*?[{]/)[0] || ".", `${CONFIG_FILE}: ${key} (${value})`);
            if (problem)
                throw new Error(problem);
        }
    }
    return withBase(root, config, raw);
}
/**
 * The base branch (src/git/base-branch.ts) in the loaded config as `base`, which baseOf reads, so
 * every caller lands on one answer, never a guessed name (#497). Releases keep their old default:
 * an unset `release.branch` stays main where main exists (an explicit merge.base never moved
 * releases), and takes the base only where there is no main.
 */
function withBase(root, config, raw) {
    const base = resolveBaseBranch(root, raw);
    const explicit = typeof raw.release?.branch === "string" && raw.release.branch;
    const branch = explicit ? config.release.branch : releaseDefault(root, base);
    return { ...config, base: base.branch, release: { ...config.release, branch } };
}
/** The project's base branch and where it came from: the owner's config, the remote's default branch, or the repository's own branch. */
export function projectBase(root) {
    const file = path.join(root, CONFIG_FILE);
    let raw = ownerApproved(root, file) ?? {};
    try {
        if (!trustedConfig(root) && existsSync(file))
            raw = JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) ?? {};
    }
    catch {
        // An unreadable config (or one that is not a regular file, #514) is loadConfig's to report; the base then comes from git.
    }
    return resolveBaseBranch(root, typeof raw === "object" && !Array.isArray(raw) ? raw : {});
}
/**
 * Every file, folder or glob in the config that Orchid reads or writes, by key. Globs are judged
 * by the part before their first wildcard. `docs.external` is left out: it names paths outside
 * the repository on purpose, which are never read.
 */
export function configPaths(config) {
    const out = [["roadmap", config.roadmap]];
    const many = (key, values) => {
        if (Array.isArray(values))
            for (const v of values)
                if (typeof v === "string")
                    out.push([key, v]);
    };
    many("rules", config.rules);
    out.push(["health.baseline", config.health.baseline]);
    if (config.health.metrics.coverage.summary)
        out.push(["health.metrics.coverage.summary", config.health.metrics.coverage.summary]);
    if (config.release.changelog)
        out.push(["release.changelog.file", config.release.changelog.file]);
    if (Array.isArray(config.release.files))
        for (const f of config.release.files)
            out.push(["release.files", typeof f === "string" ? f : f.path]);
    out.push(["docs.decisions", config.docs.decisions]);
    for (const k of ["scan", "history", "hubs", "describe"])
        many(`docs.${k}`, config.docs[k]);
    for (const area of config.docs.map ?? []) {
        many("docs.map.code", area.code);
        many("docs.map.docs", area.docs);
    }
    many("identity.ui", config.identity.ui);
    for (const g of config.generated ?? [])
        many("generated.paths", g.paths);
    return out.filter(([, v]) => typeof v === "string");
}
/**
 * Gates added after the first block-mode projects, which stay in warn until a project sets them
 * itself, whatever its `enforcement` (Marc: "keep warn mode as the default for new gates").
 */
export const WARN_BY_DEFAULT = new Set(["ratchet_vanity", "redo_better", "docs", "identity", "doc_read", "spec", "acceptance", "modularity", "comments", "attribution", "evidence_command"]);
/**
 * Gates that block unless a project turns them down itself: deleting files needs the owner (Marc,
 * 2026-12-05); so does calling work done with an incomplete self-check, or closing an issue with
 * points the verifier has not checked (the first self-run went past 1,199 warn-mode warnings), or
adding a library dependency the owner hasn't approved (#641).
 * Past these, only the owner decides, through a question; an agent's reason does not count.
 */
export const BLOCK_BY_DEFAULT = new Set(["delete", "selfcheck", "close_verify", "dependency"]);
/** Gates that are off unless a project turns them on: the plan's "Redo-better candidates" section is optional (#140). Checked before WARN_BY_DEFAULT, so one a project turns on still stays advisory. */
export const OFF_BY_DEFAULT = new Set(["redo_better"]);
/** The enforcement mode for one gate: its own setting in `gates`, else `enforcement`. */
export function gateMode(config, gate) {
    const own = gate && config.gates?.[gate];
    if (own)
        return own;
    if (gate && BLOCK_BY_DEFAULT.has(gate))
        return "block";
    if (gate && OFF_BY_DEFAULT.has(gate))
        return "off";
    if (gate && WARN_BY_DEFAULT.has(gate) && config.enforcement === "block")
        return "warn";
    return config.enforcement;
}
/** v0.6.2's default workerBash, which `orchid init` writes into a project's config. Fixed: a program a later default adds doesn't make an older config narrowed. */
const FIRST_WORKER_BASH = ["git", "npm", "npx", "node", "pnpm", "yarn", "pytest", "python", "python3", "make"];
/** The programs the owner took off workerBash: then the list is what workers run, in every mode. */
export const narrowedWorkerBash = (config) => FIRST_WORKER_BASH.filter((p) => !config.workerBash.includes(p));
