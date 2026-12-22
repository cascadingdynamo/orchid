/**
 * The narrow slice of Discord that Orchid uses. The discord.js adapter and the
 * in-memory fake both implement it, so bot logic is tested without a network.
 */

/** A file attached to a message. */
export interface ChatAttachment {
  id: string;
  name: string;
  /** Bytes. */
  size: number;
  url: string;
  contentType?: string;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorIsBot: boolean;
  content: string;
  /** The message this one replies to (Discord's Reply), if any. */
  replyToId?: string;
  /** Files attached to it (screenshots, logs). */
  attachments?: ChatAttachment[];
}

export type MessageHandler = (message: ChatMessage) => void | Promise<void>;

export interface Button {
  /** Custom id sent back when pressed. At most 100 characters. */
  id: string;
  label: string;
  style?: "primary" | "secondary" | "success" | "danger";
}

export interface ButtonPress {
  /** Discord's id for the interaction: recorded with the owner decision it applied (src/authority/applied.ts). */
  interactionId?: string;
  customId: string;
  userId: string;
  channelId: string;
  messageId: string;
  /**
   * Reply to the presser only. Only for a problem or a next step: the pressed message's own edit is
   * the confirmation. A press with no reply is acknowledged silently by the adapter.
   */
  reply(text: string): Promise<void>;
  /** Open a one-field form instead of replying; its submission arrives through `onFormSubmit`. */
  showForm?(form: ChatForm): Promise<void>;
}
export type ButtonHandler = (press: ButtonPress) => void | Promise<void>;

export interface ChatForm {
  /** Custom id sent back with the submission. */
  id: string;
  title: string;
  label: string;
  /** Prefilled text. */
  value?: string;
}

export interface FormSubmit {
  /** Discord's id for the interaction: recorded with the owner decision it applied (src/authority/applied.ts). */
  interactionId?: string;
  customId: string;
  userId: string;
  /** Where the form was opened (the pressed message's channel), so only that channel's project takes it. */
  channelId?: string;
  value: string;
  reply(text: string): Promise<void>;
}

export interface SelectChoice {
  /** Discord's id for the interaction: recorded with the owner decision it applied (src/authority/applied.ts). */
  interactionId?: string;
  customId: string;
  userId: string;
  channelId: string;
  messageId: string;
  values: string[];
  reply(text: string): Promise<void>;
}

export interface PollVote {
  channelId: string;
  messageId: string;
  userId: string;
  /** 0-based index into the poll's answers. */
  answer: number;
}

export interface Reaction {
  channelId: string;
  messageId: string;
  userId: string;
  emoji: string;
}

export interface SlashCommandOption {
  name: string;
  description: string;
  type: "string" | "integer";
  required?: boolean;
}

export interface SlashCommand {
  name: string;
  description: string;
  options?: SlashCommandOption[];
}

/** A compact Discord embed: a title, short fields and a footer. */
export interface Embed {
  title: string;
  fields: { name: string; value: string }[];
  footer?: string;
}

export interface ReplyOptions {
  ephemeral?: boolean;
  embeds?: Embed[];
}

export interface CommandInvocation {
  /** Discord's id for the interaction: recorded with the owner decision it applied (src/authority/applied.ts). */
  interactionId?: string;
  name: string;
  userId: string;
  channelId: string;
  options: Record<string, string | number | undefined>;
  /**
   * Reply to the command. Visible only to the caller when `ephemeral` is set. Each of `embeds` is
   * one page: the first goes with the reply, the rest follow as separate messages.
   */
  reply(text: string, options?: ReplyOptions): Promise<void>;
}
export type CommandHandler = (command: CommandInvocation) => void | Promise<void>;

export interface Forum {
  id: string;
  /** Tag name to tag id. */
  tags: Record<string, string>;
}

export type ChannelKind = "text" | "forum" | "category";

export interface ChannelInfo {
  id: string;
  name: string;
  kind: ChannelKind | "other";
  /** The category it sits in. */
  parentId?: string;
}

