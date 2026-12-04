import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type Webhook,
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder,
  type ForumChannel,
  type Message,
} from "discord.js";
import type {
  Button,
  ButtonHandler,
  ChatClient,
  CommandHandler,
  Forum,
  MessageHandler,
  SlashCommand,
} from "./chat.js";
import { guildAccessMessage } from "./invite.js";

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

  constructor(
    private readonly token: string,
    private readonly guildId: string,
  ) {
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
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

  async send(channelId: string, content: string): Promise<{ id: string }> {
    const sent = await (await this.textChannel(channelId)).send(content);
    return { id: sent.id };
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
    const sent = await (await this.textChannel(channelId)).send({ content, components: rows(buttons) });
    return { id: sent.id };
  }

  async editMessage(channelId: string, messageId: string, content: string, buttons?: Button[]): Promise<void> {
    const channel = await this.textChannel(channelId);
    if (!("messages" in channel)) throw new Error(`Channel ${channelId} has no messages`);
    const message = await channel.messages.fetch(messageId);
    await message.edit(buttons ? { content, components: rows(buttons) } : { content });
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
        }),
      ).catch((err) => console.error("message handler failed:", err));
    });
  }

  onButton(handler: ButtonHandler): void {
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!interaction.isButton() || interaction.guildId !== this.guildId) return;
      void Promise.resolve(
        handler({
          customId: interaction.customId,
          userId: interaction.user.id,
          channelId: interaction.channelId,
          messageId: interaction.message.id,
          reply: async (text) => {
            await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
          },
        }),
      ).catch((err) => console.error("button handler failed:", err));
    });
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
      void Promise.resolve(
        handler({
          name: interaction.options.getSubcommand(),
          userId: interaction.user.id,
          channelId: interaction.channelId,
          options,
          reply: async (text, opts) => {
            await interaction.reply({ content: text.slice(0, 2000), flags: opts?.ephemeral ? MessageFlags.Ephemeral : undefined });
          },
        }),
      ).catch((err) => console.error("command handler failed:", err));
    });
  }

  private async forumChannel(id: string): Promise<ForumChannel> {
    const channel = await this.client.channels.fetch(id);
    if (!channel || channel.type !== ChannelType.GuildForum) throw new Error(`Channel ${id} is not a forum`);
    return channel;
  }

  async createChannel(name: string, kind: "text" | "forum"): Promise<string> {
    const guild = await this.client.guilds.fetch(this.guildId);
    try {
      const channel = await guild.channels.create({ name, type: kind === "forum" ? ChannelType.GuildForum : ChannelType.GuildText });
      return channel.id;
    } catch (err) {
      const why = (err as Error).message;
      if (kind === "forum") throw new Error(`Could not create forum ${name} (${why}). Forums need Community mode: Server Settings, Enable Community.`);
      throw new Error(`Could not create #${name} (${why}). The bot needs Manage Channels.`);
    }
  }

  async resolveForum(name: string, tagNames: string[]): Promise<Forum> {
    const match = (await this.guildChannels()).find((c) => c?.name === name && c.type === ChannelType.GuildForum);
    if (!match) throw new Error(`No forum channel named ${name}; turn on Community mode and create it`);
    let forum = await this.forumChannel(match.id);
    const missing = tagNames.filter((t) => !forum.availableTags.some((x) => x.name === t));
    if (missing.length) {
      forum = await forum.setAvailableTags([...forum.availableTags, ...missing.map((name) => ({ name }))]);
    }
    return { id: forum.id, tags: Object.fromEntries(forum.availableTags.map((t) => [t.name, t.id])) };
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
    await (await this.thread(threadId)).setAppliedTags(tagIds);
  }

  async sendFile(channelId: string, content: string, file: { path: string; name: string }): Promise<{ id: string }> {
    const sent = await (await this.textChannel(channelId)).send({ content, files: [{ attachment: file.path, name: file.name }], allowedMentions: { parse: [] } });
    return { id: sent.id };
  }

  async postFileInThread(threadId: string, content: string, file: { path: string; name: string }): Promise<void> {
    await (await this.thread(threadId)).send({ content, files: [{ attachment: file.path, name: file.name }], allowedMentions: { parse: [] } });
  }

  async postInThread(threadId: string, content: string): Promise<void> {
    await (await this.thread(threadId)).send(content);
  }

  async setPostArchived(threadId: string, archived: boolean): Promise<void> {
    const thread = await this.thread(threadId);
    if (thread.archived !== archived) await thread.setArchived(archived);
  }
}
