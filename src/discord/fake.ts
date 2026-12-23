import { statSync, writeFileSync } from "node:fs";
import type {
  ChatAttachment,
  ChannelInfo,
  ChannelKind,
  Button,
  ButtonHandler,
  ChatClient,
  ChatMessage,
  CommandHandler,
  Forum,
  MessageHandler,
  SlashCommand,
  ChatForm,
  FormSubmit,
  PollVote,
  Reaction,
  SelectChoice,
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
  /** Users a `send` may ping (everything else in the text pings no one). */
  mention?: string[];
  select?: { id: string; placeholder: string; options: string[] };
  poll?: { question: string; answers: string[]; hours: number; multi: boolean; ended: boolean; votes: number[] };
  reactions?: string[];
  /** The message it replies to. */
  replyTo?: string;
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
  /** The display name each message was posted under (undefined: the bot itself). */
  authors: (string | undefined)[];
  /** Messages posted with files through `postFilesInThread`, with their ids and whether they were silent. */
  uploads?: { id: string; content: string; files: string[]; silent: boolean }[];
}

/**
 * In-memory stand-in for Discord. Tests drive it with `deliver()`, `press()` and
 * `command()`, and read what the bot did from `sent`, `posts` and `replies`.
 */
export class FakeChatClient implements ChatClient {
  readonly sent: SentMessage[] = [];
  readonly posts: FakePost[] = [];
  readonly replies: { text: string; ephemeral: boolean; embeds?: import("./chat.js").Embed[] }[] = [];
  commands: SlashCommand[] = [];
  connected = false;
  /** When set, every send fails, as if Discord were down. */
  failSends = false;
  private readonly handlers: MessageHandler[] = [];
  private readonly buttonHandlers: ButtonHandler[] = [];
  private readonly commandHandlers: CommandHandler[] = [];
  private readonly selectHandlers: ((c: SelectChoice) => void | Promise<void>)[] = [];
  private readonly formHandlers: ((f: FormSubmit) => void | Promise<void>)[] = [];
  private readonly voteHandlers: ((v: PollVote) => void | Promise<void>)[] = [];
  private readonly reactionHandlers: ((r: Reaction) => void | Promise<void>)[] = [];
  /** Forms opened by a button press. */
  readonly forms: ChatForm[] = [];
  readonly events: { name: string; start: string; end: string; description: string; location: string }[] = [];
  private readonly channels: Map<string, string>;
  private readonly forums = new Map<string, Forum>();
  private nextId = 1;
  private interactions = 0;

  /** Every channel by id, with its kind and category. */
  readonly info = new Map<string, ChannelInfo>();

  constructor(channels: Record<string, string> = { inbox: "c-inbox" }, forums: string[] = []) {
    this.channels = new Map(Object.entries(channels));
    for (const [name, id] of this.channels) this.info.set(id, { id, name, kind: "text" });
    for (const name of forums) {
      this.forums.set(name, { id: `f-${name}`, tags: {} });
      this.info.set(`f-${name}`, { id: `f-${name}`, name, kind: "forum" });
    }
  }

  /** Test helper: rename a channel, as the owner might in Discord. */
  renameChannel(id: string, name: string): void {
    const c = this.info.get(id);
    if (!c) throw new Error(`No channel ${id}`);
    const map = c.kind === "forum" ? this.forums : c.kind === "text" ? this.channels : undefined;
    if (map) {
      const value = map.get(c.name);
      map.delete(c.name);
      if (value !== undefined) (map as Map<string, unknown>).set(name, value);
    }
    c.name = name;
  }

  /** Test helper: delete a channel. */
  deleteChannel(id: string): void {
    const c = this.info.get(id);
    if (!c) return;
    this.info.delete(id);
    if (c.kind === "category") for (const x of this.info.values()) if (x.parentId === id) delete x.parentId;
    if (c.kind === "forum") this.forums.delete(c.name);
    if (c.kind === "text") this.channels.delete(c.name);
  }

  async channelInfo(id: string): Promise<ChannelInfo | undefined> {
    const c = this.info.get(id);
    if (c) return { ...c };
    // A thread: a forum post's, or one started on a message (Discord gives it the message's id).
    const post = this.posts.find((p) => p.threadId === id);
    if (post) return { id, name: post.title, kind: "other", parentId: post.forumId };
    const started = this.sent.find((m) => m.id === id);
    return started ? { id, name: "thread", kind: "other", parentId: started.channelId } : undefined;
  }

  async listChannels(): Promise<ChannelInfo[]> {
    return [...this.info.values()].map((c) => ({ ...c }));
  }

  /** The server's id, as `serverId()` reports it. */
  server = "g-fake";

