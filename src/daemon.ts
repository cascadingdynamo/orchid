import { forgeProblem, projectForge, requireForge } from "./forge/forge.js";
import type { PullRequests } from "./forge/pulls.js";
import type { CiSource } from "./github/ci.js";
import { baseOf, releaseGates, remoteOf } from "./streams/merge.js";
import { landReady } from "./streams/land.js";
import { ledgerRecorder, liveBranches, openPrBranches, orchidBranches, tidyBranches } from "./git/branches.js";
import { formatSweep, runSweep, sweepDue } from "./maintenance/sweep.js";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig } from "./config.js";
import type { ChatClient } from "./discord/chat.js";
import { ControlBot, DEFAULT_CHANNELS, type ChannelNames } from "./discord/control.js";
import type { PushNotifier } from "./discord/notify.js";
import { mainRepoRoot } from "./git/worktrees.js";
import { Project, projectPaths } from "./ledger/project.js";
import { PidSessionProbe } from "./ledger/reconcile.js";
import type { SessionRunner } from "./supervisor/session.js";
import { plainTimestamps, Supervisor } from "./supervisor/supervisor.js";
import type { IssueSource } from "./github/issues.js";
import { formatRecordResult, recordOptions, syncGitHub, type ProjectBoard } from "./github/record.js";
import { checkForUpdate, orchidRoot, planInstallUpdate, readUpdateState, realShell, writeUpdateState, type Shell } from "./update/update.js";
import { approvedUpdate, offerUpdate } from "./update/offer.js";
import { checkDocs } from "./docs/docs.js";
import { accountFromEnv } from "./streams/account.js";
import { reportClaim } from "./streams/next.js";
import { approvedProposals, proposeReleases, settleProposal } from "./release/propose.js";
import type { ReleasePublisher } from "./release/publisher.js";
import { runRelease } from "./release/release.js";
import { completeReleases } from "./release/through-pr.js";
import { applyApproved } from "./archive/archive.js";
import { applyMerges } from "./docs/decisions.js";
import { recordJobUsage, SIZES, tick, type UsageView } from "./schedule/schedule.js";
import { takeSummary } from "./schedule/summary.js";
import { afterRetire, applyProposals, suggestRetirements } from "./skills/manage.js";
import { listSkills } from "./skills/skills.js";
import { staleReading, usageBudget, usageReadings, WINDOW_MS } from "./streams/usage.js";
import { warnAhead } from "./schedule/forecast.js";
import { weekPerSession } from "./streams/ratio.js";

export interface ProjectEntry {
  name: string;
  root: string;
  /** Channel names for this project. With several projects each needs its own. */
  channels?: Partial<ChannelNames>;
  /** Run the orchestrator. False mirrors the ledger to Discord only. */
  supervise?: boolean;
  /** The Discord category for this project's channels. Default "Orchid", or "Orchid · <name>" with several projects; false for none. */
  category?: string | false;
}

/**
 * Read the projects file: a JSON list of { name, root, channels?, supervise? }.
 * Relative roots resolve against the file's folder.
 */
