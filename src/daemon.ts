import { forgeProblem, projectForge } from "./forge/forge.js";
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

/** Default channel names for project `name` when several projects share a server. */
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
   * Called once an update is ready to apply: every orchestrator has checkpointed and stopped.
   * `orchid supervise` exits with RESTART_CODE so its keeper applies the update. Without it, the
   * daemon only says that a restart is due.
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
          const changed = r.added.length + r.promoted.length + r.closed.length + r.created.length + r.closedIssues.length + r.reopened.length + r.milestones.length + r.epics.length + r.prLinks.length;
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
            });
            const text = result.released ? `Released ${result.plan.tag} for milestone "${p.milestone}". ${result.url ?? ""}`.trim() : `Release for milestone "${p.milestone}" did not finish: ${result.steps.at(-1) ?? ""}`;
            settleProposal(r.project.ledger, p.milestone, result.released ? "released" : result.plan.version === "none" ? "nothing" : "failed", text);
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
  if (options.checkUpdates) offerUpdates();
  const sweepTimer = setInterval(() => {
    if (options.checkUpdates) offerUpdates();
    sweep();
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
