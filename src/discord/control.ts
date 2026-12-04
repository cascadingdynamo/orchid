import type { Agent, LedgerEvent, Question, Task } from "../ledger/ledger.js";
import type { Project } from "../ledger/project.js";
import { TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import type { SupervisorListener, SupervisorState } from "../supervisor/supervisor.js";
import { splitMessage, type Button, type ChatClient, type Forum, type SlashCommand } from "./chat.js";
import { isFromOwner } from "./hello.js";
import type { PushNotifier } from "./notify.js";

/** What the bot needs from the supervisor. Optional: without one the bot only mirrors the ledger. */
export interface SupervisorControl {
  readonly state: SupervisorState;
  status(): {
    state: SupervisorState;
    context: { fraction: number } | null;
    compactions: number;
    queuedMessages: number;
    limit?: { resumeAt: string; window: string | null; pausedTasks: string[] } | null;
  };
  on(listener: SupervisorListener): void;
  sendFromHuman(text: string): void;
  requestClear(): void;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

export interface ChannelNames {
  inbox: string;
  orchestrator: string;
  alerts: string;
  activity: string;
  /** Forum channel for tasks. */
  tasks: string;
}

export const DEFAULT_CHANNELS: ChannelNames = {
  inbox: "inbox",
  orchestrator: "orchestrator",
  alerts: "alerts",
  activity: "activity",
  tasks: "tasks",
};

export interface ControlBotOptions {
  ownerId: string;
  project: Project;
  supervisor?: SupervisorControl;
  notifier?: PushNotifier;
  channels?: Partial<ChannelNames>;
  /** Project name shown in messages; useful with several projects. */
  label?: string;
  /** How often to look for new ledger events. 0 turns polling off (tests call `sync()`). */
  pollMs?: number;
  /**
   * Several projects can share one Discord client, each with its own channels.
   * Then only one bot registers the slash commands, and every bot answers only
   * commands and buttons used in its own channels.
   */
  shared?: { registerCommands: boolean };
}

export const COMMANDS: SlashCommand[] = [
  { name: "status", description: "Orchestrator state, context use, agents and open questions" },
  { name: "agents", description: "List active agents" },
  { name: "pause", description: "Pause the orchestrator" },
  { name: "resume", description: "Resume the orchestrator" },
  { name: "clear", description: "Checkpoint and clear the orchestrator at the next turn boundary" },
  {
    name: "answer",
    description: "Answer an open question",
    options: [
      { name: "id", description: "Question number", type: "integer", required: true },
      { name: "text", description: "Your answer", type: "string", required: true },
    ],
  },
];

const FORUM_TAGS = ["running", "blocked", "done"] as const;
const TASK_TAG: Record<string, (typeof FORUM_TAGS)[number] | undefined> = {
  running: "running",
  verifying: "running",
  paused: "blocked",
  blocked: "blocked",
  done: "done",
  dropped: "done",
};

type Channel = keyof Omit<ChannelNames, "tasks">;
const URGENT: ReadonlySet<Channel> = new Set(["inbox", "alerts"]);

/**
 * Phase 5: Discord as the whole remote interface. Mirrors the ledger into channels
 * and the tasks forum, puts questions in #inbox with buttons, runs slash commands,
 * and relays #orchestrator chat to and from the supervisor.
 */
export class ControlBot {
  private readonly ids = {} as Record<Channel, string>;
  private forum?: Forum;
  private timer?: NodeJS.Timeout;
  private syncing = false;
  private readonly names: ChannelNames;

  constructor(
    private readonly client: ChatClient,
    private readonly options: ControlBotOptions,
  ) {
    if (!options.ownerId) throw new Error("ownerId is required");
    this.names = { ...DEFAULT_CHANNELS, ...options.channels };
  }

  private get ledger() {
    return this.options.project.ledger;
  }

  async start(): Promise<void> {
    await this.client.connect();
    for (const key of ["inbox", "orchestrator", "alerts", "activity"] as Channel[]) {
      this.ids[key] = await this.client.resolveChannel(this.names[key]);
    }
    try {
      this.forum = await this.client.resolveForum(this.names.tasks, [...FORUM_TAGS]);
    } catch (err) {
      await this.post("alerts", `No forum channel named ${this.names.tasks} (${(err as Error).message}). Task posts are off.`);
    }
    if (this.options.shared?.registerCommands ?? true) await this.client.registerCommands(COMMANDS);

    this.client.onMessage(async (m) => {
      if (m.channelId !== this.ids.orchestrator || !isFromOwner(m, this.options.ownerId)) return;
      const text = m.content.trim();
      if (!text) return;
      if (!this.options.supervisor) {
        await this.post("orchestrator", "No supervisor is running, so there is no orchestrator to talk to.");
        return;
      }
      this.options.supervisor.sendFromHuman(text);
    });
    this.client.onButton((press) => {
      if (this.options.shared && press.channelId !== this.ids.inbox) return;
      return this.onButton(press.customId, press.userId, press.reply);
    });
    this.client.onCommand((c) => {
      if (this.options.shared && !Object.values(this.ids).includes(c.channelId)) return;
      return this.onCommand(c.name, c.userId, c.options, c.reply);
    });

    this.options.supervisor?.on({
      text: (t) => void this.post("orchestrator", t),
      alert: (t) => void this.post("alerts", t),
      cleared: (c) =>
        void this.post(
          "alerts",
          `Context reset (${c.reason.replace("_", " ")}). Checkpoint: ${c.checkpoint === "agent" ? "written by the orchestrator" : "automatic"}. The fresh orchestrator is running.`,
        ),
    });

    if (this.ledger.getSetting("discord.lastEvent") === undefined) {
      // First run: start from now, but still post questions that are already open.
      this.ledger.setSetting("discord.lastEvent", String(this.ledger.lastEventId()));
    }
    await this.post("inbox", `Orchid is online${this.label}. /status for a summary.`, false);
    await this.sync();
    const poll = this.options.pollMs ?? 2000;
    if (poll > 0) this.timer = setInterval(() => void this.sync(), poll);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    // A shared client belongs to the daemon, which disconnects it once.
    if (!this.options.shared) await this.client.disconnect();
  }

  private get label(): string {
    return this.options.label ? ` for ${this.options.label}` : "";
  }

  /**
   * Send to a channel. When Discord fails, urgent channels fall back to the push
   * notifier so nothing that needs you is lost silently.
   */
  private async post(channel: Channel, text: string, fallback = URGENT.has(channel)): Promise<boolean> {
    try {
      for (const chunk of splitMessage(text)) await this.client.send(this.ids[channel], chunk);
      return true;
    } catch (err) {
      if (fallback && this.options.notifier) {
        try {
          await this.options.notifier.push(`Orchid${this.label}: #${this.names[channel]}`, text.slice(0, 3000));
        } catch (pushErr) {
          console.error("push fallback failed:", pushErr);
        }
      }
      console.error(`Discord send to #${this.names[channel]} failed:`, (err as Error).message);
      return false;
    }
  }

  // ---- ledger -> Discord ------------------------------------------------------

  /** Process ledger events since the last sync. Safe to call at any time. */
  async sync(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const last = Number(this.ledger.getSetting("discord.lastEvent") ?? "0");
      for (const event of this.ledger.eventsSince(last)) {
        await this.handleEvent(event);
        this.ledger.setSetting("discord.lastEvent", String(event.id));
      }
      await this.postUnsentQuestions();
    } finally {
      this.syncing = false;
    }
  }

  private async handleEvent(e: LedgerEvent): Promise<void> {
    const p = e.payload as Record<string, unknown>;
    switch (e.kind) {
      case "question.answered":
      case "question.cancelled":
        await this.closeQuestion(Number(p.id));
        break;
      case "agent.registered": {
        const a = p.agent as Agent;
        await this.post("activity", `${a.id} (${a.role}) registered${a.task_id ? ` for ${a.task_id}` : ""}.`);
        break;
      }
      case "agent.updated":
        await this.onAgentUpdated(String(p.id), (p.to ?? {}) as Partial<Agent>);
        break;
      case "task.added":
        await this.createTaskPost(p.task as Task);
        break;
      case "task.updated":
        await this.onTaskUpdated(String(p.id), (p.to ?? {}) as Partial<Task>);
        break;
      case "worktree.orphan":
        await this.post("alerts", `Orphan worktree: ${p.path}${p.branch ? ` (${p.branch})` : ""}. No agent owns it. Orchid will not delete it; decide what to do.`);
        break;
      case "checkpoint":
        await this.post("activity", `Checkpoint ${p.id} saved (${p.source === "auto" ? "automatic" : "by the orchestrator"}).`);
        break;
    }
  }

  private async onAgentUpdated(id: string, to: Partial<Agent>): Promise<void> {
    if (!to.status) return;
    const agent = this.ledger.getAgent(id);
    // Prefer the summary from this change; the agent may have moved on since.
    const text = to.last_summary ?? agent?.last_summary;
    const summary = text ? `: ${text}` : "";
    switch (to.status) {
      case "running":
        await this.post("activity", `${id} started${agent?.task_id ? ` on ${agent.task_id}` : ""}.`);
        break;
      case "done":
        await this.post("activity", `${id} finished${summary}`);
        break;
      case "blocked":
        await this.post("inbox", `${id} is blocked${summary}`);
        break;
      case "stalled":
        await this.post("inbox", `${id} is stalled: it was running but its session is gone.${agent?.worktree_path ? ` Worktree: ${agent.worktree_path}` : ""}`);
        break;
      case "failed":
        await this.post("alerts", `${id} failed${summary}`);
        break;
      case "abandoned":
        await this.post("alerts", `${id} was abandoned${summary}`);
        break;
    }
  }

  // ---- questions ----------------------------------------------------------------

  private questionText(q: Question): string {
    const from = q.agent_id ? ` from ${q.agent_id}` : "";
    const opts = q.options.length ? `\nOptions: ${q.options.join(" / ")}` : "";
    return `**Question #${q.id}**${from}${this.label}\n${q.text}${opts}\nOr reply with \`/answer id:${q.id} text:...\``;
  }

  private questionButtons(q: Question): Button[] {
    if (q.options.length) {
      return [
        ...q.options.slice(0, 4).map((label, i) => ({ id: `q:${q.id}:o${i}`, label: label.slice(0, 80), style: "primary" as const })),
        { id: `q:${q.id}:later`, label: "Answer later", style: "secondary" },
      ];
    }
    return [
      { id: `q:${q.id}:approve`, label: "Approve", style: "success" },
      { id: `q:${q.id}:reject`, label: "Reject", style: "danger" },
      { id: `q:${q.id}:later`, label: "Answer later", style: "secondary" },
    ];
  }

  private async postUnsentQuestions(): Promise<void> {
    for (const q of this.ledger.listQuestions("open")) {
      if (q.discord_message_id) continue;
      try {
        const msg = await this.client.sendWithButtons(this.ids.inbox, this.questionText(q), this.questionButtons(q));
        this.ledger.setQuestionMessage(q.id, msg.id);
      } catch (err) {
        // Mark it so the push goes out once, not on every poll.
        this.ledger.setQuestionMessage(q.id, "push-fallback");
        if (this.options.notifier) {
          await this.options.notifier.push(`Orchid${this.label}: question #${q.id}`, q.text).catch(() => {});
        }
        console.error("posting question failed:", (err as Error).message);
      }
    }
  }

  private async closeQuestion(id: number): Promise<void> {
    const q = this.ledger.getQuestion(id);
    if (!q) return;
    // Questions the supervisor asked itself (such as the usage-limit one) are not the orchestrator's.
    if (q.status === "answered" && this.options.supervisor && q.agent_id !== "supervisor") {
      this.options.supervisor.sendFromHuman(`The human answered question #${q.id} ("${q.text}"): ${q.answer}`);
    }
    if (!q.discord_message_id || q.discord_message_id === "push-fallback") return;
    const result = q.status === "answered" ? `Answered: **${q.answer}**` : "Cancelled.";
    try {
      await this.client.editMessage(this.ids.inbox, q.discord_message_id, `${this.questionText(q)}\n\n${result}`, []);
    } catch (err) {
      console.error("updating question message failed:", (err as Error).message);
    }
  }

  private async onButton(customId: string, userId: string, reply: (t: string) => Promise<void>): Promise<void> {
    if (userId !== this.options.ownerId) return reply("Orchid only takes answers from its owner.");
    const m = /^q:(\d+):(approve|reject|later|o\d)$/.exec(customId);
    if (!m) return;
    const q = this.ledger.getQuestion(Number(m[1]));
    if (!q) return reply(`Question #${m[1]} no longer exists.`);
    if (q.status !== "open") return reply(`Question #${q.id} is already ${q.status}.`);
    const action = m[2]!;
    if (action === "later") return reply(`Question #${q.id} stays open.`);
    const answer = action === "approve" ? "Approved" : action === "reject" ? "Rejected" : q.options[Number(action.slice(1))];
    if (answer === undefined) return reply("That option no longer exists.");
    this.ledger.answerQuestion(q.id, answer);
    this.options.project.snapshot();
    await reply(`Question #${q.id}: ${answer}.`);
    await this.sync();
  }

  // ---- forum ----------------------------------------------------------------------

  private tagIds(status: string): string[] {
    const tag = TASK_TAG[status];
    return tag && this.forum?.tags[tag] ? [this.forum.tags[tag]!] : [];
  }

  private async createTaskPost(task: Task): Promise<void> {
    if (!this.forum || this.ledger.getSetting(`forum:${task.id}`)) return;
    try {
      const body = [task.title, task.roadmap_ref ? `Roadmap: ${task.roadmap_ref}` : "", task.depends_on.length ? `Depends on: ${task.depends_on.join(", ")}` : ""]
        .filter(Boolean)
        .join("\n");
      const post = await this.client.createForumPost(this.forum.id, `${task.id}: ${task.title}`.slice(0, 100), body, this.tagIds(task.status));
      this.ledger.setSetting(`forum:${task.id}`, post.threadId);
    } catch (err) {
      console.error("creating task post failed:", (err as Error).message);
    }
  }

  private async onTaskUpdated(id: string, to: Partial<Task>): Promise<void> {
    if (!this.forum) return;
    let threadId = this.ledger.getSetting(`forum:${id}`);
    const task = this.ledger.getTask(id);
    if (!task) return;
    if (!threadId) {
      await this.createTaskPost(task);
      threadId = this.ledger.getSetting(`forum:${id}`);
      if (!threadId) return;
    }
    if (!to.status) return;
    try {
      await this.client.setPostArchived(threadId, false);
      await this.client.setPostTags(threadId, this.tagIds(to.status));
      await this.client.postInThread(threadId, `Status: ${to.status}${task.owner_agent ? ` (owner ${task.owner_agent})` : ""}`);
      if (to.status === "done" || to.status === "dropped") await this.client.setPostArchived(threadId, true);
    } catch (err) {
      console.error("updating task post failed:", (err as Error).message);
    }
  }

  // ---- slash commands ---------------------------------------------------------------

  private async onCommand(
    name: string,
    userId: string,
    options: Record<string, string | number | undefined>,
    reply: (t: string, o?: { ephemeral?: boolean }) => Promise<void>,
  ): Promise<void> {
    if (userId !== this.options.ownerId) return reply("Orchid only takes commands from its owner.", { ephemeral: true });
    const sup = this.options.supervisor;
    const needSup = () => reply("No supervisor is running.", { ephemeral: true });
    switch (name) {
      case "status":
        return reply(this.statusText());
      case "agents":
        return reply(this.agentsText());
      case "pause":
        if (!sup) return needSup();
        await sup.pause();
        return reply("Paused. The orchestrator stops after its current step. /resume to continue.");
      case "resume":
        if (!sup) return needSup();
        {
          const limited = sup.state === "limited";
          await sup.resume();
          return reply(limited ? "Trying now. If the usage limit has not reset, Orchid will pause again and say when." : "Resumed.");
        }
      case "clear":
        if (!sup) return needSup();
        sup.requestClear();
        return reply("Clear requested. The orchestrator will checkpoint at its next turn boundary, then reload.");
      case "answer": {
        const id = Number(options.id);
        const text = String(options.text ?? "").trim();
        const q = this.ledger.getQuestion(id);
        if (!q) return reply(`No question #${options.id}.`, { ephemeral: true });
        if (q.status !== "open") return reply(`Question #${id} is already ${q.status}.`, { ephemeral: true });
        if (!text) return reply("The answer is empty.", { ephemeral: true });
        this.ledger.answerQuestion(id, text);
        this.options.project.snapshot();
        await reply(`Question #${id} answered.`);
        await this.sync();
        return;
      }
      default:
        return reply(`Unknown command /${name}.`, { ephemeral: true });
    }
  }

  statusText(): string {
    const lines: string[] = [];
    const sup = this.options.supervisor?.status();
    if (sup) {
      const ctx = sup.context ? `${Math.round(sup.context.fraction * 100)}% context` : "context unknown";
      if (sup.limit) {
        const sec = Math.round(Date.parse(sup.limit.resumeAt) / 1000);
        const paused = sup.limit.pausedTasks.length ? ` Paused tasks: ${sup.limit.pausedTasks.join(", ")}.` : "";
        lines.push(`Orchestrator: **waiting for the usage limit**. Resumes <t:${sec}:f> (<t:${sec}:R>); /resume tries now.${paused}`);
      } else {
        lines.push(`Orchestrator: **${sup.state}**, ${ctx}, ${sup.compactions} compaction(s) this session${sup.queuedMessages ? `, ${sup.queuedMessages} message(s) queued` : ""}.`);
      }
    } else {
      lines.push("No supervisor running.");
    }
    const agents = this.ledger.listAgents();
    const count = (s: string) => agents.filter((a) => a.status === s).length;
    lines.push(`Agents: ${count("running")} running, ${count("queued")} queued, ${count("blocked")} blocked, ${count("stalled")} stalled.`);
    const tasks = this.ledger.listTasks();
    const open = tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
    lines.push(`Tasks: ${open.length} open of ${tasks.length}.`);
    const questions = this.ledger.listQuestions("open");
    lines.push(questions.length ? `Open questions: ${questions.map((q) => `#${q.id}`).join(", ")}.` : "No open questions.");
    const cp = this.ledger.latestCheckpoint();
    if (cp) lines.push(`Last checkpoint ${cp.ts}: ${cp.note.split("\n")[0]!.slice(0, 200)}`);
    return lines.join("\n");
  }

  agentsText(): string {
    const active = this.ledger.listAgents().filter((a) => !TERMINAL_AGENT_STATUSES.includes(a.status));
    if (!active.length) return "No active agents.";
    return active
      .map((a) => `\`${a.id}\` ${a.status}${a.task_id ? ` on ${a.task_id}` : ""}${a.branch ? ` (${a.branch})` : ""}${a.last_summary ? `: ${a.last_summary.slice(0, 150)}` : ""}`)
      .join("\n");
  }
}
