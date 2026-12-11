import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  ModalBuilder,
  Partials,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Webhook,
  MessageFlags,
  ActivityType,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  type ForumChannel,
  type Message,
} from "discord.js";
import { createWriteStream, rmSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  Button,
  ChatAttachment,
  ButtonHandler,
  ChannelInfo,
  ChannelKind,
  ChatClient,
  ChatForm,
  CommandHandler,
  FormSubmit,
  Forum,
  MessageHandler,
  PollVote,
  Reaction,
  SelectChoice,
  SlashCommand,
} from "./chat.js";
import { guildAccessMessage } from "./invite.js";
import { RETIRED_TAGS } from "./forum-tags.js";
import { ATTACHMENT_CAP } from "./attachments.js";
import { errorText, report } from "../output/report.js";

/** Messages Orchid posts ping no one unless a caller names who (see send's `mention`). */
const NO_PINGS = { parse: [] as never[] };

/** A message's files, for ChatMessage. */
function attachmentsOf(message: { attachments?: Map<string, { id: string; name: string; size: number; url: string; contentType: string | null }> }): { attachments?: ChatAttachment[] } {
  const list = [...(message.attachments?.values() ?? [])].map((a) => ({ id: a.id, name: a.name, size: a.size, url: a.url, ...(a.contentType ? { contentType: a.contentType } : {}) }));
  return list.length ? { attachments: list } : {};
}

/** Every Orchid command is a subcommand of this one. */
export const COMMAND_GROUP = "orchid";

const STYLES: Record<NonNullable<Button["style"]>, ButtonStyle> = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

function rows(buttons: Button[]) {
  const out: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < buttons.length; i += 5) {
    out.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        buttons.slice(i, i + 5).map((b) =>
          new ButtonBuilder().setCustomId(b.id).setLabel(b.label).setStyle(STYLES[b.style ?? "secondary"]),
        ),
      ),
    );
  }
  return out;
}

type Ackable = {
  replied: boolean;
  deferred: boolean;
  reply(o: { content: string; flags?: MessageFlags.Ephemeral }): Promise<unknown>;
  followUp(o: { content: string; flags?: MessageFlags.Ephemeral }): Promise<unknown>;
};

/**
 * Discord fails an interaction nobody answers within 3 seconds. Orchid answers a press only when
 * something went wrong or the owner must act (the pressed message's edit is the confirmation),
 * and some presses run a command that takes longer. So: acknowledge silently after 2 seconds, or
 * when the handler ends without a reply, and send a later reply as a follow-up.
 */
async function handleInteraction(i: Ackable, defer: () => Promise<unknown>, run: (reply: (text: string) => Promise<void>) => Promise<void>): Promise<void> {
  let acked: Promise<unknown> | undefined;
  const ack = () => (acked ??= i.replied || i.deferred ? Promise.resolve() : defer().catch(() => {}));
  const timer = setTimeout(() => void ack(), 2000);
  const reply = async (text: string) => {
    if (acked) await acked;
    if (i.replied || i.deferred) await i.followUp({ content: text, flags: MessageFlags.Ephemeral });
    else await i.reply({ content: text, flags: MessageFlags.Ephemeral });
  };
  try {
    await run(reply);
  } finally {
    clearTimeout(timer);
    await ack();
  }
}

/**
 * ChatClient backed by discord.js. Not covered by the offline tests; exercise it
 * locally with `npm run bot` (phase 1) or `orchid supervise` (phase 5).
 *
 * Reading #orchestrator messages needs the Message Content privileged intent, which
 * must also be switched on for the bot in the Discord developer portal.
 */
export class DiscordJsChatClient implements ChatClient {
  private readonly client: Client;
  private connecting?: Promise<void>;

  botName(): string | undefined {
    return this.client.user?.tag;
  }

