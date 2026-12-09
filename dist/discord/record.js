/**
 * Every ChatClient call that puts a new message, file, poll or post in front of the owner. Edits,
 * reactions, tags and typing are not posts.
 */
const POSTS = new Set([
    "send",
    "sendAs",
    "sendWithButtons",
    "sendWithSelect",
    "sendFile",
    "sendPoll",
    "postInThread",
    "postInThreadAs",
    "postFileInThread",
    "postFilesInThread",
    "createForumPost",
    "createForumPostAs",
]);
/**
 * The owner-load measure (#107, #285 F7) counts what Orchid sends the owner: `record` runs once
 * per post that went out, with the method that sent it. A post that failed is not counted.
 */
export function recordingClient(client, record) {
    return new Proxy(client, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== "function")
                return value;
            if (typeof prop !== "string" || !POSTS.has(prop))
                return value.bind(target);
            return async (...args) => {
                const result = await value.apply(target, args);
                record(prop);
                return result;
            };
        },
    });
}
/** The same for push notifications: `record` runs once per push that went out. */
export function recordingNotifier(notifier, record) {
    return {
        push: async (title, message, priority) => {
            await notifier.push(title, message, priority);
            record();
        },
    };
}