export function loadProjects(file: string): ProjectEntry[] {
  if (!existsSync(file)) throw new Error(`No projects file at ${file}`);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${file} must hold a non-empty JSON list of projects`);
  const seen = new Set<string>();
  return raw.map((p: ProjectEntry, i: number) => {
    if (!p?.name || !p?.root) throw new Error(`Project ${i + 1} in ${file} needs a name and a root`);
    if (seen.has(p.name)) throw new Error(`Project name ${p.name} appears twice in ${file}`);
    seen.add(p.name);
    const root = p.root.startsWith("~/") ? path.join(homedir(), p.root.slice(2)) : p.root;
    return { ...p, root: mainRepoRoot(path.resolve(path.dirname(file), root)) };
  });
}

/** Channel names prefixed with project `name`'s slug (`app-inbox`), for several projects on one server. */
export function prefixedChannels(name: string): ChannelNames {
  const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return Object.fromEntries(Object.entries(DEFAULT_CHANNELS).map(([k, v]) => [k, `${slug}-${v}`])) as unknown as ChannelNames;
}

export interface DaemonOptions {
  projects: ProjectEntry[];
  runner: SessionRunner;
  chat?: { client: ChatClient; ownerId: string };
  notifier?: PushNotifier;
  pollMs?: number;
  log?: (text: string) => void;
  /** The `claude` CLI supervised sessions run. */
  claudeExecutable?: string;
  /** GitHub issues for a project's configured repo. Default: the `gh` CLI. */
  issues?: (repo: string) => IssueSource;
  /** A Projects board, for tests; the real one comes from github.project. */
  board?: ProjectBoard;
  /**
   * Called once every orchestrator has checkpointed and stopped for an update: `orchid supervise`
   * exits with RESTART_CODE so its keeper applies it. Without it, the daemon only says a restart is due.
   */
  onRestart?: () => void;
  /** Environment for the update state file (tests point it at a temporary folder). */
  env?: NodeJS.ProcessEnv;
  /** How often to look for a pending update. Default 30 seconds. */
  updateCheckMs?: number;
  /** Where approved milestone releases are published. Default: GitHub through gh. */
  releases?: (repo: string) => ReleasePublisher;
  /** git and the release checks, for milestone releases (tests use real temporary repos). */
  shell?: Shell;
  /** Pull requests and CI for a project's milestone releases. Default: the project's forge (tests use fakes). */
  forge?: (root: string) => { pulls(): PullRequests; ci(): CiSource };
  /** The Orchid install the update offer checks (default: the one this code runs from). */
  orchidRoot?: string;
  /** Look for new Orchid releases daily and offer them (`orchid supervise` turns this on; off in tests, which have no network). */
  checkUpdates?: boolean;
}

export interface RunningProject {
  entry: ProjectEntry;
  project: Project;
  supervisor?: Supervisor;
  bot?: ControlBot;
  /** Runs one GitHub sync now (also run every github.syncMinutes). */
  syncIssues?: () => Promise<void>;
}

export interface Daemon {
  projects: RunningProject[];
  /** Look for a pending update now (also run every updateCheckMs). */
  checkUpdate(): Promise<void>;
  /** Run the weekly health sweep where it is due (also checked every hour). */
  sweep(now?: number): void;
  /** Propose releases for finished milestones, and cut the ones the owner approved (also every hour). */
  releases(now?: Date): Promise<void>;
  /** Run the scheduled jobs that are due (also every minute). */
  schedules(now?: number): void;
  /** Act on what the owner approved: archive requests, skill proposals, decision merges; ask about unused skills (also every hour). */
  approvals(now?: Date): void;
  /** Merge finished streams whose PRs may land (also every 5 minutes). */
  land(): Promise<void>;
  /** Delete merged branches and archive idle unmerged ones, at most once a day (checked every hour). */
  tidyBranches(now?: number): Promise<void>;
  /** Look for a new Orchid release (at most daily) and offer it; request the update once approved (also every hour). */
  offerUpdates(now?: number): void;
  stop(): Promise<void>;
}

/**
 * Run supervisors and Discord bots for one or more projects in one process.
 * With one project the channels keep their plain names (#inbox and so on); with
 * several, each project defaults to prefixed names (#myapp-inbox and so on).
 */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const log = options.log ?? ((t: string) => console.log(t));
  const multi = options.projects.length > 1;
  const running: RunningProject[] = [];
  const timers: ReturnType<typeof setInterval>[] = [];

  for (const [i, entry] of options.projects.entries()) {
    const project = new Project(projectPaths(entry.root, { ORCHID_ROOT: entry.root }), new PidSessionProbe(), { actor: "supervisor" });
    const config = loadConfig(project.paths.root);
    const supervisor =
      entry.supervise === false ? undefined : new Supervisor({ project, config, runner: options.runner, claudeExecutable: config.claudePath ?? options.claudeExecutable });
    let bot: ControlBot | undefined;
    if (options.chat) {
      // The bot finds its channels by saved id, and creates or recreates what is missing, with
      // the environment the owner started Orchid with (an agent cannot, without the token).
      bot = new ControlBot(options.chat.client, {
        ownerId: options.chat.ownerId,
        project,
        supervisor,
        notifier: options.notifier,
        channels: entry.channels ?? (multi ? prefixedChannels(entry.name) : undefined),
        label: multi ? entry.name : undefined,
        pollMs: options.pollMs,
        shared: multi ? { registerCommands: i === 0 } : undefined,
        category: entry.category,
        peers: multi ? () => running.flatMap((r) => (r.bot ? [r.bot] : [])) : undefined,
        runOwnerCommand: (argv) => runAsOwner(project.paths.root, argv),
      });
      await bot.start();
      const setup = bot.setup;
      if (setup?.created.length) log(`[${entry.name}] Discord: created ${setup.created.join(", ")}.`);
      if (setup?.recreated.length) log(`[${entry.name}] Discord: ${setup.recreated.join(", ")} had been deleted; made again.`);
      if (setup?.moved.length) log(`[${entry.name}] Discord: moved ${setup.moved.join(", ")} into the category.`);
      for (const f of setup?.failed ?? []) log(`[${entry.name}] Discord: could not set up ${f.name}: ${f.error}`);
      log(`[${entry.name}] Discord bot ready${options.chat.client.botName?.() ? ` as ${options.chat.client.botName()}` : ""}.`);
    }
    if (supervisor) {
      supervisor.on({ alert: (t) => log(`[${entry.name}] ${options.chat ? t : plainTimestamps(t)}`), state: (s) => log(`[${entry.name}] state: ${s}`) });
      // Without Discord the terminal is the only place to see the orchestrator talk.
      if (!options.chat) supervisor.on({ text: (t) => log(`[${entry.name}] orchestrator: ${t}`) });
      await supervisor.start();
    }
    let sync: (() => Promise<void>) | undefined;
    if (config.github?.dryRun) {
      log(`[${entry.name}] GitHub sync is in dry-run mode (github.dryRun): preview it with orchid issues sync, then set it to false.`);
    } else if (config.github && !options.issues && !projectForge(entry.root, config)) {
      log(`[${entry.name}] Issue sync is off: ${forgeProblem(entry.root, config)}.`);
    } else if (config.github) {
      const source = options.issues ? options.issues(config.github.repo) : projectForge(entry.root, config)!.issues();
      let lastSkipped = "";
      let busy = false;
      sync = async () => {
        if (busy) return;
        busy = true;
        try {
          // Re-read the config and roadmap each pass, so edits apply without a restart.
          const cfg = loadConfig(project.paths.root);
          const r = await syncGitHub(project.ledger, cfg, source, recordOptions(project.paths.root, cfg, options.board));
          // A step that keeps failing (no project scope, say) is logged once, not every pass.
          const skipped = r.skipped.join("\n");
          const changed = r.added.length + r.dropped.length + r.promoted.length + r.closed.length + r.created.length + r.closedIssues.length + r.reopened.length + r.milestones.length + r.epics.length + r.prLinks.length;
          if (changed || skipped !== lastSkipped) log(`[${entry.name}] ${formatRecordResult(r)}`);
          lastSkipped = skipped;
        } catch (err) {
          log(`[${entry.name}] GitHub sync failed: ${(err as Error).message}`);
        } finally {
          busy = false;
        }
      };
      const timer = setInterval(() => void sync!(), (config.github.syncMinutes ?? 5) * 60_000);
      timer.unref?.();
      timers.push(timer);
      void sync();
    }
    running.push({ entry, project, supervisor, bot, syncIssues: sync });
    log(`[${entry.name}] ${supervisor ? "supervising" : "watching"} ${project.paths.root}`);
  }

  // Live updates: announce what the last update did, and restart for a requested one at a task boundary.
  const env = options.env ?? process.env;
  let restarting = false;
  const alertAll = (text: string) => {
    for (const r of running) {
      log(`[${r.entry.name}] ${text}`);
      r.project.ledger.logEvent("orchid.update", { text }, "supervisor");
    }
    void Promise.all(running.map((r) => r.bot?.alert(text))).catch(() => undefined);
  };
  const checkUpdate = async () => {
    const state = readUpdateState(env);
    if (!state || restarting) return;
    if (!state.announced && ["applied", "rolled-back", "failed"].includes(state.status)) {
      writeUpdateState({ ...state, announced: true }, env);
      alertAll(
        state.status === "applied"
          ? `Orchid updated to ${state.to.slice(0, 7)} (from ${state.from.slice(0, 7)}).`
          : `The Orchid update to ${state.to.slice(0, 7)} failed and ${state.status === "rolled-back" ? `was rolled back to ${state.from.slice(0, 7)}` : "could not be rolled back; check the terminal"}: ${state.error ?? "unknown error"}`,
      );
      return;
    }
    if (state.status !== "requested" || state.pluginOnly) return;
    const waiting = running.flatMap((r) => {
      const b = r.supervisor?.atRestartBoundary() ?? { ok: true };
      return b.ok ? [] : [`${r.entry.name}: ${b.reason}`];
    });
    if (waiting.length) {
      if (!state.announced) {
        writeUpdateState({ ...state, announced: true }, env);
        alertAll(`An Orchid update (${state.to.slice(0, 7)}) is waiting for a task boundary: ${waiting.join("; ")}.`);
      }
      return;
    }
    if (!options.onRestart) {
      if (!state.announced) {
        writeUpdateState({ ...state, announced: true }, env);
        alertAll("An Orchid update is ready. This Orchid was started without its keeper, so stop it and run `orchid update` then `orchid supervise`.");
      }
      return;
    }
    restarting = true;
    alertAll(`Restarting onto Orchid ${state.to.slice(0, 7)}: checkpointing the orchestrator first.`);
    for (const r of running) await r.supervisor?.checkpointForRestart();
    writeUpdateState({ ...state, status: "ready", projects: running.map((r) => r.project.paths.root), announced: false }, env);
    options.onRestart();
  };
  const updateTimer = setInterval(() => void checkUpdate().catch((err) => log(`update check failed: ${(err as Error).message}`)), options.updateCheckMs ?? 30_000);
  updateTimer.unref?.();
  timers.push(updateTimer);
  void checkUpdate();

  // The weekly health sweep: files maintenance candidates and posts the ranking poll.
  const sweep = (now = Date.now()) => {
    for (const r of running) {
      try {
        const cfg = loadConfig(r.project.paths.root);
        if (!sweepDue(r.project.ledger, cfg, now)) continue;
        log(`[${r.entry.name}] Weekly health sweep: ${formatSweep(runSweep(r.project.ledger, cfg, r.project.paths.root, { now })).replace(/\n/g, " ")}`);
      } catch (err) {
        log(`[${r.entry.name}] health sweep failed: ${(err as Error).message}`);
      }
    }
  };
  // Milestone releases: a confirm question when a milestone finishes; a release only once approved.
  const releases = async (now = new Date()) => {
    const shell = options.shell ?? realShell;
    for (const r of running) {
      try {
        const cfg = loadConfig(r.project.paths.root);
        const root = r.project.paths.root;
        for (const p of proposeReleases({ ledger: r.project.ledger, config: cfg.release, root, shell, now })) {
          log(`[${r.entry.name}] Milestone "${p.milestone}" is complete; asked whether to release ${cfg.release.tagPrefix}${p.version} (question #${p.question}).`);
        }
        for (const p of approvedProposals(r.project.ledger)) {
          const repo = cfg.github?.repo;
          try {
            const result = await runRelease({
              root,
              config: cfg.release,
              shell,
              now,
              repo,
              compare: projectForge(root, cfg)?.compareUrl,
              publisher: options.releases ? (repo ? options.releases(repo) : undefined) : projectForge(root, cfg)?.releases(),
              docs: () => checkDocs(root, cfg.docs).filter((f) => f.check === "stale" || f.check === "reference").map((f) => ({ file: f.file, message: f.message })),
              ...releaseGates(root, cfg, () => {
                const forge = options.forge?.(root) ?? requireForge(root, cfg);
                return { pulls: forge.pulls(), ci: forge.ci() };
              }),
              ledger: r.project.ledger,
              milestone: p.milestone,
            });
            const text = result.released
              ? `Released ${result.plan.tag} for milestone "${p.milestone}". ${result.url ?? ""}`.trim()
              : result.pr
                ? `Milestone "${p.milestone}": ${result.steps.at(-1) ?? ""}`
                : `Release for milestone "${p.milestone}" did not finish: ${result.steps.at(-1) ?? ""}`;
            settleProposal(r.project.ledger, p.milestone, result.released ? "released" : result.pr ? "pending" : result.plan.version === "none" ? "nothing" : "failed", text);
            log(`[${r.entry.name}] ${text}`);
            void r.bot?.alert(text);
          } catch (err) {
            const text = `Release for milestone "${p.milestone}" stopped: ${(err as Error).message}`;
            settleProposal(r.project.ledger, p.milestone, "failed", text);
            log(`[${r.entry.name}] ${text}`);
            void r.bot?.alert(text);
          }
        }
      } catch (err) {
        log(`[${r.entry.name}] release proposals failed: ${(err as Error).message}`);
      }
    }
  };
  // Each project's claim on the account's shared slots, kept fresh so a project with open
  // streams is not mistaken for a stopped one (claims expire after 15 minutes).
  const claims = () => {
    const account = accountFromEnv(options.env ?? process.env);
    if (!account) return;
    for (const r of running) {
      try {
        reportClaim(r.project.ledger, loadConfig(r.project.paths.root), r.project.paths.root, account);
      } catch (err) {
        log(`[${r.entry.name}] account claim failed: ${(err as Error).message}`);
      }
    }
  };
  claims();
  const claimTimer = setInterval(claims, 5 * 60_000);
  claimTimer.unref?.();
  timers.push(claimTimer);
  // New Orchid releases: a confirm question, never an automatic update.
  const offerUpdates = (now = Date.now()) => {
    const first = running[0];
    if (!first) return;
    const shell = options.shell ?? realShell;
    const root = options.orchidRoot ?? orchidRoot();
    try {
      const check = checkForUpdate(shell, root, env, now);
      const q = offerUpdate(first.project.ledger, check);
      if (q) log(`[${first.entry.name}] Orchid ${check.latest} is available; asked whether to update (question #${q}).`);
      const tag = approvedUpdate(first.project.ledger);
      if (!tag) return;
      const plan = planInstallUpdate(shell, root, tag);
      if (plan.upToDate) return;
      writeUpdateState(
        { kind: plan.kind, from: plan.from, to: plan.to, allowMigration: true, pluginOnly: plan.pluginOnly, requestedAt: new Date(now).toISOString(), status: "requested", announced: false },
        env,
      );
      alertAll(`Updating Orchid to ${tag} at the next task boundary, as approved.`);
      void checkUpdate();
    } catch (err) {
      log(`Orchid update check failed: ${(err as Error).message}`);
    }
  };
  // Scheduled jobs: the owner's plain-English times. Jobs that use Claude check usage first.
  const usageView = (r: RunningProject, cfg: ReturnType<typeof loadConfig>, now: number): UsageView => {
    const b = usageBudget(r.project.ledger, cfg, now, accountFromEnv(env));
    // Reset and stale readings say nothing about what a job would cost now.
    const readings = usageReadings(r.project.ledger).filter((x) => (!x.resetsAt || x.resetsAt > now) && !staleReading(x, cfg.usage, now));
    const windows = readings.flatMap((x) => (typeof x.utilization === "number" && x.resetsAt && x.window && WINDOW_MS[x.window] ? [{ window: x.window, used: x.utilization, resetsAt: x.resetsAt, length: WINDOW_MS[x.window]! }] : []));
    const top = [...windows].sort((a, c) => c.used - a.used)[0];
    return { level: b.level, reason: b.reason, used: top?.used, resetsAt: top?.resetsAt, windows };
  };
  const schedules = (now = Date.now()) => {
    for (const r of running) {
      try {
        const cfg = loadConfig(r.project.paths.root);
        const result = tick(r.project.ledger, now, () => usageView(r, cfg, now), cfg.timeZone);
        const view = usageView(r, cfg, now);
        const { ratio } = weekPerSession(r.project.ledger);
        for (const a of warnAhead(r.project.ledger, now, view.windows ?? [], cfg.usage.hardLimit, cfg.timeZone, ratio)) {
          log(`[${r.entry.name}] Scheduled job ${a.risk.schedule.id} may not have the usage to run (the ${a.risk.window} limit); asked what to do (question #${a.question}).`);
        }
        for (const x of recordJobUsage(r.project.ledger, now, view.windows ?? [], ratio)) {
          const up = SIZES.indexOf(x.to) > SIZES.indexOf(x.from ?? "medium");
          const text = `Scheduled job "${x.schedule.id}" is now ${x.to} (was ${x.from}): ${up ? "its last run used more than that size" : "its last five runs all used less"}.`;
          log(`[${r.entry.name}] ${text}`);
          void r.bot?.alert(text);
        }
        for (const a of result.asked) log(`[${r.entry.name}] Scheduled job ${a.schedule.id}: usage is tight, asked whether to run it (question #${a.question}).`);
        for (const s of result.skipped) log(`[${r.entry.name}] Scheduled job ${s.id} skipped, as the owner chose.`);
        for (const s of result.deferred) log(`[${r.entry.name}] Scheduled job ${s.id} waits for the usage reset.`);
        for (const s of result.run) {
          if (s.what === "sweep") log(`[${r.entry.name}] Scheduled sweep: ${formatSweep(runSweep(r.project.ledger, cfg, r.project.paths.root, { now })).replace(/\n/g, " ")}`);
          else if (s.what === "summary") {
            const text = takeSummary(r.project.ledger, now);
            log(`[${r.entry.name}] ${text.replace(/\n/g, " ")}`);
            void r.bot?.alert(text);
          } else if (r.supervisor) {
            r.supervisor.sendFromHuman(`[Scheduled job "${s.id}", set by ${s.by} to run ${s.when}] ${s.what}`);
            log(`[${r.entry.name}] Scheduled job ${s.id} sent to the orchestrator.`);
          } else log(`[${r.entry.name}] Scheduled job ${s.id} is due, but this project has no orchestrator running.`);
        }
      } catch (err) {
        log(`[${r.entry.name}] scheduled jobs failed: ${(err as Error).message}`);
      }
    }
  };
  // What the owner approved on Discord: archive moves, new skills, decision merges. Nothing is deleted.
  const approvals = (now = new Date()) => {
    for (const r of running) {
      try {
        const cfg = loadConfig(r.project.paths.root);
        const root = r.project.paths.root;
        for (const a of applyApproved(r.project.ledger, root, { after: (x) => afterRetire(r.project.ledger, root, x) }, now)) log(`[${r.entry.name}] Archived ${a.paths.join(", ") || a.kind} to ${a.archived_to ?? ".archive"}, as approved.`);
        for (const p of applyProposals(r.project.ledger, root, now)) log(`[${r.entry.name}] Skill ${p.extends ?? p.name} ${p.extends ? "updated" : "added"}, as approved.`);
        for (const m of applyMerges(r.project.ledger, root, cfg.docs, now)) log(`[${r.entry.name}] Decisions ${m.supersedes.join(", ")} merged into ${m.file}, as approved.`);
        const last = r.project.ledger.getSetting("skills.retire.checked");
        if (!last || now.getTime() - Date.parse(last) >= 86_400_000) {
          r.project.ledger.setSetting("skills.retire.checked", now.toISOString());
          const report = listSkills({ root, home: env.HOME, required: cfg.requiredPlugins });
          for (const n of suggestRetirements(r.project.ledger, root, report, cfg.skills.retireAfterDays, now)) log(`[${r.entry.name}] ${n} has not been used in ${cfg.skills.retireAfterDays} days; asked whether to retire it.`);
        }
      } catch (err) {
        log(`[${r.entry.name}] approvals failed: ${(err as Error).message}`);
      }
    }
  };
  // Orchid lands its own work: finished streams' PRs merge once checks are green and review is clean.
  let landing = false;
  const land = async () => {
    if (landing) return;
    landing = true;
    try {
      for (const r of running) {
        try {
          const cfg = loadConfig(r.project.paths.root);
          const root = r.project.paths.root;
          const forge = options.forge ? options.forge(root) : projectForge(root, cfg);
          if (!forge) continue;
          const reports = await landReady({ ledger: r.project.ledger, root, orchidDir: r.project.paths.dir, config: cfg, pulls: forge.pulls(), ci: forge.ci() });
          for (const x of reports) log(`[${r.entry.name}] ${x.action === "waiting" ? `${x.stream} waits to merge: ` : ""}${x.lines.join(" ")}`);
          // Releases waiting on their PR (issue #55): merged when green, then tagged and published.
          const repo = cfg.github?.repo;
          const publisher = options.releases ? (repo ? options.releases(repo) : undefined) : projectForge(root, cfg)?.releases();
          for (const line of await completeReleases({ ledger: r.project.ledger, root, shell: options.shell ?? realShell, config: cfg, pulls: forge.pulls(), ci: forge.ci(), publisher })) {
            log(`[${r.entry.name}] ${line}`);
            void r.bot?.alert(line);
          }
        } catch (err) {
          log(`[${r.entry.name}] landing pass failed: ${(err as Error).message}`);
        }
      }
    } finally {
      landing = false;
    }
  };
  const landTimer = setInterval(() => void land(), 5 * 60_000);
  landTimer.unref?.();
  timers.push(landTimer);

  // Branch upkeep, once a day where branches.cleanup is on.
  const tidy = async (now = Date.now()) => {
    for (const r of running) {
      try {
        const cfg = loadConfig(r.project.paths.root);
        if (!cfg.branches.cleanup) continue;
        const last = r.project.ledger.getSetting("branches.tidied");
        if (last && now - Date.parse(last) < 86_400_000) continue;
        r.project.ledger.setSetting("branches.tidied", new Date(now).toISOString());
        const root = r.project.paths.root;
        const owned = orchidBranches(r.project.ledger);
        const forge = options.forge ? options.forge(root) : projectForge(root, cfg);
        const openPr = forge ? await openPrBranches(forge.pulls(), owned.keys()) : undefined;
        const report = tidyBranches({ root, remote: remoteOf(cfg), base: baseOf(cfg) }, { days: cfg.branches.archiveAfterDays, owned, openPr, keep: liveBranches(r.project.ledger), now, record: ledgerRecorder(r.project.ledger) });
        if (report.done.length || report.left.length) {
          r.project.ledger.logEvent("branches.tidied", { done: report.done, left: report.left }, "supervisor");
          log(`[${r.entry.name}] Branches: ${[...report.done, ...report.left].join("; ")}.`);
        }
      } catch (err) {
        log(`[${r.entry.name}] branch tidy failed: ${(err as Error).message}`);
      }
    }
  };

  const scheduleTimer = setInterval(() => {
    schedules();
    approvals();
  }, 60_000);
  scheduleTimer.unref?.();
  timers.push(scheduleTimer);

  if (options.checkUpdates) offerUpdates();
  const sweepTimer = setInterval(() => {
    if (options.checkUpdates) offerUpdates();
    sweep();
    void tidy();
    void releases();
  }, 3_600_000);
  sweepTimer.unref?.();
  timers.push(sweepTimer);

  return {
    projects: running,
    checkUpdate,
    sweep,
    releases,
    offerUpdates,
    schedules,
    approvals,
    land,
    tidyBranches: tidy,
    async stop() {
      for (const t of timers) clearInterval(t);
      for (const r of running) {
        await r.supervisor?.stop();
        await r.bot?.stop();
        r.project.close();
      }
      if (multi) await options.chat?.client.disconnect();
    },
  };
}

/**
 * An owner action pressed in Discord: the orchid CLI, in this process, as the owner. Without an
 * agent's role or session in the environment, its owner-only checks (--force, promote, release)
 * let it through, as they do for the owner's own terminal.
 */
export async function runAsOwner(root: string, argv: string[]): Promise<{ code: number; output: string }> {
  const { runCli } = await import("./cli/app.js");
  const env: NodeJS.ProcessEnv = { ...process.env, ORCHID_ACTOR: "owner (Discord)" };
  for (const k of ["ORCHID_ROLE", "ORCHID_TASK_ID", "ORCHID_SESSION_ID", "ORCHID_JOB_HELD"]) delete env[k];
  const lines: string[] = [];
  try {
    const code = await runCli(argv, { cwd: root, env, out: (l) => lines.push(l), err: (l) => lines.push(l) });
    return { code, output: lines.join("\n") };
  } catch (err) {
    return { code: 1, output: [...lines, (err as Error).message].join("\n") };
  }
}
