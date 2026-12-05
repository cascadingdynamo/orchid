import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "../db/sqlite.js";
import type { ChatClient, SlashCommand } from "./chat.js";

/**
 * Several projects on one Discord server, each run by its own `orchid supervise` and sharing one
 * bot token (issue #22). Every daemon gets every event, and each project's channels have the same
 * names in its own category, so names cannot tell projects apart. This machine-wide record (in the
 * account database, next to the job queue) says which project claimed which channel and category,
 * so a project never adopts or moves another's channel and only the owner of a channel answers
 * what happens in it. It also carries each project's status line for the one shared bot presence.
 */

/** A project that has not reported for this long has stopped: it drops out of the presence and the outside-command pick. */
export const LIVE_MS = 2 * 60_000;
/** How often a project re-reports an unchanged status, as its heartbeat. */
const HEARTBEAT_MS = 30_000;
/** The same slash commands are registered again after this long, in case they were removed in Discord. */
const COMMANDS_FRESH_MS = 24 * 60 * 60_000;
/** Discord's limit for a custom status. */
export const MAX_PRESENCE = 128;

export const OUTSIDE_REPLY = "Use this in a project's channels.";

export interface LiveProject {
  project: string;
  label: string;
  /** The project's category id, or its inbox id without a category: the deterministic pick for outside commands. */
  anchor: string;
  status: string;
}

