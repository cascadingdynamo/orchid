import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadConfig } from "./config.js";
import type { ChatClient } from "./discord/chat.js";
import { ControlBot, DEFAULT_CHANNELS, setupChannels, type ChannelNames } from "./discord/control.js";
import type { PushNotifier } from "./discord/notify.js";
import { mainRepoRoot } from "./git/worktrees.js";
import { Project, projectPaths } from "./ledger/project.js";
import { PidSessionProbe } from "./ledger/reconcile.js";
import type { SessionRunner } from "./supervisor/session.js";
import { plainTimestamps, Supervisor } from "./supervisor/supervisor.js";
import { GhIssueSource, type IssueSource } from "./github/issues.js";
import { formatRecordResult, recordOptions, syncGitHub, type ProjectBoard } from "./github/record.js";

export interface ProjectEntry {
  name: string;
  root: string;
  /** Channel names for this project. With several projects each needs its own. */
  channels?: Partial<ChannelNames>;
  /** Run the orchestrator. False mirrors the ledger to Discord only. */
  supervise?: boolean;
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
      // Create any missing channels here, with the environment the owner started Orchid with, so
      // no separate `orchid discord setup` (which an agent cannot run without the token) is needed.
      const names = { ...DEFAULT_CHANNELS, ...(entry.channels ?? (multi ? prefixedChannels(entry.name) : {})) };
      try {
        await options.chat.client.connect();
        const setup = await setupChannels(options.chat.client, names);
        if (setup.created.length) log(`[${entry.name}] Discord: created ${setup.created.join(", ")}.`);
        for (const f of setup.failed) log(`[${entry.name}] Discord: could not set up ${f.name}: ${f.error}`);
      } catch (err) {
        log(`[${entry.name}] Discord channel setup failed: ${(err as Error).message}`);
      }
      bot = new ControlBot(options.chat.client, {
        ownerId: options.chat.ownerId,
        project,
        supervisor,
        notifier: options.notifier,
        channels: entry.channels ?? (multi ? prefixedChannels(entry.name) : undefined),
        label: multi ? entry.name : undefined,
        pollMs: options.pollMs,
        shared: multi ? { registerCommands: i === 0 } : undefined,
      });
      await bot.start();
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
    } else if (config.github) {
      const source = (options.issues ?? ((repo: string) => new GhIssueSource(repo)))(config.github.repo);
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

  return {
    projects: running,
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
