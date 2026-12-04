/**
 * The narrow slice of Discord that Orchid uses. The discord.js adapter and the
 * in-memory fake both implement it, so bot logic is tested without a network.
 */

export interface ChatMessage {
  id: string;
  channelId: string;
  authorId: string;
  authorIsBot: boolean;
  content: string;
}

export type MessageHandler = (message: ChatMessage) => void | Promise<void>;

export interface ChatClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Find a text channel by name (without the leading #) and return its id. */
  resolveChannel(name: string): Promise<string>;
  send(channelId: string, content: string): Promise<{ id: string }>;
  onMessage(handler: MessageHandler): void;
}
