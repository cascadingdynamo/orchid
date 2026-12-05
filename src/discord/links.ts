import type { ChatClient } from "./chat.js";

/** The forge's web pages; undefined when the project has no forge. */
export interface WebLinks {
  issueUrl(n: number): string;
  pullUrl(n: number): string;
}

/**
 * Every link Orchid puts in Discord, made in one place: jump links to earlier messages and
 * forum threads, and the forge's issue and PR pages. A message about a question, task, stream,
 * PR or issue links to its source; without a URL (a client or project that has none) the
 * label stands alone. URLs go in <...> so Discord shows no preview card under them.
 */
export class Links {
  constructor(
    private readonly client: Pick<ChatClient, "messageUrl">,
    private readonly web?: WebLinks,
  ) {}

  private md(label: string, url: string | undefined): string {
    return url ? `[${label}](<${url}>)` : label;
  }

  messageUrl(channelId: string | undefined, messageId: string | null | undefined): string | undefined {
    if (!channelId || !messageId || messageId === "push-fallback") return undefined;
    return this.client.messageUrl?.(channelId, messageId);
  }

  /** A label that jumps to a message. */
  message(label: string, channelId: string | undefined, messageId: string | null | undefined): string {
    return this.md(label, this.messageUrl(channelId, messageId));
  }

  /** A forum thread: its first message has the thread's id. */
  thread(label: string, threadId: string | undefined): string {
    return this.message(label, threadId, threadId);
  }

  issue(n: number, label = `#${n}`): string {
    return this.md(label, this.web?.issueUrl(n));
  }

  pr(n: number, label = `PR #${n}`): string {
    return this.md(label, this.web?.pullUrl(n));
  }
}
