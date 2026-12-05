/** True only for a human message from the owner. Everything else is ignored. */
export function isFromOwner(message, ownerId) {
    return !message.authorIsBot && message.authorId === ownerId;
}
/**
 * Phase 1: post a hello to #inbox and echo the owner's replies there.
 */
export class HelloBot {
    client;
    options;
    inboxId;
    constructor(client, options) {
        this.client = client;
        this.options = options;
        if (!options.ownerId)
            throw new Error("ownerId is required");
    }
    async start() {
        await this.client.connect();
        this.inboxId = await this.client.resolveChannel(this.options.inboxChannel);
        this.client.onMessage((message) => this.handle(message));
        await this.client.send(this.inboxId, this.options.greeting ?? "Orchid is online. Reply here and I will echo it back.");
    }
    async stop() {
        await this.client.disconnect();
    }
    async handle(message) {
        if (!this.inboxId || message.channelId !== this.inboxId)
            return;
        if (!isFromOwner(message, this.options.ownerId))
            return;
        const text = message.content.trim();
        if (!text)
            return;
        await this.client.send(this.inboxId, `Echo: ${text}`);
    }
}
