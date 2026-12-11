/**
 * The narrow slice of Discord that Orchid uses. The discord.js adapter and the
 * in-memory fake both implement it, so bot logic is tested without a network.
 */
/** Discord's message length limit. */
export const MAX_MESSAGE = 2000;
/** Discord API error codes Orchid reacts to (discord.js puts them on the error as `code`). */
export const DISCORD_ERRORS = { unknownChannel: 10003, unknownMessage: 10008, missingAccess: 50001, missingPermissions: 50013, archivedThread: 50083 };
/** The Discord API error code and HTTP status on an error, when it has them. */
export function discordError(err) {
    const e = (err ?? {});
    return { code: typeof e.code === "number" ? e.code : undefined, status: typeof e.status === "number" ? e.status : undefined };
}
/** Whether Discord refused an edit for good: the message is gone, or is another bot's (this one was replaced). Not a rate limit, an outage or a network error. */
export function cantEdit(err) {
    const { code, status } = discordError(err);
    return code === DISCORD_ERRORS.unknownMessage || (status !== undefined && status >= 400 && status < 500 && status !== 429);
}
/** Split long text into chunks Discord accepts, preferring line breaks. */
export function splitMessage(text, max = MAX_MESSAGE) {
    const chunks = [];
    let rest = text;
    while (rest.length > max) {
        let cut = rest.lastIndexOf("\n", max);
        if (cut < max / 2)
            cut = max;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, "");
    }
    if (rest.length)
        chunks.push(rest);
    return chunks;
}