export interface ChatClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Find a text channel by name (without the leading #) and return its id. */
  resolveChannel(name: string): Promise<string>;
  /** The bot's own name once connected, for the startup log. */
  botName?(): string | undefined;
  /** `replyTo` sends it as a Discord reply to that message, so it links back to it. */
  /** Pings only the users in `mention`; nothing else in the text (an @everyone, a role, a user) pings. */
  send(channelId: string, content: string, options?: { replyTo?: string; mention?: string[] }): Promise<{ id: string }>;
  /** A link that jumps to a message (https://discord.com/channels/<guild>/<channel>/<message>). */
  messageUrl?(channelId: string, messageId: string): string;
  /** Remove the bot's own reaction, to swap 👀 for ✅. */
  removeReaction?(channelId: string, messageId: string, emoji: string): Promise<void>;
  /** "Orchid is typing…" in a channel; Discord shows it for about 10 seconds. */
  sendTyping?(channelId: string): Promise<void>;
  /** The bot's status line under its name in the member list. */
  setStatus?(text: string): void;
  /**
   * Send under another display name (a stream's), through a channel webhook. Optional:
   * without it, or when it fails, the bot sends as itself with the name in front.
   */
  sendAs?(channelId: string, name: string, content: string): Promise<{ id: string }>;
  onMessage(handler: MessageHandler): void;
  /** Save an attachment to `file`. Optional: without it attachments are named, not saved. */
  downloadAttachment?(attachment: ChatAttachment, file: string): Promise<void>;
  /** A message's text or attachments were edited (not an embed or a link preview appearing). Optional. */
  onMessageEdit?(handler: MessageHandler): void;

  sendWithButtons(channelId: string, content: string, buttons: Button[]): Promise<{ id: string }>;
  /** Replace a message's text; `buttons: []` removes its buttons. */
  editMessage(channelId: string, messageId: string, content: string, buttons?: Button[]): Promise<void>;
  /** Send a message with one file attached (an agent's screenshot). */
  sendFile?(channelId: string, content: string, file: { path: string; name: string }): Promise<{ id: string }>;
  /** Post in a forum thread with one file attached. */
  postFileInThread?(threadId: string, content: string, file: { path: string; name: string }): Promise<void>;
  /**
   * Post in a forum thread with up to 10 files attached. `silent` sends it without a push or a
   * sound (Discord's suppress-notifications flag): it is there to look at, not to answer.
   */
  postFilesInThread?(threadId: string, content: string, files: { path: string; name: string }[], options?: { silent?: boolean }): Promise<{ id: string }>;
  /**
   * The most a file upload in this channel or thread may weigh, in bytes, as far as the server
   * says (its boost tier). Optional: without it, Discord's "too large" rejection is the signal.
   */
  uploadLimit?(channelId: string): Promise<number | undefined>;
  /** Pin a message, so the board stays at hand. Optional, and best effort: it needs Pin Messages. */
  pinMessage?(channelId: string, messageId: string): Promise<void>;
  onButton(handler: ButtonHandler): void;

  // Optional controls. Orchid picks which one a question gets (src/ledger/questions.ts); a
  // client without one falls back to buttons and /orchid answer.
  /** A message with a dropdown of up to 25 options. */
  sendWithSelect?(channelId: string, content: string, select: { id: string; placeholder: string; options: string[] }): Promise<{ id: string }>;
  onSelect?(handler: (choice: SelectChoice) => void | Promise<void>): void;
  onFormSubmit?(handler: (form: FormSubmit) => void | Promise<void>): void;
  /** A native poll; `hours` is its duration. */
  sendPoll?(channelId: string, question: string, answers: string[], hours: number, multi: boolean): Promise<{ id: string }>;
  /** Vote counts per answer, in order. */
  pollResults?(channelId: string, messageId: string): Promise<number[]>;
  endPoll?(channelId: string, messageId: string): Promise<void>;
  onPollVote?(handler: (vote: PollVote) => void | Promise<void>): void;
  addReaction?(channelId: string, messageId: string, emoji: string): Promise<void>;
  onReaction?(handler: (reaction: Reaction) => void | Promise<void>): void;
  /** A server scheduled event (an external one, at a place named by text). Needs Manage Events. */
  createScheduledEvent?(event: { name: string; start: string; end: string; description: string; location: string }): Promise<{ id: string }>;

  /** Register slash commands for the one configured server only. */
  registerCommands(commands: SlashCommand[]): Promise<void>;
  onCommand(handler: CommandHandler): void;

  /**
   * Create a text channel, a forum or a category and return its id, inside `parentId` (a
   * category) when given. Optional; needs Manage Channels, and a forum needs Community mode.
   */
  createChannel?(name: string, kind: ChannelKind, parentId?: string): Promise<string>;
  /** A channel by id, or undefined when it no longer exists. Lets Orchid keep ids instead of names. */
  channelInfo?(id: string): Promise<ChannelInfo | undefined>;
  /** Find a category by name and return its id. */
  resolveCategory?(name: string): Promise<string>;
  /** Every channel and category on the server, to find a project's channels inside its own category only. */
  listChannels?(): Promise<ChannelInfo[]>;
  /** The server's id: projects on different servers never share claims. */
  serverId?(): string;
  /**
   * Serve only interactions whose channel one of the added scopes accepts. Others are left
   * unacknowledged for the Orchid that owns their channel (another process on the same bot token);
   * Discord takes one acknowledgement per interaction. Without any scope every interaction is served.
   */
  addScope?(accepts: (channelId: string) => Promise<boolean>): void;
  /** Put a channel in a category. */
  moveChannel?(id: string, parentId: string): Promise<void>;
  /** A forum by id, creating any of `tagNames` it lacks. */
  forumById?(id: string, tagNames: string[]): Promise<Forum>;

  /** Find a forum channel by name, creating any of `tagNames` it lacks. */
  resolveForum(name: string, tagNames: string[]): Promise<Forum>;
  createForumPost(forumId: string, title: string, content: string, tagIds: string[]): Promise<{ threadId: string }>;
  setPostTags(threadId: string, tagIds: string[]): Promise<void>;
  postInThread(threadId: string, content: string): Promise<void>;
  /**
   * A forum post, and posts in its thread, under another display name (a stream's), through
   * the forum's webhook. Optional: without them, or when they fail, the bot posts as itself.
   */
  createForumPostAs?(forumId: string, name: string, title: string, content: string, tagIds: string[]): Promise<{ threadId: string }>;
  postInThreadAs?(threadId: string, name: string, content: string): Promise<void>;
  setPostArchived(threadId: string, archived: boolean): Promise<void>;
}