  constructor(
    private readonly token: string,
    private readonly guildId: string,
  ) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        // Owner votes on question polls and reactions on Orchid's shortcut posts.
        GatewayIntentBits.GuildMessagePolls,
        GatewayIntentBits.GuildMessageReactions,
      ],
      // Reactions on messages sent before a restart arrive for uncached messages.
      partials: [Partials.Message, Partials.Reaction, Partials.User, Partials.Channel],
    });
  }

  /** Idempotent, so several project bots can share one client. */
  connect(): Promise<void> {
    this.connecting ??= (async () => {
      const ready = new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
      await this.client.login(this.token);
      await ready;
    })();
    return this.connecting;
  }

  async disconnect(): Promise<void> {
    this.connecting = undefined;
    await this.client.destroy();
  }

  private async guildChannels() {
    try {
      const guild = await this.client.guilds.fetch(this.guildId);
      return await guild.channels.fetch();
    } catch (err) {
      const message = guildAccessMessage(err, this.guildId, this.client.application?.id);
      throw message ? new Error(message) : err;
    }
  }

  serverId(): string {
    return this.guildId;
  }

  async listChannels(): Promise<ChannelInfo[]> {
    return [...(await this.guildChannels()).values()].flatMap((c) => (c ? [this.info(c)] : []));
  }

  private info(channel: { id: string; type: ChannelType; name?: string | null; parentId?: string | null }): ChannelInfo {
    const kind = channel.type === ChannelType.GuildText ? "text" : channel.type === ChannelType.GuildForum ? "forum" : channel.type === ChannelType.GuildCategory ? "category" : "other";
    return { id: channel.id, name: channel.name ?? "", kind, parentId: channel.parentId ?? undefined };
  }

  private readonly scopes: ((channelId: string) => Promise<boolean>)[] = [];

  addScope(accepts: (channelId: string) => Promise<boolean>): void {
    this.scopes.push(accepts);
  }

  /** Whether an Orchid in this process owns the interaction's channel; otherwise another process answers it. */
  private async serves(channelId: string | null): Promise<boolean> {
    if (!this.scopes.length) return true;
    if (!channelId) return false;
    for (const accepts of this.scopes) if (await accepts(channelId).catch(() => false)) return true;
    return false;
  }

  /**
   * One listener per kind of interaction, running every project's handler in turn, so the
   * interaction is acknowledged once however many projects share this client.
   */
  private readonly interactionHandlers = { button: [] as ButtonHandler[], select: [] as ((c: SelectChoice) => void | Promise<void>)[], form: [] as ((f: FormSubmit) => void | Promise<void>)[] };

  async resolveChannel(name: string): Promise<string> {
    const wanted = name.replace(/^#/, "");
    const match = (await this.guildChannels()).find((c) => c?.name === wanted && c.type === ChannelType.GuildText);
    if (!match) throw new Error(`No text channel named #${wanted} in guild ${this.guildId}`);
    return match.id;
  }

  private async textChannel(channelId: string) {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || !channel.isSendable()) {
      throw new Error(`Channel ${channelId} cannot take messages`);
    }
    return channel;
  }

  async send(channelId: string, content: string, options?: { replyTo?: string; mention?: string[] }): Promise<{ id: string }> {
    const channel = await this.textChannel(channelId);
    // Only the users named in `mention` are pinged: text that quotes a file name or an agent's
    // words never pings @everyone, a role or a user by accident.
    const allowedMentions = { parse: [], users: options?.mention ?? [], repliedUser: false };
    const sent = await channel.send(
      options?.replyTo ? { content, reply: { messageReference: options.replyTo, failIfNotExists: false }, allowedMentions } : { content, allowedMentions },
    );
    return { id: sent.id };
  }

  messageUrl(channelId: string, messageId: string): string {
    return `https://discord.com/channels/${this.guildId}/${channelId}/${messageId}`;
  }

  async removeReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const me = this.client.user?.id;
    if (!me) return;
    await (await this.message(channelId, messageId)).reactions.cache.get(emoji)?.users.remove(me);
  }

  async sendTyping(channelId: string): Promise<void> {
    await (await this.textChannel(channelId)).sendTyping();
  }

  private status?: string;

  setStatus(text: string): void {
    // Called on every sync; Discord rate-limits presence updates, so only changes go out.
    if (this.status === text) return;
    this.status = text;
    this.client.user?.setActivity({ name: text.slice(0, 128), type: ActivityType.Custom, state: text.slice(0, 128) });
  }

  private readonly webhooks = new Map<string, Webhook>();

  /** Post as a stream: one "Orchid" webhook per channel, with the stream's name as the username. Needs Manage Webhooks. */
  async sendAs(channelId: string, name: string, content: string): Promise<{ id: string }> {
    let hook = this.webhooks.get(channelId);
    if (!hook) {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || channel.type !== ChannelType.GuildText) throw new Error(`Channel ${channelId} cannot take webhooks`);
      const mine = (await channel.fetchWebhooks()).find((w) => w.name === "Orchid" && w.owner?.id === this.client.user?.id);
      hook = mine ?? (await channel.createWebhook({ name: "Orchid" }));
      this.webhooks.set(channelId, hook);
    }
    const sent = await hook.send({ content, username: name.slice(0, 80), allowedMentions: { parse: [] } });
    return { id: sent.id };
  }

  async sendWithButtons(channelId: string, content: string, buttons: Button[]): Promise<{ id: string }> {
    const sent = await (await this.textChannel(channelId)).send({ content, components: rows(buttons), allowedMentions: NO_PINGS });
    return { id: sent.id };
  }

  async editMessage(channelId: string, messageId: string, content: string, buttons?: Button[]): Promise<void> {
    const channel = await this.textChannel(channelId);
    if (!("messages" in channel)) throw new Error(`Channel ${channelId} has no messages`);
    const message = await channel.messages.fetch(messageId);
    await message.edit(buttons ? { content, components: rows(buttons), allowedMentions: NO_PINGS } : { content, allowedMentions: NO_PINGS });
  }

  async pinMessage(channelId: string, messageId: string): Promise<void> {
    const channel = await this.textChannel(channelId);
    if (!("messages" in channel)) throw new Error(`Channel ${channelId} has no messages`);
    await (await channel.messages.fetch(messageId)).pin();
  }

  onMessage(handler: MessageHandler): void {
    this.client.on(Events.MessageCreate, (message: Message) => {
      if (message.guildId !== this.guildId) return;
      void Promise.resolve(
        handler({
          id: message.id,
          channelId: message.channelId,
          authorId: message.author.id,
          authorIsBot: message.author.bot,
          content: message.content,
          ...(message.reference?.messageId ? { replyToId: message.reference.messageId } : {}),
          ...attachmentsOf(message),
        }),
      ).catch((err) => report("diagnostic", `message handler failed: ${errorText(err)}`, { severity: "error" }));
    });
  }

  onMessageEdit(handler: MessageHandler): void {
    this.client.on(Events.MessageUpdate, (before, after) => {
      if (after.guildId !== this.guildId || !after.author) return;
      // A link preview or embed arriving is an update too; only a change of text or files counts.
      const files = (m: { attachments?: { keys(): Iterable<string> } }) => [...(m.attachments?.keys() ?? [])].join(",");
      if (before.content !== null && before.content === after.content && !before.partial && files(before) === files(after)) return;
      void Promise.resolve(
        handler({
          id: after.id,
          channelId: after.channelId,
          authorId: after.author.id,
          authorIsBot: after.author.bot,
          content: after.content ?? "",
          ...(after.reference?.messageId ? { replyToId: after.reference.messageId } : {}),
          ...attachmentsOf(after),
        }),
      ).catch((err) => report("diagnostic", `message edit handler failed: ${errorText(err)}`, { severity: "error" }));
    });
  }

  async downloadAttachment(attachment: ChatAttachment, file: string): Promise<void> {
    const res = await fetch(attachment.url);
    if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`);
    // Streamed to disk with the cap enforced on the bytes, not only on Discord's stated size.
    let bytes = 0;
    const capped = new Transform({
      transform(chunk: Buffer, _enc, done) {
        bytes += chunk.length;
        done(bytes > ATTACHMENT_CAP ? new Error("over the size limit") : null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), capped, createWriteStream(file));
    } catch (err) {
      rmSync(file, { force: true });
      throw err;
    }
  }

  onButton(handler: ButtonHandler): void {
    if (this.interactionHandlers.button.push(handler) > 1) return;
    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isButton() || interaction.guildId !== this.guildId) return;
      if (!(await this.serves(interaction.channelId))) return;
      let formShown = false;
      void handleInteraction(interaction, () => (formShown ? Promise.resolve() : interaction.deferUpdate()), async (reply) => {
        const press = {
          interactionId: interaction.id,
          customId: interaction.customId,
          userId: interaction.user.id,
          channelId: interaction.channelId,
          messageId: interaction.message.id,
          reply,
          showForm: async (form: ChatForm) => {
            formShown = true;
            const input = new TextInputBuilder()
              .setCustomId("answer")
              .setLabel(form.label.slice(0, 45))
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(true)
              .setMaxLength(4000);
            if (form.value) input.setValue(form.value.slice(0, 4000));
            const modal = new ModalBuilder()
              .setCustomId(form.id)
              .setTitle(form.title.slice(0, 45))
              .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
            await interaction.showModal(modal);
          },
        };
        for (const h of this.interactionHandlers.button) await h(press);
      }).catch((err) => report("diagnostic", `button handler failed: ${errorText(err)}`, { severity: "error" }));
    });
  }

  async sendWithSelect(channelId: string, content: string, select: { id: string; placeholder: string; options: string[] }): Promise<{ id: string }> {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(select.id)
      .setPlaceholder(select.placeholder)
      .addOptions(select.options.slice(0, 25).map((o) => ({ label: o.slice(0, 100), value: o.slice(0, 100) })));
    const sent = await (await this.textChannel(channelId)).send({ content, components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)], allowedMentions: NO_PINGS });
    return { id: sent.id };
  }

  onSelect(handler: (choice: SelectChoice) => void | Promise<void>): void {
    if (this.interactionHandlers.select.push(handler) > 1) return;
    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isStringSelectMenu() || interaction.guildId !== this.guildId) return;
      if (!(await this.serves(interaction.channelId))) return;
      void handleInteraction(interaction, () => interaction.deferUpdate(), async (reply) => {
        const choice = { interactionId: interaction.id, customId: interaction.customId, userId: interaction.user.id, channelId: interaction.channelId, messageId: interaction.message.id, values: interaction.values, reply };
        for (const h of this.interactionHandlers.select) await h(choice);
      }).catch((err) => report("diagnostic", `select handler failed: ${errorText(err)}`, { severity: "error" }));
    });
  }

  onFormSubmit(handler: (form: FormSubmit) => void | Promise<void>): void {
    if (this.interactionHandlers.form.push(handler) > 1) return;
    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isModalSubmit() || interaction.guildId !== this.guildId) return;
      if (!(await this.serves(interaction.channelId))) return;
      const defer = () => (interaction.isFromMessage() ? interaction.deferUpdate() : interaction.deferReply({ flags: MessageFlags.Ephemeral }));
      void handleInteraction(interaction, defer, async (reply) => {
        const form = { interactionId: interaction.id, customId: interaction.customId, userId: interaction.user.id, channelId: interaction.channelId ?? undefined, value: interaction.fields.getTextInputValue("answer"), reply };
        for (const h of this.interactionHandlers.form) await h(form);
      }).catch((err) => report("diagnostic", `form handler failed: ${errorText(err)}`, { severity: "error" }));
    });
  }

  async sendPoll(channelId: string, question: string, answers: string[], hours: number, multi: boolean): Promise<{ id: string }> {
    const sent = await (await this.textChannel(channelId)).send({
      poll: { question: { text: question.slice(0, 300) }, answers: answers.map((text) => ({ text: text.slice(0, 55) })), duration: hours, allowMultiselect: multi },
    });
    return { id: sent.id };
  }

  private async message(channelId: string, messageId: string) {
    const channel = await this.textChannel(channelId);
    if (!("messages" in channel)) throw new Error(`Channel ${channelId} has no messages`);
    return channel.messages.fetch(messageId);
  }

  async pollResults(channelId: string, messageId: string): Promise<number[]> {
    const poll = (await this.message(channelId, messageId)).poll;
    if (!poll) return [];
    // Answers are keyed by id, 1-based, in the order they were sent.
    return [...poll.answers.values()].sort((a, b) => a.id - b.id).map((a) => a.voteCount);
  }

  async endPoll(channelId: string, messageId: string): Promise<void> {
    const poll = (await this.message(channelId, messageId)).poll;
    if (poll && !poll.resultsFinalized) await poll.end();
  }

  onPollVote(handler: (vote: PollVote) => void | Promise<void>): void {
    this.client.on(Events.MessagePollVoteAdd, (answer, userId) => {
      const message = answer.poll.message;
      if (message.guildId !== this.guildId) return;
      void Promise.resolve(handler({ channelId: message.channelId, messageId: message.id, userId, answer: answer.id - 1 })).catch((err) =>
        report("diagnostic", `poll vote handler failed: ${errorText(err)}`, { severity: "error" }),
      );
    });
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    await (await this.message(channelId, messageId)).react(emoji);
  }

  onReaction(handler: (reaction: Reaction) => void | Promise<void>): void {
    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (user.bot || reaction.message.guildId !== this.guildId) return;
      void Promise.resolve(
        handler({ channelId: reaction.message.channelId, messageId: reaction.message.id, userId: user.id, emoji: reaction.emoji.name ?? "" }),
      ).catch((err) => report("diagnostic", `reaction handler failed: ${errorText(err)}`, { severity: "error" }));
    });
  }

  async createScheduledEvent(event: { name: string; start: string; end: string; description: string; location: string }): Promise<{ id: string }> {
    const guild = await this.client.guilds.fetch(this.guildId);
    const created = await guild.scheduledEvents.create({
      name: event.name,
      scheduledStartTime: new Date(event.start),
      scheduledEndTime: new Date(event.end),
      privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
      entityType: GuildScheduledEventEntityType.External,
      description: event.description,
      entityMetadata: { location: event.location },
    });
    return { id: created.id };
  }

  async registerCommands(commands: SlashCommand[]): Promise<void> {
    // One `/orchid` command with a subcommand each (`/orchid status`), so the names never
    // collide with another app's `/status` in the same server (round 3 report).
    const group = new SlashCommandBuilder().setName(COMMAND_GROUP).setDescription("Orchid: status, questions and control");
    for (const c of commands) {
      group.addSubcommand((sub) => {
        sub.setName(c.name).setDescription(c.description);
        for (const o of c.options ?? []) {
          if (o.type === "integer") sub.addIntegerOption((x) => x.setName(o.name).setDescription(o.description).setRequired(Boolean(o.required)));
          else sub.addStringOption((x) => x.setName(o.name).setDescription(o.description).setRequired(Boolean(o.required)));
        }
        return sub;
      });
    }
    const body = [group.toJSON()];
    const appId = this.client.application?.id;
    if (!appId) throw new Error("Connect before registering commands");
    // Guild commands only: they appear in your server and nowhere else.
    await new REST().setToken(this.token).put(Routes.applicationGuildCommands(appId, this.guildId), { body });
  }

  onCommand(handler: CommandHandler): void {
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isChatInputCommand() || interaction.guildId !== this.guildId || interaction.commandName !== COMMAND_GROUP) return;
      const sub = interaction.options.data[0];
      const options: Record<string, string | number | undefined> = {};
      for (const o of sub?.options ?? []) options[o.name] = o.value as string | number | undefined;
      // A command that takes over 2 seconds shows "Orchid is thinking…" at once, then its reply.
      let deferred: Promise<unknown> | undefined;
      const timer = setTimeout(() => (deferred = interaction.deferReply().catch(() => {})), 2000);
      void Promise.resolve(
        handler({
          interactionId: interaction.id,
          name: interaction.options.getSubcommand(),
          userId: interaction.user.id,
          channelId: interaction.channelId,
          options,
          reply: async (text, opts) => {
            clearTimeout(timer);
            const flags = opts?.ephemeral ? MessageFlags.Ephemeral : undefined;
            const pages = (opts?.embeds ?? []).map((e) => {
              const b = new EmbedBuilder().setTitle(e.title.slice(0, 256)).addFields(e.fields.slice(0, 25).map((f) => ({ name: f.name.slice(0, 256), value: f.value.slice(0, 1024) || "-" })));
              if (e.footer) b.setFooter({ text: e.footer.slice(0, 2048) });
              return b;
            });
            const body = { content: text ? text.slice(0, 2000) : undefined, embeds: pages.slice(0, 1), allowedMentions: NO_PINGS };
            if (deferred) {
              await deferred;
              await interaction.editReply(body);
            } else await interaction.reply({ ...body, flags });
            for (const page of pages.slice(1)) await interaction.followUp({ embeds: [page], flags });
          },
        }),
      )
        .catch((err) => report("diagnostic", `command handler failed: ${errorText(err)}`, { severity: "error" }))
        .finally(() => clearTimeout(timer));
    });
  }

  private async forumChannel(id: string): Promise<ForumChannel> {
    const channel = await this.client.channels.fetch(id);
    if (!channel || channel.type !== ChannelType.GuildForum) throw new Error(`Channel ${id} is not a forum`);
    return channel;
  }

  async createChannel(name: string, kind: ChannelKind, parentId?: string): Promise<string> {
    const guild = await this.client.guilds.fetch(this.guildId);
    const type = kind === "forum" ? ChannelType.GuildForum : kind === "category" ? ChannelType.GuildCategory : ChannelType.GuildText;
    try {
      const channel = await guild.channels.create({ name, type, ...(parentId ? { parent: parentId } : {}) });
      return channel.id;
    } catch (err) {
      const why = (err as Error).message;
      if (kind === "forum") throw new Error(`Could not create forum ${name} (${why}). Forums need Community mode: Server Settings, Enable Community.`);
      throw new Error(`Could not create ${kind === "category" ? `category ${name}` : `#${name}`} (${why}). The bot needs Manage Channels.`);
    }
  }

  async channelInfo(id: string): Promise<ChannelInfo | undefined> {
    let channel;
    try {
      channel = await this.client.channels.fetch(id);
    } catch (err) {
      // 10003 Unknown Channel: it was deleted. Anything else (network, permissions) is a real error.
      if ((err as { code?: number }).code === 10003) return undefined;
      throw err;
    }
    if (!channel || !("guildId" in channel) || channel.guildId !== this.guildId) return undefined;
    return this.info({ id: channel.id, type: channel.type, name: "name" in channel ? channel.name : "", parentId: "parentId" in channel ? channel.parentId : undefined });
  }

  async resolveCategory(name: string): Promise<string> {
    const match = (await this.guildChannels()).find((c) => c?.name === name && c.type === ChannelType.GuildCategory);
    if (!match) throw new Error(`No category named ${name}`);
    return match.id;
  }

  async moveChannel(id: string, parentId: string): Promise<void> {
    const channel = await this.client.channels.fetch(id);
    if (!channel || !("setParent" in channel)) throw new Error(`Channel ${id} cannot be moved`);
    await channel.setParent(parentId, { lockPermissions: false });
  }

  async forumById(id: string, tagNames: string[]): Promise<Forum> {
    return this.ensureTags(await this.forumChannel(id), tagNames);
  }

  /**
   * Add the tags the forum lacks, dropping the ones Orchid no longer uses (RETIRED_TAGS), so the
   * set stays within Discord's 20 when Orchid's own tags change.
   */
  private async ensureTags(forum: ForumChannel, tagNames: string[]): Promise<Forum> {
    const missing = tagNames.filter((t) => !forum.availableTags.some((x) => x.name === t));
    const kept = forum.availableTags.filter((x) => !RETIRED_TAGS.includes(x.name));
    if (missing.length || kept.length !== forum.availableTags.length) forum = await forum.setAvailableTags([...kept, ...missing.map((name) => ({ name }))]);
    return { id: forum.id, tags: Object.fromEntries(forum.availableTags.map((t) => [t.name, t.id])) };
  }

  async resolveForum(name: string, tagNames: string[]): Promise<Forum> {
    const match = (await this.guildChannels()).find((c) => c?.name === name && c.type === ChannelType.GuildForum);
    if (!match) throw new Error(`No forum channel named ${name}; turn on Community mode and create it`);
    return this.ensureTags(await this.forumChannel(match.id), tagNames);
  }

  async createForumPost(forumId: string, title: string, content: string, tagIds: string[]): Promise<{ threadId: string }> {
    const forum = await this.forumChannel(forumId);
    const thread = await forum.threads.create({ name: title, message: { content }, appliedTags: tagIds });
    return { threadId: thread.id };
  }

  private async thread(threadId: string) {
    const channel = await this.client.channels.fetch(threadId);
    if (!channel || !channel.isThread()) throw new Error(`Channel ${threadId} is not a thread`);
    return channel;
  }

  async setPostTags(threadId: string, tagIds: string[]): Promise<void> {
    const thread = await this.thread(threadId);
    // Re-tagging a finished post (the backfill) must not leave it open.
    const archived = thread.archived;
    if (archived) await thread.setArchived(false);
    await thread.setAppliedTags(tagIds);
    if (archived) await thread.setArchived(true);
  }

  async sendFile(channelId: string, content: string, file: { path: string; name: string }): Promise<{ id: string }> {
    const sent = await (await this.textChannel(channelId)).send({ content, files: [{ attachment: file.path, name: file.name }], allowedMentions: { parse: [] } });
    return { id: sent.id };
  }

  async postFileInThread(threadId: string, content: string, file: { path: string; name: string }): Promise<void> {
    await (await this.thread(threadId)).send({ content, files: [{ attachment: file.path, name: file.name }], allowedMentions: { parse: [] } });
  }

  async uploadLimit(channelId: string): Promise<number | undefined> {
    const channel = await this.client.channels.fetch(channelId);
    const tier = channel && "guild" in channel ? channel.guild?.premiumTier : undefined;
    // Discord's limits by server boost level: 10 MB, then 50 MB at level 2 and 100 MB at level 3.
    return tier === undefined ? undefined : tier >= 3 ? 100 * 1048576 : tier === 2 ? 50 * 1048576 : 10 * 1048576;
  }

  async postFilesInThread(threadId: string, content: string, files: { path: string; name: string }[], options?: { silent?: boolean }): Promise<{ id: string }> {
    const sent = await (await this.thread(threadId)).send({
      content,
      files: files.map((f) => ({ attachment: f.path, name: f.name })),
      allowedMentions: { parse: [] },
      ...(options?.silent ? { flags: MessageFlags.SuppressNotifications } : {}),
    });
    return { id: sent.id };
  }

  /** The forum's "Orchid" webhook (Manage Webhooks), for posting under a stream's name. */
  private async forumHook(forumId: string): Promise<Webhook> {
    let hook = this.webhooks.get(forumId);
    if (!hook) {
      const forum = await this.forumChannel(forumId);
      const mine = (await forum.fetchWebhooks()).find((w) => w.name === "Orchid" && w.owner?.id === this.client.user?.id);
      hook = mine ?? (await forum.createWebhook({ name: "Orchid" }));
      this.webhooks.set(forumId, hook);
    }
    return hook;
  }

  async createForumPostAs(forumId: string, name: string, title: string, content: string, tagIds: string[]): Promise<{ threadId: string }> {
    const hook = await this.forumHook(forumId);
    const sent = await hook.send({ content, username: name.slice(0, 80), threadName: title, appliedTags: tagIds, allowedMentions: { parse: [] } });
    return { threadId: sent.channelId };
  }

  async postInThreadAs(threadId: string, name: string, content: string): Promise<void> {
    const thread = await this.thread(threadId);
    if (!thread.parentId) throw new Error(`Thread ${threadId} has no forum`);
    const hook = await this.forumHook(thread.parentId);
    // A webhook post does not unarchive a thread the way a bot message does.
    if (thread.archived) await thread.setArchived(false);
    await hook.send({ content, username: name.slice(0, 80), threadId, allowedMentions: { parse: [] } });
  }

  async postInThread(threadId: string, content: string): Promise<void> {
    await (await this.thread(threadId)).send({ content, allowedMentions: NO_PINGS });
  }

  async setPostArchived(threadId: string, archived: boolean): Promise<void> {
    const thread = await this.thread(threadId);
    if (thread.archived !== archived) await thread.setArchived(archived);
  }
}
