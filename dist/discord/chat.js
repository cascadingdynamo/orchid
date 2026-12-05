/**
 * The narrow slice of Discord that Orchid uses. The discord.js adapter and the
 * in-memory fake both implement it, so bot logic is tested without a network.
 */
/** Discord's message length limit. */
export const MAX_MESSAGE = 2000;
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