/** Discord's message length limit. */
export const MAX_MESSAGE = 2000;

/** Discord API error codes Orchid reacts to (discord.js puts them on the error as `code`). */
export const DISCORD_ERRORS = { unknownChannel: 10003, unknownMessage: 10008, missingAccess: 50001, missingPermissions: 50013, archivedThread: 50083 } as const;

/** The Discord API error code and HTTP status on an error, when it has them. */
export function discordError(err: unknown): { code?: number; status?: number } {
  const e = (err ?? {}) as { code?: unknown; status?: unknown };
  return { code: typeof e.code === "number" ? e.code : undefined, status: typeof e.status === "number" ? e.status : undefined };
}

/** Whether Discord refused an edit for good: the message is gone, or is another bot's (this one was replaced). Not a rate limit, an outage or a network error. */
export function cantEdit(err: unknown): boolean {
  const { code, status } = discordError(err);
  return code === DISCORD_ERRORS.unknownMessage || (status !== undefined && status >= 400 && status < 500 && status !== 429);
}

/**
 * splitMessage, for text with ``` blocks: a block cut in two is closed in one message and opened again in
 * the next, and a line cut in two says so, so no half of it reads as a line of its own (#707).
 */
export function splitFenced(text: string, max = MAX_MESSAGE): string[] {
  const goesOn = "\n-# This line goes on in the next message.";
  let open = false;
  let at = 0;
  return splitMessage(text, max - goesOn.length - 8).map((part) => {
    at += part.length;
    // The message before closed the block already, so its own closing line is not needed again.
    const closed = open && part.startsWith("```");
    const chunk = closed ? part.replace(/^```\n?/, "") : part;
    if (closed) open = false;
    const start = open ? "```\n" : "";
    if ((chunk.match(/^```/gm) ?? []).length % 2) open = !open;
    const midLine = at < text.length && text[at] !== "\n";
    if (!midLine) at++;
    return `${start}${chunk}${open ? "\n```" : ""}${midLine ? goesOn : ""}`;
  });
}

/** Split long text into chunks Discord accepts, preferring line breaks. */
export function splitMessage(text: string, max = MAX_MESSAGE): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}