  serverId(): string {
    return this.server;
  }

  async resolveCategory(name: string): Promise<string> {
    const c = [...this.info.values()].find((x) => x.kind === "category" && x.name === name);
    if (!c) throw new Error(`No category named ${name}`);
    return c.id;
  }

  async moveChannel(id: string, parentId: string): Promise<void> {
    const c = this.info.get(id);
    if (!c) throw new Error(`No channel ${id}`);
    c.parentId = parentId;
  }

  async forumById(id: string, tagNames: string[]): Promise<Forum> {
    const c = this.info.get(id);
    const forum = c?.kind === "forum" ? this.forums.get(c.name) : undefined;
    if (!forum) throw new Error(`Channel ${id} is not a forum`);
    for (const tag of tagNames) forum.tags[tag] ??= `tag-${tag}`;
    return forum;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  botName(): string | undefined {
    return this.connected ? "Orchid#0001" : undefined;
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

  /** When set, a send whose text matches waits for this promise first, as a slow Discord would. */
  sendGate?: { match: RegExp; until: Promise<void> };

  async send(channelId: string, content: string, options?: { replyTo?: string; mention?: string[] }): Promise<{ id: string }> {
    this.check();
    if (this.sendGate?.match.test(content)) await this.sendGate.until;
    const id = `m${this.nextId++}`;
    this.sent.push({ id, channelId, content, ...(options?.replyTo ? { replyTo: options.replyTo } : {}), ...(options?.mention ? { mention: options.mention } : {}) });
    return { id };
  }

  messageUrl(channelId: string, messageId: string): string {
    return `https://discord.com/channels/g-fake/${channelId}/${messageId}`;
  }

  /** Reactions the bot put on messages it did not send (the owner's), by message id. */
  readonly reactionsOn = new Map<string, string[]>();
  /** Typing indicators shown, by channel id. */
  readonly typing: string[] = [];
  /** The bot's status line, latest last. */
  readonly statuses: string[] = [];

  async removeReaction(_channelId: string, messageId: string, emoji: string): Promise<void> {
    const m = this.sent.find((x) => x.id === messageId);
    const list = m ? (m.reactions ??= []) : (this.reactionsOn.get(messageId) ?? []);
    const i = list.indexOf(emoji);
    if (i >= 0) list.splice(i, 1);
  }

  async sendTyping(channelId: string): Promise<void> {
    this.typing.push(channelId);
  }

  setStatus(text: string): void {
    if (this.statuses.at(-1) !== text) this.statuses.push(text);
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
    this.apiError(messageId);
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

  /** Attachment contents by url, for `downloadAttachment`; any other url saves a short text. */
  readonly files = new Map<string, string>();
  /** Attachment urls downloaded, in order. */
  readonly downloads: string[] = [];

  async downloadAttachment(attachment: ChatAttachment, file: string): Promise<void> {
    this.downloads.push(attachment.url);
    writeFileSync(file, this.files.get(attachment.url) ?? `contents of ${attachment.name}`);
  }

  private readonly editHandlers: MessageHandler[] = [];

  onMessageEdit(handler: MessageHandler): void {
    this.editHandlers.push(handler);
  }

  /** Simulate the owner editing a message they sent. */
  async editIncoming(message: ChatMessage): Promise<void> {
    for (const handler of this.editHandlers) await handler(message);
  }

  onButton(handler: ButtonHandler): void {
    this.buttonHandlers.push(handler);
  }

  async sendWithSelect(channelId: string, content: string, select: { id: string; placeholder: string; options: string[] }): Promise<{ id: string }> {
    const sent = await this.send(channelId, content);
    this.sent.find((m) => m.id === sent.id)!.select = select;
    return sent;
  }

  onSelect(handler: (c: SelectChoice) => void | Promise<void>): void {
    this.selectHandlers.push(handler);
  }

  onFormSubmit(handler: (f: FormSubmit) => void | Promise<void>): void {
    this.formHandlers.push(handler);
  }

  async sendPoll(channelId: string, question: string, answers: string[], hours: number, multi: boolean): Promise<{ id: string }> {
    const sent = await this.send(channelId, question);
    this.sent.find((m) => m.id === sent.id)!.poll = { question, answers, hours, multi, ended: false, votes: answers.map(() => 0) };
    return sent;
  }

  async pollResults(_channelId: string, messageId: string): Promise<number[]> {
    return [...(this.sent.find((m) => m.id === messageId)?.poll?.votes ?? [])];
  }

  async endPoll(_channelId: string, messageId: string): Promise<void> {
    const poll = this.sent.find((m) => m.id === messageId)?.poll;
    if (poll) poll.ended = true;
  }

  onPollVote(handler: (v: PollVote) => void | Promise<void>): void {
    this.voteHandlers.push(handler);
  }

  async addReaction(_channelId: string, messageId: string, emoji: string): Promise<void> {
    const m = this.sent.find((x) => x.id === messageId);
    if (m) (m.reactions ??= []).push(emoji);
    else this.reactionsOn.set(messageId, [...(this.reactionsOn.get(messageId) ?? []), emoji]);
  }

  onReaction(handler: (r: Reaction) => void | Promise<void>): void {
    this.reactionHandlers.push(handler);
  }

  async createScheduledEvent(event: { name: string; start: string; end: string; description: string; location: string }): Promise<{ id: string }> {
    this.events.push(event);
    return { id: `e${this.nextId++}` };
  }

  /** Discord gives each press, choice, form and command an id of its own. */
  private interactionId(): string {
    return `interaction-${++this.interactions}`;
  }

  /** Simulate picking from a dropdown. */
  async choose(messageId: string, values: string[], userId: string): Promise<void> {
    const msg = this.sent.find((m) => m.id === messageId);
    const interactionId = this.interactionId();
    for (const h of this.selectHandlers) {
      await h({ interactionId, customId: msg?.select?.id ?? "", userId, channelId: msg?.channelId ?? "", messageId, values, reply: async (text) => void this.replies.push({ text, ephemeral: true }) });
    }
  }

  /** Where each form was opened, by its custom id: a submission comes from the pressed message's channel. */
  private readonly formChannels = new Map<string, string>();

  /** Simulate submitting a form a button opened. */
  async submitForm(customId: string, value: string, userId: string): Promise<void> {
    const channelId = this.formChannels.get(customId);
    const interactionId = this.interactionId();
    for (const h of this.formHandlers) await h({ interactionId, customId, userId, value, ...(channelId ? { channelId } : {}), reply: async (text) => void this.replies.push({ text, ephemeral: true }) });
  }

  /** Simulate a poll vote. */
  async vote(messageId: string, answer: number, userId: string): Promise<void> {
    const msg = this.sent.find((m) => m.id === messageId);
    if (msg?.poll) msg.poll.votes[answer] = (msg.poll.votes[answer] ?? 0) + 1;
    for (const h of this.voteHandlers) await h({ channelId: msg?.channelId ?? "", messageId, userId, answer });
  }

  /** Simulate a reaction on a message. */
  async react(messageId: string, emoji: string, userId: string): Promise<void> {
    const msg = this.sent.find((m) => m.id === messageId);
    for (const h of this.reactionHandlers) await h({ channelId: msg?.channelId ?? "", messageId, userId, emoji });
  }

  async registerCommands(commands: SlashCommand[]): Promise<void> {
    this.commands = commands;
  }

  onCommand(handler: CommandHandler): void {
    this.commandHandlers.push(handler);
  }

  /** When set, creating a forum fails, as on a server without Community mode. */
  noCommunity = false;

  async createChannel(name: string, kind: ChannelKind, parentId?: string): Promise<string> {
    const fresh = (prefix: string) => {
      let id = `${prefix}-${name}`;
      for (let n = 2; this.info.has(id); n++) id = `${prefix}-${name}-${n}`;
      return id;
    };
    let id: string;
    if (kind === "forum") {
      if (this.noCommunity) throw new Error("Forum channels need Community mode");
      id = fresh("f");
      this.forums.set(name, { id, tags: {} });
    } else if (kind === "category") id = fresh("cat");
    else {
      id = fresh("c");
      this.channels.set(name, id);
    }
    this.info.set(id, { id, name, kind, ...(parentId ? { parentId } : {}) });
    return id;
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
    this.posts.push({ threadId, forumId, title, tagIds, archived: false, messages: [content], files: [], authors: [undefined] });
    return { threadId };
  }

  private post(threadId: string): FakePost {
    const p = this.posts.find((x) => x.threadId === threadId);
    if (!p) throw new Error(`No post ${threadId}`);
    return p;
  }

  /** Discord API errors to throw for a message or thread id, as discord.js does (code, HTTP status). */
  readonly apiErrors = new Map<string, { code?: number; status?: number; message?: string }>();
  /** Every setPostTags call, by thread id. */
  readonly tagCalls: string[] = [];

  private apiError(id: string): void {
    const e = this.apiErrors.get(id);
    if (e) throw Object.assign(new Error(e.message ?? `Discord API error ${e.code ?? e.status}`), { code: e.code, status: e.status });
  }

  async setPostTags(threadId: string, tagIds: string[]): Promise<void> {
    this.check();
    this.tagCalls.push(threadId);
    this.apiError(threadId);
    this.post(threadId).tagIds = tagIds;
  }

  async sendFile(channelId: string, content: string, file: { path: string; name: string }): Promise<{ id: string }> {
    const sent = await this.send(channelId, content);
    this.sent.find((m) => m.id === sent.id)!.file = file.name;
    return sent;
  }

  /** The upload limit the server reports (undefined: it says nothing), and the size Discord rejects above. */
  uploadLimitBytes?: number;
  rejectAboveBytes?: number;

  async uploadLimit(): Promise<number | undefined> {
    return this.uploadLimitBytes;
  }

  /** Discord refuses a file over its limit; the fake does the same with `rejectAboveBytes`. */
  private checkSize(file: { path: string }): void {
    if (this.rejectAboveBytes !== undefined && statSync(file.path).size > this.rejectAboveBytes) throw new Error("Request entity too large");
  }

  async postFileInThread(threadId: string, content: string, file: { path: string; name: string }): Promise<void> {
    this.check();
    this.checkSize(file);
    this.post(threadId).messages.push(content);
    this.post(threadId).authors.push(undefined);
    this.post(threadId).files.push(file.name);
  }

  async postFilesInThread(threadId: string, content: string, files: { path: string; name: string }[], options?: { silent?: boolean }): Promise<{ id: string }> {
    this.check();
    for (const f of files) this.checkSize(f);
    const post = this.post(threadId);
    const id = `m${this.nextId++}`;
    post.messages.push(content);
    post.authors.push(undefined);
    post.files.push(...files.map((f) => f.name));
    (post.uploads ??= []).push({ id, content, files: files.map((f) => f.name), silent: !!options?.silent });
    return { id };
  }

  async postInThread(threadId: string, content: string): Promise<void> {
    this.check();
    this.post(threadId).messages.push(content);
    this.post(threadId).authors.push(undefined);
  }

  /** When set, webhook posts fail, as without Manage Webhooks. */
  failWebhooks = false;

  async createForumPostAs(forumId: string, name: string, title: string, content: string, tagIds: string[]): Promise<{ threadId: string }> {
    if (this.failWebhooks) throw new Error("Missing Permissions");
    const r = await this.createForumPost(forumId, title, content, tagIds);
    this.post(r.threadId).authors[0] = name;
    return r;
  }

  async postInThreadAs(threadId: string, name: string, content: string): Promise<void> {
    if (this.failWebhooks) throw new Error("Missing Permissions");
    await this.postInThread(threadId, content);
    const p = this.post(threadId);
    p.authors[p.authors.length - 1] = name;
    p.archived = false;
  }

  async setPostArchived(threadId: string, archived: boolean): Promise<void> {
    this.check();
    this.post(threadId).archived = archived;
  }

  /** Simulate a message arriving from Discord. Resolves after all handlers finish; returns its id. */
  async deliver(message: Partial<ChatMessage> & Pick<ChatMessage, "authorId" | "content">): Promise<string> {
    const full: ChatMessage = {
      id: `in${this.nextId++}`,
      channelId: this.channels.get("inbox") ?? "",
      authorIsBot: false,
      ...message,
    };
    for (const handler of this.handlers) await handler(full);
    return full.id;
  }

  /** Simulate a button press on a message the bot sent. */
  async press(messageId: string, customId: string, userId: string): Promise<void> {
    const msg = this.sent.find((m) => m.id === messageId);
    const interactionId = this.interactionId();
    for (const handler of this.buttonHandlers) {
      await handler({
        interactionId,
        customId,
        userId,
        channelId: msg?.channelId ?? "",
        messageId,
        reply: async (text) => {
          this.replies.push({ text, ephemeral: true });
        },
        showForm: async (form) => {
          this.forms.push(form);
          if (msg) this.formChannels.set(form.id, msg.channelId);
        },
      });
    }
  }

  /** Simulate a slash command, in the channel named `channel` (or with that id). Returns the replies it produced. */
  async command(
    name: string,
    userId: string,
    options: Record<string, string | number> = {},
    channel = "inbox",
  ): Promise<string[]> {
    const before = this.replies.length;
    const channelId = this.channels.get(channel) ?? (this.info.has(channel) ? channel : "");
    const interactionId = this.interactionId();
    for (const handler of this.commandHandlers) {
      await handler({
        interactionId,
        name,
        userId,
        channelId,
        options,
        reply: async (text, opts) => {
          this.replies.push({ text, ephemeral: Boolean(opts?.ephemeral), ...(opts?.embeds ? { embeds: opts.embeds } : {}) });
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
