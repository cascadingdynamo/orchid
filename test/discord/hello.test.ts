import { describe, expect, it } from "vitest";
import { FakeChatClient } from "../../src/discord/fake.js";
import { HelloBot } from "../../src/discord/hello.js";

const OWNER = "owner-1";

async function startBot() {
  const client = new FakeChatClient({ inbox: "c-inbox", alerts: "c-alerts" });
  const bot = new HelloBot(client, { ownerId: OWNER, inboxChannel: "inbox" });
  await bot.start();
  return { client, bot };
}

describe("HelloBot", () => {
  it("posts a hello to #inbox on start", async () => {
    const { client } = await startBot();
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]).toMatchObject({ channelId: "c-inbox" });
    expect(client.sent[0]!.content).toMatch(/online/i);
  });

  it("echoes the owner's reply in #inbox", async () => {
    const { client } = await startBot();
    await client.deliver({ authorId: OWNER, content: "  hello from my phone  " });
    expect(client.sent.at(-1)).toMatchObject({ channelId: "c-inbox", content: "Echo: hello from my phone" });
  });

  it("ignores everyone except the owner", async () => {
    const { client } = await startBot();
    await client.deliver({ authorId: "stranger", content: "do something" });
    expect(client.sent).toHaveLength(1);
  });

  it("ignores bots, even one using the owner's id", async () => {
    const { client } = await startBot();
    await client.deliver({ authorId: OWNER, authorIsBot: true, content: "loop?" });
    expect(client.sent).toHaveLength(1);
  });

  it("ignores other channels and empty messages", async () => {
    const { client } = await startBot();
    await client.deliver({ authorId: OWNER, channelId: "c-alerts", content: "hi" });
    await client.deliver({ authorId: OWNER, content: "   " });
    expect(client.sent).toHaveLength(1);
  });

  it("refuses to start without an owner id", () => {
    expect(() => new HelloBot(new FakeChatClient(), { ownerId: "", inboxChannel: "inbox" })).toThrow();
  });

  it("fails clearly when #inbox does not exist", async () => {
    const bot = new HelloBot(new FakeChatClient({}), { ownerId: OWNER, inboxChannel: "inbox" });
    await expect(bot.start()).rejects.toThrow(/inbox/);
  });
});