/** The machine-wide record of Discord claims and statuses. One per account database file. */
export class DiscordProjects {
  readonly db: Database;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS discord_claims (guild TEXT NOT NULL, channel TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY (guild, channel));
      CREATE TABLE IF NOT EXISTS discord_projects (guild TEXT NOT NULL, project TEXT NOT NULL, label TEXT NOT NULL, anchor TEXT NOT NULL, status TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (guild, project));
      CREATE TABLE IF NOT EXISTS discord_commands (guild TEXT PRIMARY KEY, hash TEXT NOT NULL, updated INTEGER NOT NULL);
    `);
  }

  /** Ids other projects on this server claimed. */
  claimedByOthers(guild: string, project: string): Set<string> {
    const rows = this.db.prepare("SELECT channel FROM discord_claims WHERE guild = ? AND project != ?").all(guild, project) as { channel: string }[];
    return new Set(rows.map((r) => r.channel));
  }

  /** The project that claimed an id, if any. */
  ownerOf(guild: string, channel: string): string | undefined {
    return (this.db.prepare("SELECT project FROM discord_claims WHERE guild = ? AND channel = ?").get(guild, channel) as { project: string } | undefined)?.project;
  }

  /**
   * Claim `ids` for `project`, and release its claims on ids it no longer uses (a deleted channel
   * made again). An id another project claimed first stays theirs. Returns the ids now this project's.
   */
  claim(guild: string, project: string, ids: string[]): string[] {
    const tx = this.db.transaction(() => {
      const insert = this.db.prepare("INSERT OR IGNORE INTO discord_claims (guild, channel, project) VALUES (?, ?, ?)");
      for (const id of ids) insert.run(guild, id, project);
      const mine = (this.db.prepare("SELECT channel FROM discord_claims WHERE guild = ? AND project = ?").all(guild, project) as { channel: string }[]).map((r) => r.channel);
      const keep = new Set(ids);
      const drop = this.db.prepare("DELETE FROM discord_claims WHERE guild = ? AND channel = ? AND project = ?");
      for (const id of mine) if (!keep.has(id)) drop.run(guild, id, project);
      return mine.filter((id) => keep.has(id));
    });
    return tx.immediate();
  }

  report(guild: string, p: Omit<LiveProject, "status"> & { status: string }, now = Date.now()): void {
    this.db
      .prepare(
        "INSERT INTO discord_projects (guild, project, label, anchor, status, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(guild, project) DO UPDATE SET label = excluded.label, anchor = excluded.anchor, status = excluded.status, updated = excluded.updated",
      )
      .run(guild, p.project, p.label, p.anchor, p.status, now);
  }

  /** The project stopped: it leaves the presence and the pick at once (its claims stay). */
  leave(guild: string, project: string): void {
    this.db.prepare("UPDATE discord_projects SET updated = 0 WHERE guild = ? AND project = ?").run(guild, project);
  }

  live(guild: string, now = Date.now()): LiveProject[] {
    return this.db.prepare("SELECT project, label, anchor, status FROM discord_projects WHERE guild = ? AND updated >= ? ORDER BY label, project").all(guild, now - LIVE_MS) as LiveProject[];
  }

  /** Whether these commands still need registering on this server (another daemon may have just done it). */
  commandsDue(guild: string, commands: SlashCommand[], now = Date.now()): boolean {
    const row = this.db.prepare("SELECT hash, updated FROM discord_commands WHERE guild = ?").get(guild) as { hash: string; updated: number } | undefined;
    return !row || row.hash !== commandsHash(commands) || now - row.updated > COMMANDS_FRESH_MS;
  }

  commandsRegistered(guild: string, commands: SlashCommand[], now = Date.now()): void {
    this.db
      .prepare("INSERT INTO discord_commands (guild, hash, updated) VALUES (?, ?, ?) ON CONFLICT(guild) DO UPDATE SET hash = excluded.hash, updated = excluded.updated")
      .run(guild, commandsHash(commands), now);
  }

  close(): void {
    this.db.close();
  }
}

function commandsHash(commands: SlashCommand[]): string {
  return createHash("sha256").update(JSON.stringify(commands)).digest("hex");
}

/** Snowflakes compare as numbers; longer is larger. */
function snowflakeOrder(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The bot presence for every live project: one project keeps its own line ("2 waiting on you"),
 * several are joined by name ("kinetic: 2 waiting · orchid: idle"). Every daemon builds the same
 * text from the same record, so two daemons never flap it back and forth.
 */
export function combinedPresence(projects: LiveProject[]): string {
  if (projects.length === 1) return projects[0]!.status.slice(0, MAX_PRESENCE);
  const short = (s: string) => s.replace(/ waiting on you$/, " waiting");
  const text = projects.map((p) => `${p.label}: ${short(p.status)}`).join(" · ");
  return text.length <= MAX_PRESENCE ? text : `${text.slice(0, MAX_PRESENCE - 1)}…`;
}

export type Route = "mine" | "other" | "outside";

/** How far up from an event's channel to look: a thread, its channel, the channel's category. */
const MAX_DEPTH = 3;
/** Where a channel sits rarely changes; a short cache keeps each event to a lookup or two. */
const ROUTE_CACHE_MS = 60_000;

/** One project's view of the record: what it claims, and whether an event is its own. */
export class ProjectScope {
  readonly guild: string;
  private anchor = "";
  private lastStatus?: string;
  private lastReport = 0;
  private readonly routes = new Map<string, { route: Route; at: number }>();

  constructor(
    readonly registry: DiscordProjects,
    private readonly client: Pick<ChatClient, "channelInfo" | "serverId">,
    readonly project: string,
    readonly label: string,
    private readonly now: () => number = Date.now,
  ) {
    this.guild = client.serverId?.() ?? "default";
  }

  others(): Set<string> {
    return this.registry.claimedByOthers(this.guild, this.project);
  }

  /** Claim the project's category and channels, and say it is running. */
  claim(ids: { category?: string; inbox?: string; orchestrator?: string; alerts?: string; activity?: string; tasks?: string }): void {
    const list = [ids.category, ids.inbox, ids.orchestrator, ids.alerts, ids.activity, ids.tasks].filter((x): x is string => Boolean(x));
    this.registry.claim(this.guild, this.project, list);
    this.anchor = ids.category ?? ids.inbox ?? this.project;
    this.routes.clear();
    this.report(this.lastStatus ?? "starting", true);
  }

  /**
   * Whose an event is: "mine" when the channel, its parent or its category is this project's,
   * "other" when another project's, "outside" when no project claimed any of them.
   */
  async route(channelId: string): Promise<Route> {
    if (!channelId) return "outside";
    const cached = this.routes.get(channelId);
    if (cached && this.now() - cached.at < ROUTE_CACHE_MS) return cached.route;
    let route: Route = "outside";
    let id: string | undefined = channelId;
    for (let depth = 0; id && depth < MAX_DEPTH; depth++) {
      const owner = this.registry.ownerOf(this.guild, id);
      if (owner) {
        route = owner === this.project ? "mine" : "other";
        break;
      }
      try {
        id = (await this.client.channelInfo?.(id))?.parentId;
      } catch {
        id = undefined;
      }
    }
    this.routes.set(channelId, { route, at: this.now() });
    return route;
  }

  /** Projects running on this server now. */
  liveProjects(): LiveProject[] {
    return this.registry.live(this.guild, this.now());
  }

  /** Exactly one running project answers commands used outside every project: the lowest category id. */
  answersOutside(): boolean {
    const live = this.liveProjects();
    if (!live.some((p) => p.project === this.project)) return false;
    const first = [...live].sort((a, b) => snowflakeOrder(a.anchor, b.anchor) || a.project.localeCompare(b.project))[0];
    return first?.project === this.project;
  }

  /** Record this project's status line (on change, and as a heartbeat) and return the bot's presence for all. */
  presence(status: string): string {
    this.report(status);
    return combinedPresence(this.liveProjects());
  }

  private report(status: string, force = false): void {
    const now = this.now();
    if (!force && status === this.lastStatus && now - this.lastReport < HEARTBEAT_MS) return;
    this.lastStatus = status;
    this.lastReport = now;
    this.registry.report(this.guild, { project: this.project, label: this.label, anchor: this.anchor || this.project, status }, now);
  }

  commandsDue(commands: SlashCommand[]): boolean {
    return this.registry.commandsDue(this.guild, commands, this.now());
  }

  commandsRegistered(commands: SlashCommand[]): void {
    this.registry.commandsRegistered(this.guild, commands, this.now());
  }

  leave(): void {
    this.registry.leave(this.guild, this.project);
  }
}

/** Inbound events a client delivers, each with the channel it came from. */
const EVENT_METHODS = ["onMessage", "onMessageEdit", "onButton", "onSelect", "onFormSubmit", "onPollVote", "onReaction"] as const;

/**
 * The client as one project sees it: every inbound event from a channel that is not this
 * project's is dropped before any handler runs, so the project that owns the channel is the only
 * one that acts or answers. Slash commands are left to the caller, which also answers commands
 * used outside every project. The adapter is told the scope too, so it never acknowledges an
 * interaction no project here will answer (Discord takes one acknowledgement per interaction).
 */
export function scopedClient(client: ChatClient, scope: Pick<ProjectScope, "route">): ChatClient {
  const accepts = async (channelId: string | undefined) => channelId !== undefined && (await scope.route(channelId)) === "mine";
  client.addScope?.(accepts);
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      if (!(EVENT_METHODS as readonly (string | symbol)[]).includes(prop)) return value.bind(target);
      return (handler: (event: { channelId?: string }) => unknown) =>
        (value as (h: unknown) => void).call(target, async (event: { channelId?: string }) => {
          if (await accepts(event.channelId)) return handler(event);
        });
    },
  });
}
