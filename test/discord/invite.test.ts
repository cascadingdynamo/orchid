import { describe, expect, it } from "vitest";
import { guildAccessMessage, inviteUrl } from "../../src/discord/invite.js";

describe("bot invite", () => {
  it("builds the invite link with every permission the bot needs", () => {
    const url = new URL(inviteUrl("123"));
    expect(url.searchParams.get("client_id")).toBe("123");
    expect(url.searchParams.get("scope")).toBe("bot applications.commands");
    const bits = BigInt(url.searchParams.get("permissions")!);
    for (const bit of [4n, 6n, 10n, 11n, 15n, 16n, 29n, 31n, 33n, 34n, 35n, 38n, 51n]) expect(bits & (1n << bit)).not.toBe(0n);
  });

  it("explains an Unknown Guild or Missing Access error in one line", () => {
    const msg = guildAccessMessage({ code: 10004 }, "999", "123")!;
    expect(msg).toMatch(/^The bot is not in server 999/);
    expect(msg).toContain("client_id=123");
    expect(msg).not.toContain("\n");
    expect(guildAccessMessage({ code: 50001 }, "999")).toMatch(/developer portal/);
    expect(guildAccessMessage(new Error("network down"), "999")).toBeUndefined();
  });
});
