import type { HumanTicket } from "../supervisor/supervisor.js";
import { splitMessage, type ChatClient, type ChatMessage } from "./chat.js";

/**
 * Acknowledging the owner's messages (first run: "the lack of a way for me to know if it was
 * responding to me made it feel slow"). 👀 the moment Orchid has it; a one-line note if it waits
 * behind something; "typing…" while the orchestrator works on it; then the answer as a reply to
 * the message and 👀 swapped for ✅ (⚠️ when the turn failed; #alerts says why).
 */

export const SEEN = "👀";
export const DONE = "✅";
export const FAILED = "⚠️";

export interface AckOptions {
  /** How often to renew "typing…" (Discord shows it for about 10 seconds). */
  typingMs?: number;
}

export class MessageAcks {
  private readonly open = new Set<Promise<void>>();

  constructor(
    private readonly client: ChatClient,
    private readonly options: AckOptions = {},
  ) {}

  /** 👀 on the owner's message. */
  async seen(m: Pick<ChatMessage, "channelId" | "id">): Promise<void> {
    await this.client.addReaction?.(m.channelId, m.id, SEEN).catch(() => {});
  }

  /** Swap 👀 for the outcome. */
  async settle(m: Pick<ChatMessage, "channelId" | "id">, emoji: string): Promise<void> {
    await this.client.removeReaction?.(m.channelId, m.id, SEEN).catch(() => {});
    await this.client.addReaction?.(m.channelId, m.id, emoji).catch(() => {});
  }

  /** A short reply to the owner's message, linked to it by Discord's Reply. */
  async replyTo(m: Pick<ChatMessage, "channelId" | "id">, text: string): Promise<void> {
    const chunks = splitMessage(text);
    for (const [i, chunk] of chunks.entries()) {
      await this.client.send(m.channelId, chunk, i === 0 ? { replyTo: m.id } : undefined).catch((err) => console.error("Discord reply failed:", (err as Error).message));
    }
  }

  /** Follow a message the orchestrator got through to its answer. */
  follow(m: Pick<ChatMessage, "channelId" | "id">, ticket: HumanTicket, queuedLine: string | undefined): void {
    const run = (async () => {
      if (ticket.queued && queuedLine) await this.replyTo(m, queuedLine);
      let typing: ReturnType<typeof setInterval> | undefined;
      let finished = false;
      void ticket.started.then(() => {
        if (finished || !this.client.sendTyping) return;
        const tick = () => void this.client.sendTyping!(m.channelId).catch(() => {});
        tick();
        typing = setInterval(tick, this.options.typingMs ?? 8000);
        typing.unref?.();
      });
      const result = await ticket.done;
      finished = true;
      if (typing) clearInterval(typing);
      if (result.reply) await this.replyTo(m, result.reply);
      await this.settle(m, result.ok ? DONE : FAILED);
    })();
    this.open.add(run);
    void run.finally(() => this.open.delete(run));
  }

  /** Every acknowledgement under way, for tests and a clean stop. */
  async idle(): Promise<void> {
    await Promise.all([...this.open]);
  }
}
