import type { ChatClient, ChatMessage, MessageHandler } from "./chat.js";

export interface SentMessage {
  id: string;
  channelId: string;
  content: string;
}

/**
 * In-memory stand-in for Discord. Tests drive it with `deliver()` and read
 * what the bot posted from `sent`.
 */
export class FakeChatClient implements ChatClient {
  readonly sent: SentMessage[] = [];
  connected = false;
  private readonly handlers: MessageHandler[] = [];
  private readonly channels: Map<string, string>;
  private nextId = 1;

  constructor(channels: Record<string, string> = { inbox: "c-inbox" }) {
    this.channels = new Map(Object.entries(channels));
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async resolveChannel(name: string): Promise<string> {
    const id = this.channels.get(name.replace(/^#/, ""));
    if (!id) throw new Error(`No channel named #${name}`);
    return id;
  }

  async send(channelId: string, content: string): Promise<{ id: string }> {
    if (!this.connected) throw new Error("Not connected");
    const id = `m${this.nextId++}`;
    this.sent.push({ id, channelId, content });
    return { id };
  }

  onMessage(handler: MessageHandler): void {
    this.handlers.push(handler);
  }

  /** Simulate a message arriving from Discord. Resolves after all handlers finish. */
  async deliver(message: Partial<ChatMessage> & Pick<ChatMessage, "authorId" | "content">): Promise<void> {
    const full: ChatMessage = {
      id: `in${this.nextId++}`,
      channelId: this.channels.get("inbox") ?? "",
      authorIsBot: false,
      ...message,
    };
    for (const handler of this.handlers) await handler(full);
  }
}
