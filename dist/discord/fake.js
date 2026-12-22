import { statSync, writeFileSync } from "node:fs";
/**
 * In-memory stand-in for Discord. Tests drive it with `deliver()`, `press()` and
 * `command()`, and read what the bot did from `sent`, `posts` and `replies`.
 */
export class FakeChatClient {
    sent = [];
    posts = [];
    replies = [];
    commands = [];
    connected = false;
    /** When set, every send fails, as if Discord were down. */
    failSends = false;
    handlers = [];
    buttonHandlers = [];
    commandHandlers = [];
    selectHandlers = [];
    formHandlers = [];
    voteHandlers = [];
    reactionHandlers = [];
    /** Forms opened by a button press. */
    forms = [];
    events = [];
    channels;
    forums = new Map();
    nextId = 1;
    interactions = 0;
    /** Every channel by id, with its kind and category. */
    info = new Map();
    constructor(channels = { inbox: "c-inbox" }, forums = []) {
        this.channels = new Map(Object.entries(channels));
        for (const [name, id] of this.channels)
            this.info.set(id, { id, name, kind: "text" });
        for (const name of forums) {
            this.forums.set(name, { id: `f-${name}`, tags: {} });
            this.info.set(`f-${name}`, { id: `f-${name}`, name, kind: "forum" });
        }
    }
    /** Test helper: rename a channel, as the owner might in Discord. */
    renameChannel(id, name) {
        const c = this.info.get(id);
        if (!c)
            throw new Error(`No channel ${id}`);
        const map = c.kind === "forum" ? this.forums : c.kind === "text" ? this.channels : undefined;
        if (map) {
            const value = map.get(c.name);
            map.delete(c.name);
            if (value !== undefined)
                map.set(name, value);
        }
        c.name = name;
    }
    /** Test helper: delete a channel. */
    deleteChannel(id) {
        const c = this.info.get(id);
        if (!c)
            return;
        this.info.delete(id);
        if (c.kind === "category")
            for (const x of this.info.values())
                if (x.parentId === id)
                    delete x.parentId;
        if (c.kind === "forum")
            this.forums.delete(c.name);
        if (c.kind === "text")
            this.channels.delete(c.name);
    }
    async channelInfo(id) {
        const c = this.info.get(id);
        if (c)
            return { ...c };
        // A thread: a forum post's, or one started on a message (Discord gives it the message's id).
        const post = this.posts.find((p) => p.threadId === id);
        if (post)
            return { id, name: post.title, kind: "other", parentId: post.forumId };
        const started = this.sent.find((m) => m.id === id);
        return started ? { id, name: "thread", kind: "other", parentId: started.channelId } : undefined;
    }
    async listChannels() {
        return [...this.info.values()].map((c) => ({ ...c }));
    }
    /** The server's id, as `serverId()` reports it. */
    server = "g-fake";
    serverId() {
        return this.server;
    }
    async resolveCategory(name) {
        const c = [...this.info.values()].find((x) => x.kind === "category" && x.name === name);
        if (!c)
            throw new Error(`No category named ${name}`);
        return c.id;
    }
    async moveChannel(id, parentId) {
        const c = this.info.get(id);
        if (!c)
            throw new Error(`No channel ${id}`);
        c.parentId = parentId;
    }
    async forumById(id, tagNames) {
        const c = this.info.get(id);
        const forum = c?.kind === "forum" ? this.forums.get(c.name) : undefined;
        if (!forum)
            throw new Error(`Channel ${id} is not a forum`);
        for (const tag of tagNames)
            forum.tags[tag] ??= `tag-${tag}`;
        return forum;
    }
    async connect() {
        this.connected = true;
    }
    botName() {
        return this.connected ? "Orchid#0001" : undefined;
    }
    async disconnect() {
        this.connected = false;
    }
    async resolveChannel(name) {
        const id = this.channels.get(name.replace(/^#/, ""));
        if (!id)
            throw new Error(`No channel named #${name}`);
        return id;
    }
    check() {
        if (!this.connected)
            throw new Error("Not connected");
        if (this.failSends)
            throw new Error("Discord is unavailable");
    }
    /** When set, a send whose text matches waits for this promise first, as a slow Discord would. */
    sendGate;
    async send(channelId, content, options) {
        this.check();
        if (this.sendGate?.match.test(content))
            await this.sendGate.until;
        const id = `m${this.nextId++}`;
        this.sent.push({ id, channelId, content, ...(options?.replyTo ? { replyTo: options.replyTo } : {}), ...(options?.mention ? { mention: options.mention } : {}) });
        return { id };
    }
    messageUrl(channelId, messageId) {
        return `https://discord.com/channels/g-fake/${channelId}/${messageId}`;
    }
    /** Reactions the bot put on messages it did not send (the owner's), by message id. */
    reactionsOn = new Map();
    /** Typing indicators shown, by channel id. */
    typing = [];
    /** The bot's status line, latest last. */
    statuses = [];
    async removeReaction(_channelId, messageId, emoji) {
        const m = this.sent.find((x) => x.id === messageId);
        const list = m ? (m.reactions ??= []) : (this.reactionsOn.get(messageId) ?? []);
        const i = list.indexOf(emoji);
        if (i >= 0)
            list.splice(i, 1);
    }
    async sendTyping(channelId) {
        this.typing.push(channelId);
    }
    setStatus(text) {
        if (this.statuses.at(-1) !== text)
            this.statuses.push(text);
    }
    async sendAs(channelId, name, content) {
        const sent = await this.send(channelId, content);
        this.sent.find((m) => m.id === sent.id).as = name;
        return sent;
    }
    async sendWithButtons(channelId, content, buttons) {
        this.check();
        const id = `m${this.nextId++}`;
        this.sent.push({ id, channelId, content, buttons });
        return { id };
    }
    async editMessage(channelId, messageId, content, buttons) {
        this.check();
        this.apiError(messageId);
        const msg = this.sent.find((m) => m.id === messageId && m.channelId === channelId);
        if (!msg)
            throw new Error(`No message ${messageId}`);
        msg.content = content;
        if (buttons)
            msg.buttons = buttons;
    }
    pinned = [];
    async pinMessage(_channelId, messageId) {
        this.check();
        this.pinned.push(messageId);
    }
    onMessage(handler) {
        this.handlers.push(handler);
    }
    /** Attachment contents by url, for `downloadAttachment`; any other url saves a short text. */
    files = new Map();
    /** Attachment urls downloaded, in order. */
    downloads = [];
    async downloadAttachment(attachment, file) {
        this.downloads.push(attachment.url);
        writeFileSync(file, this.files.get(attachment.url) ?? `contents of ${attachment.name}`);
    }
    editHandlers = [];
    onMessageEdit(handler) {
        this.editHandlers.push(handler);
    }
    /** Simulate the owner editing a message they sent. */
    async editIncoming(message) {
        for (const handler of this.editHandlers)
            await handler(message);
    }
    onButton(handler) {
        this.buttonHandlers.push(handler);
    }
    async sendWithSelect(channelId, content, select) {
        const sent = await this.send(channelId, content);
        this.sent.find((m) => m.id === sent.id).select = select;
        return sent;
    }
    onSelect(handler) {
        this.selectHandlers.push(handler);
    }
    onFormSubmit(handler) {
        this.formHandlers.push(handler);
    }
    async sendPoll(channelId, question, answers, hours, multi) {
        const sent = await this.send(channelId, question);
        this.sent.find((m) => m.id === sent.id).poll = { question, answers, hours, multi, ended: false, votes: answers.map(() => 0) };
        return sent;
    }
    async pollResults(_channelId, messageId) {
        return [...(this.sent.find((m) => m.id === messageId)?.poll?.votes ?? [])];
    }
    async endPoll(_channelId, messageId) {
        const poll = this.sent.find((m) => m.id === messageId)?.poll;
        if (poll)
            poll.ended = true;
    }
    onPollVote(handler) {
        this.voteHandlers.push(handler);
    }
    async addReaction(_channelId, messageId, emoji) {
        const m = this.sent.find((x) => x.id === messageId);
        if (m)
            (m.reactions ??= []).push(emoji);
        else
            this.reactionsOn.set(messageId, [...(this.reactionsOn.get(messageId) ?? []), emoji]);
    }
    onReaction(handler) {
        this.reactionHandlers.push(handler);
    }
    async createScheduledEvent(event) {
        this.events.push(event);
        return { id: `e${this.nextId++}` };
    }
    /** Discord gives each press, choice, form and command an id of its own. */
    interactionId() {
        return `interaction-${++this.interactions}`;
    }
    /** Simulate picking from a dropdown. */
    async choose(messageId, values, userId) {
        const msg = this.sent.find((m) => m.id === messageId);
        const interactionId = this.interactionId();
        for (const h of this.selectHandlers) {
            await h({ interactionId, customId: msg?.select?.id ?? "", userId, channelId: msg?.channelId ?? "", messageId, values, reply: async (text) => void this.replies.push({ text, ephemeral: true }) });
        }
    }
    /** Where each form was opened, by its custom id: a submission comes from the pressed message's channel. */
    formChannels = new Map();
    /** Simulate submitting a form a button opened. */
    async submitForm(customId, value, userId) {
        const channelId = this.formChannels.get(customId);
        const interactionId = this.interactionId();
        for (const h of this.formHandlers)
            await h({ interactionId, customId, userId, value, ...(channelId ? { channelId } : {}), reply: async (text) => void this.replies.push({ text, ephemeral: true }) });
    }
    /** Simulate a poll vote. */
    async vote(messageId, answer, userId) {
        const msg = this.sent.find((m) => m.id === messageId);
        if (msg?.poll)
            msg.poll.votes[answer] = (msg.poll.votes[answer] ?? 0) + 1;
        for (const h of this.voteHandlers)
            await h({ channelId: msg?.channelId ?? "", messageId, userId, answer });
    }
    /** Simulate a reaction on a message. */
    async react(messageId, emoji, userId) {
        const msg = this.sent.find((m) => m.id === messageId);
        for (const h of this.reactionHandlers)
            await h({ channelId: msg?.channelId ?? "", messageId, userId, emoji });
    }
    async registerCommands(commands) {
        this.commands = commands;
    }
    onCommand(handler) {
        this.commandHandlers.push(handler);
    }
    /** When set, creating a forum fails, as on a server without Community mode. */
    noCommunity = false;
    async createChannel(name, kind, parentId) {
        const fresh = (prefix) => {
            let id = `${prefix}-${name}`;
            for (let n = 2; this.info.has(id); n++)
                id = `${prefix}-${name}-${n}`;
            return id;
        };
        let id;
        if (kind === "forum") {
            if (this.noCommunity)
                throw new Error("Forum channels need Community mode");
            id = fresh("f");
            this.forums.set(name, { id, tags: {} });
        }
        else if (kind === "category")
            id = fresh("cat");
        else {
            id = fresh("c");
            this.channels.set(name, id);
        }
        this.info.set(id, { id, name, kind, ...(parentId ? { parentId } : {}) });
        return id;
    }
    async resolveForum(name, tagNames) {
        const forum = this.forums.get(name);
        if (!forum)
            throw new Error(`No forum named ${name}`);
        for (const tag of tagNames)
            forum.tags[tag] ??= `tag-${tag}`;
        return forum;
    }
    async createForumPost(forumId, title, content, tagIds) {
        this.check();
        const threadId = `t${this.nextId++}`;
        this.posts.push({ threadId, forumId, title, tagIds, archived: false, messages: [content], files: [], authors: [undefined] });
        return { threadId };
    }
    post(threadId) {
        const p = this.posts.find((x) => x.threadId === threadId);
        if (!p)
            throw new Error(`No post ${threadId}`);
        return p;
    }
    /** Discord API errors to throw for a message or thread id, as discord.js does (code, HTTP status). */
    apiErrors = new Map();
    /** Every setPostTags call, by thread id. */
    tagCalls = [];
    apiError(id) {
        const e = this.apiErrors.get(id);
        if (e)
            throw Object.assign(new Error(e.message ?? `Discord API error ${e.code ?? e.status}`), { code: e.code, status: e.status });
    }
    async setPostTags(threadId, tagIds) {
        this.check();
        this.tagCalls.push(threadId);
        this.apiError(threadId);
        this.post(threadId).tagIds = tagIds;
    }
    async sendFile(channelId, content, file) {
        const sent = await this.send(channelId, content);
        this.sent.find((m) => m.id === sent.id).file = file.name;
        return sent;
    }
    /** The upload limit the server reports (undefined: it says nothing), and the size Discord rejects above. */
    uploadLimitBytes;
    rejectAboveBytes;
    async uploadLimit() {
        return this.uploadLimitBytes;
    }
    /** Discord refuses a file over its limit; the fake does the same with `rejectAboveBytes`. */
    checkSize(file) {
        if (this.rejectAboveBytes !== undefined && statSync(file.path).size > this.rejectAboveBytes)
            throw new Error("Request entity too large");
    }
    async postFileInThread(threadId, content, file) {
        this.check();
        this.checkSize(file);
        this.post(threadId).messages.push(content);
        this.post(threadId).authors.push(undefined);
        this.post(threadId).files.push(file.name);
    }
    async postFilesInThread(threadId, content, files, options) {
        this.check();
        for (const f of files)
            this.checkSize(f);
        const post = this.post(threadId);
        const id = `m${this.nextId++}`;
        post.messages.push(content);
        post.authors.push(undefined);
        post.files.push(...files.map((f) => f.name));
        (post.uploads ??= []).push({ id, content, files: files.map((f) => f.name), silent: !!options?.silent });
        return { id };
    }
    async postInThread(threadId, content) {
        this.check();
        this.post(threadId).messages.push(content);
        this.post(threadId).authors.push(undefined);
    }
    /** When set, webhook posts fail, as without Manage Webhooks. */
    failWebhooks = false;
    async createForumPostAs(forumId, name, title, content, tagIds) {
        if (this.failWebhooks)
            throw new Error("Missing Permissions");
        const r = await this.createForumPost(forumId, title, content, tagIds);
        this.post(r.threadId).authors[0] = name;
        return r;
    }
    async postInThreadAs(threadId, name, content) {
        if (this.failWebhooks)
            throw new Error("Missing Permissions");
        await this.postInThread(threadId, content);
        const p = this.post(threadId);
        p.authors[p.authors.length - 1] = name;
        p.archived = false;
    }
    async setPostArchived(threadId, archived) {
        this.check();
        this.post(threadId).archived = archived;
    }
    /** Simulate a message arriving from Discord. Resolves after all handlers finish; returns its id. */
    async deliver(message) {
        const full = {
            id: `in${this.nextId++}`,
            channelId: this.channels.get("inbox") ?? "",
            authorIsBot: false,
            ...message,
        };
        for (const handler of this.handlers)
            await handler(full);
        return full.id;
    }
    /** Simulate a button press on a message the bot sent. */
    async press(messageId, customId, userId) {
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
                    if (msg)
                        this.formChannels.set(form.id, msg.channelId);
                },
            });
        }
    }
    /** Simulate a slash command, in the channel named `channel` (or with that id). Returns the replies it produced. */
    async command(name, userId, options = {}, channel = "inbox") {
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
    inChannel(name) {
        const id = this.channels.get(name);
        return this.sent.filter((m) => m.channelId === id);
    }
}
