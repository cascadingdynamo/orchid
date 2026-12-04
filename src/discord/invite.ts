/**
 * The bot's invite link and a plain message for "the bot can't see your server", so a
 * wrong server ID or a missing invite doesn't end in a raw discord.js stack trace.
 */

/** Discord permission bits the bot needs (https://discord.com/developers/docs/topics/permissions). */
export const BOT_PERMISSIONS: Record<string, bigint> = {
  "Manage Channels": 1n << 4n,
  "Add Reactions": 1n << 6n,
  "View Channels": 1n << 10n,
  "Send Messages": 1n << 11n,
  "Attach Files": 1n << 15n,
  "Read Message History": 1n << 16n,
  "Manage Webhooks": 1n << 29n,
  "Use Slash Commands": 1n << 31n,
  "Manage Events": 1n << 33n,
  "Manage Threads": 1n << 34n,
  "Create Public Threads": 1n << 35n,
  "Send Messages in Threads": 1n << 38n,
  "Pin Messages": 1n << 51n,
};

export function permissionBits(): bigint {
  return Object.values(BOT_PERMISSIONS).reduce((a, b) => a | b, 0n);
}

export function inviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot%20applications.commands&permissions=${permissionBits()}`;
}

/** Discord API error codes for a server the bot is not in, or cannot read. */
const UNKNOWN_GUILD = 10004;
const MISSING_ACCESS = 50001;

/** A one-line explanation for a guild lookup failure, or undefined if it is some other error. */
export function guildAccessMessage(err: unknown, guildId: string, applicationId?: string): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (code !== UNKNOWN_GUILD && code !== MISSING_ACCESS) return undefined;
  const invite = applicationId ? ` Invite it with ${inviteUrl(applicationId)}` : " Invite it from the Discord developer portal (OAuth2, scopes bot and applications.commands)";
  return (
    `The bot is not in server ${guildId}, or cannot see it (Discord error ${code}).${invite} ` +
    `and check that DISCORD_GUILD_ID is that server's ID (right-click the server icon, Copy Server ID).`
  );
}
