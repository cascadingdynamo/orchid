import type {
  Button,
  ButtonHandler,
  ChatClient,
  ChatMessage,
  CommandHandler,
  Forum,
  MessageHandler,
  SlashCommand,
} from "./chat.js";

export interface SentMessage {
  id: string;
  channelId: string;
  content: string;
  buttons?: Button[];
  /** The display name it was sent under, for `sendAs`. */
  as?: string;
  /** An attached file, for `sendFile`. */
  file?: string;
}

export interface FakePost {
  threadId: string;
  forumId: string;
  title: string;
  tagIds: string[];
  archived: boolean;
  messages: string[];
  /** Files attached in the thread, by name. */
  files: string[];
}

/**
 * In-memory stand-in for Discord. Tests drive it with `deliver()`, `press()` and
 * `command()`, and read what the bot did from `sent`, `posts` and `replies`.
 */
export class FakeChatClient implements ChatClient {
  readonly sent: SentMessage[] = [];
  readonly posts: FakePost[] = [];
  readonly replies: { text: string; ephemeral: boolean }[] = [];
  commands: SlashCommand[] = [];
  connected = false;
  /** When set, every send fails, as if Discord were down. */
  failSends = false;
  private readonly handlers: MessageHandler[] = [];
  private readonly buttonHandlers: ButtonHandler[] = [];
  private readonly commandHandlers: CommandHandler[] = [];
  private readonly channels: Map<string, string>;
  private readonly forums = new Map<string, Forum>();
  private nextId = 1;

  constructor(channels: Record<string, string> = { inbox: "c-inbox" }, forums: string[] = []) {
    this.channels = new Map(Object.entries(channels));
    for (const name of forums) this.forums.set(name, { id: `f-${name}`, tags: {} });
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

  private check(): void {
    if (!this.connected) throw new Error("Not connected");
    if (this.failSends) throw new Error("Discord is unavailable");
  }

  async send(channelId: string, content: string): Promise<{ id: string }> {
    this.check();
    const id = `m${this.nextId++}`;
    this.sent.push({ id, channelId, content });
    return { id };
  }

  async sendAs(channelId: string, name: string, content: string): Promise<{ id: string }> {
    const sent = await this.send(channelId, content);
    this.sent.find((m) => m.id === sent.id)!.as = name;
    return sent;
  }

  async sendWithButtons(channelId: string, content: string, buttons: Button[]): Promise<{ id: string }> {
    this.check();
    const id = `m${this.nextId++}`;
    this.sent.push({ id, channelId, content, buttons });
    return { id };
  }

  async editMessage(channelId: string, messageId: string, content: string, buttons?: Button[]): Promise<void> {
    this.check();
    const msg = this.sent.find((m) => m.id === messageId && m.channelId === channelId);
    if (!msg) throw new Error(`No message ${messageId}`);
    msg.content = content;
    if (buttons) msg.buttons = buttons;
  }

  readonly pinned: string[] = [];

  async pinMessage(_channelId: string, messageId: string): Promise<void> {
    this.check();
    this.pinned.push(messageId);
  }

  onMessage(handler: MessageHandler): void {
    this.handlers.push(handler);
  }

  onButton(handler: ButtonHandler): void {
    this.buttonHandlers.push(handler);
  }

  async registerCommands(commands: SlashCommand[]): Promise<void> {
    this.commands = commands;
  }

  onCommand(handler: CommandHandler): void {
    this.commandHandlers.push(handler);
  }

  /** When set, creating a forum fails, as on a server without Community mode. */
  noCommunity = false;

  async createChannel(name: string, kind: "text" | "forum"): Promise<string> {
    if (kind === "forum") {
      if (this.noCommunity) throw new Error("Forum channels need Community mode");
      this.forums.set(name, { id: `f-${name}`, tags: {} });
      return `f-${name}`;
    }
    this.channels.set(name, `c-${name}`);
    return `c-${name}`;
  }

  async resolveForum(name: string, tagNames: string[]): Promise<Forum> {
    const forum = this.forums.get(name);
    if (!forum) throw new Error(`No forum named ${name}`);
    for (const tag of tagNames) forum.tags[tag] ??= `tag-${tag}`;
    return forum;
  }

  async createForumPost(forumId: string, title: string, content: string, tagIds: string[]): Promise<{ threadId: string }> {
    this.check();
    const threadId = `t${this.nextId++}`;
    this.posts.push({ threadId, forumId, title, tagIds, archived: false, messages: [content], files: [] });
    return { threadId };
  }

  private post(threadId: string): FakePost {
    const p = this.posts.find((x) => x.threadId === threadId);
    if (!p) throw new Error(`No post ${threadId}`);
    return p;
  }

  async setPostTags(threadId: string, tagIds: string[]): Promise<void> {
    this.check();
    this.post(threadId).tagIds = tagIds;
  }

  async sendFile(channelId: string, content: string, file: { path: string; name: string }): Promise<{ id: string }> {
    const sent = await this.send(channelId, content);
    this.sent.find((m) => m.id === sent.id)!.file = file.name;
    return sent;
  }

  async postFileInThread(threadId: string, content: string, file: { path: string; name: string }): Promise<void> {
    this.check();
    this.post(threadId).messages.push(content);
    this.post(threadId).files.push(file.name);
  }

  async postInThread(threadId: string, content: string): Promise<void> {
    this.check();
    this.post(threadId).messages.push(content);
  }

  async setPostArchived(threadId: string, archived: boolean): Promise<void> {
    this.check();
    this.post(threadId).archived = archived;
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

  /** Simulate a button press on a message the bot sent. */
  async press(messageId: string, customId: string, userId: string): Promise<void> {
    const msg = this.sent.find((m) => m.id === messageId);
    for (const handler of this.buttonHandlers) {
      await handler({
        customId,
        userId,
        channelId: msg?.channelId ?? "",
        messageId,
        reply: async (text) => {
          this.replies.push({ text, ephemeral: true });
        },
      });
    }
  }

  /** Simulate a slash command. Returns the replies it produced. */
  async command(
    name: string,
    userId: string,
    options: Record<string, string | number> = {},
    channel = "inbox",
  ): Promise<string[]> {
    const before = this.replies.length;
    for (const handler of this.commandHandlers) {
      await handler({
        name,
        userId,
        channelId: this.channels.get(channel) ?? "",
        options,
        reply: async (text, opts) => {
          this.replies.push({ text, ephemeral: Boolean(opts?.ephemeral) });
        },
      });
    }
    return this.replies.slice(before).map((r) => r.text);
  }

  inChannel(name: string): SentMessage[] {
    const id = this.channels.get(name);
    return this.sent.filter((m) => m.channelId === id);
  }
}
