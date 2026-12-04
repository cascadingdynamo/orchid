import { ChannelType, Client, Events, GatewayIntentBits, type Message } from "discord.js";
import type { ChatClient, MessageHandler } from "./chat.js";

/**
 * ChatClient backed by discord.js. Not covered by the offline tests; exercise it
 * locally with `npm run bot`.
 *
 * Echoing a reply needs the Message Content privileged intent, which must also be
 * switched on for the bot in the Discord developer portal.
 */
export class DiscordJsChatClient implements ChatClient {
  private readonly client: Client;

  constructor(
    private readonly token: string,
    private readonly guildId: string,
  ) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
    });
  }

  async connect(): Promise<void> {
    const ready = new Promise<void>((resolve) => this.client.once(Events.ClientReady, () => resolve()));
    await this.client.login(this.token);
    await ready;
  }

  async disconnect(): Promise<void> {
    await this.client.destroy();
  }

  async resolveChannel(name: string): Promise<string> {
    const guild = await this.client.guilds.fetch(this.guildId);
    const channels = await guild.channels.fetch();
    const wanted = name.replace(/^#/, "");
    const match = channels.find((c) => c?.name === wanted && c.type === ChannelType.GuildText);
    if (!match) throw new Error(`No text channel named #${wanted} in guild ${this.guildId}`);
    return match.id;
  }

  async send(channelId: string, content: string): Promise<{ id: string }> {
    const channel = await this.client.channels.fetch(channelId);
    if (!channel || channel.type !== ChannelType.GuildText) {
      throw new Error(`Channel ${channelId} is not a text channel`);
    }
    const sent = await channel.send(content);
    return { id: sent.id };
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
}
