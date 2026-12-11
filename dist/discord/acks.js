import { splitMessage } from "./chat.js";
import { report } from "../output/report.js";
/**
 * Acknowledging the owner's messages (first run: "the lack of a way for me to know if it was
 * responding to me made it feel slow"). 👀 the moment Orchid has it; a one-line note if it waits
 * behind something; "typing…" while the orchestrator works on it; then the answer as a reply to
 * the message and 👀 swapped for ✅ (⚠️ when the turn failed; #alerts says why).
 */
export const SEEN = "👀";
export const DONE = "✅";
export const FAILED = "⚠️";
export class MessageAcks {
    client;
    options;
    open = new Set();
    constructor(client, options = {}) {
        this.client = client;
        this.options = options;
    }
    /** 👀 on the owner's message. */
    async seen(m) {
        await this.client.addReaction?.(m.channelId, m.id, SEEN).catch(() => { });
    }
    /** Swap 👀 for the outcome. */
    async settle(m, emoji) {
        await this.client.removeReaction?.(m.channelId, m.id, SEEN).catch(() => { });
        await this.client.addReaction?.(m.channelId, m.id, emoji).catch(() => { });
    }
    /** Back to 👀: the owner edited a message that was already handled. */
    async again(m) {
        for (const e of [DONE, FAILED])
            await this.client.removeReaction?.(m.channelId, m.id, e).catch(() => { });
        await this.seen(m);
    }
    /** A short reply to the owner's message, linked to it by Discord's Reply. */
    async replyTo(m, text) {
        const chunks = splitMessage(text);
        for (const [i, chunk] of chunks.entries()) {
            await this.client.send(m.channelId, chunk, i === 0 ? { replyTo: m.id } : undefined).catch((err) => report("diagnostic", `Discord reply failed: ${err.message}`, { severity: "error" }));
        }
    }
    /**
     * Follow a message the orchestrator got through to its answer. `post` puts the answer in Discord
     * (default: a reply to the message); the reaction settles once it is there.
     */
    follow(m, ticket, queuedLine, post) {
        const run = (async () => {
            if (ticket.queued && queuedLine)
                await this.replyTo(m, queuedLine);
            let typing;
            let finished = false;
            void ticket.started.then(() => {
                if (finished || !this.client.sendTyping)
                    return;
                const tick = () => void this.client.sendTyping(m.channelId).catch(() => { });
                tick();
                typing = setInterval(tick, this.options.typingMs ?? 8000);
                typing.unref?.();
            });
            const result = await ticket.done;
            finished = true;
            if (typing)
                clearInterval(typing);
            if (result.stopped)
                return; // Orchid stopped mid-turn: the message is sent again after the restart
            if (result.reply)
                await (post ? post(result.reply) : this.replyTo(m, result.reply)).catch((err) => report("diagnostic", `posting the answer failed: ${err.message}`, { severity: "error" }));
            await this.settle(m, result.ok ? DONE : FAILED);
        })();
        this.open.add(run);
        void run.finally(() => this.open.delete(run));
        return run;
    }
    /** Every acknowledgement under way, for tests and a clean stop. */
    async idle() {
        await Promise.all([...this.open]);
    }
}
