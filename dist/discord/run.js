import { onStopSignals } from "../process/stop-signals.js";
import { DiscordJsChatClient } from "./discordjs.js";
import { HelloBot } from "./hello.js";
function required(name) {
    const value = process.env[name];
    if (!value) {
        console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
        process.exit(1);
    }
    return value;
}
const client = new DiscordJsChatClient(required("DISCORD_TOKEN"), required("DISCORD_GUILD_ID"));
const bot = new HelloBot(client, {
    ownerId: required("DISCORD_OWNER_ID"),
    inboxChannel: process.env.DISCORD_INBOX_CHANNEL || "inbox",
});
try {
    await bot.start();
}
catch (err) {
    console.error(err.message);
    await client.disconnect().catch(() => undefined);
    process.exit(1);
}
console.log("Orchid hello bot is running. Ctrl+C to stop.");
// The first stop signal stops the bot; repeats while it stops are no-ops (#517).
onStopSignals(async () => {
    await bot.stop();
    process.exit(0);
});
