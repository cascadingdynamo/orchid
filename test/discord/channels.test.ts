import { describe, expect, it } from "vitest";
import { CHANNELS_SETTING, ControlBot, DEFAULT_CHANNELS, ledgerChannelStore, setupChannels, type StoredChannels } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

const OWNER = "owner-1";
const EXISTING = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" };

function project() {
  return new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
}

async function start(client: FakeChatClient, p: Project, opts: { label?: string; category?: string | false } = {}) {
  const bot = new ControlBot(client, { ownerId: OWNER, project: p, pollMs: 0, ...opts });
  await bot.start();
  return bot;
}

const saved = (p: Project) => JSON.parse(p.ledger.getSetting(CHANNELS_SETTING) ?? "{}") as StoredChannels;

describe("Discord channels by id, in a category", () => {
  it("adopts existing channels by name once, moves them into an Orchid category and saves their ids", async () => {
    const client = new FakeChatClient(EXISTING, ["tasks"]);
    const p = project();
    const bot = await start(client, p);
    const ids = saved(p);
    expect(ids).toMatchObject({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity", tasks: "f-tasks" });
    expect(client.info.get(ids.category!)).toMatchObject({ name: "Orchid", kind: "category" });
    for (const id of ["c-inbox", "c-orch", "c-alerts", "c-activity", "f-tasks"]) expect(client.info.get(id)!.parentId).toBe(ids.category);
    expect(bot.setup!.moved).toHaveLength(5);
  });

  it("keeps working after a channel is renamed", async () => {
    const client = new FakeChatClient(EXISTING, ["tasks"]);
    const p = project();
    await start(client, p);
    client.renameChannel("c-inbox", "orchid-questions");
    client.renameChannel("f-tasks", "work");
    const again = await start(client, p);
    expect(again.setup!.created).toEqual([]);
    expect(again.setup!.existing).toContain("#orchid-questions");
    expect(again.setup!.existing).toContain("work (forum)");
    expect(saved(p).inbox).toBe("c-inbox");
    // Nothing named #inbox was made again; the bot still posts to the renamed channel.
    expect([...client.info.values()].filter((c) => c.name === "inbox")).toHaveLength(0);
    expect(client.sent.filter((m) => m.channelId === "c-inbox").at(-1)!.content).toMatch(/Orchid is online/);
  });

  it("makes a deleted channel again, in the category, and says so in #alerts", async () => {
    const client = new FakeChatClient(EXISTING, ["tasks"]);
    const p = project();
    await start(client, p);
    const category = saved(p).category!;
    client.deleteChannel("c-orch");
    const again = await start(client, p);
    expect(again.setup!.recreated).toEqual(["#orchestrator"]);
    const fresh = saved(p).orchestrator!;
    expect(fresh).not.toBe("c-orch");
    expect(client.info.get(fresh)).toMatchObject({ name: "orchestrator", kind: "text", parentId: category });
    expect(client.inChannel("alerts").map((m) => m.content).join("\n")).toMatch(/#orchestrator was deleted, so Orchid made it again/);
  });

  it("leaves a channel the owner moved elsewhere, unless setup is asked to move everything", async () => {
    const client = new FakeChatClient(EXISTING, ["tasks"]);
    const p = project();
    await start(client, p);
    const other = await client.createChannel("Muted", "category");
    await client.moveChannel("c-activity", other);
    await start(client, p);
    expect(client.info.get("c-activity")!.parentId).toBe(other);
    const r = await setupChannels(client, DEFAULT_CHANNELS, { store: ledgerChannelStore(p.ledger), category: "Orchid", moveAll: true });
    expect(r.moved).toEqual(["#activity"]);
    expect(client.info.get("c-activity")!.parentId).toBe(saved(p).category);
  });

  it("names the category per project when several share a server, takes a custom name, or none", async () => {
    const shared = new FakeChatClient({}, []);
    await start(shared, project(), { label: "kinetic" });
    expect([...shared.info.values()].find((c) => c.kind === "category")!.name).toBe("Orchid · kinetic");
    const created = [...shared.info.values()].filter((c) => c.kind !== "category");
    expect(created.map((c) => c.name).sort()).toEqual(["activity", "alerts", "inbox", "orchestrator", "tasks"]);

    const custom = new FakeChatClient(EXISTING, ["tasks"]);
    await start(custom, project(), { category: "Bots" });
    expect([...custom.info.values()].find((c) => c.kind === "category")!.name).toBe("Bots");

    const none = new FakeChatClient(EXISTING, ["tasks"]);
    await start(none, project(), { category: false });
    expect([...none.info.values()].some((c) => c.kind === "category")).toBe(false);
  });

  it("makes the category again when it was deleted", async () => {
    const client = new FakeChatClient(EXISTING, ["tasks"]);
    const p = project();
    await start(client, p);
    const first = saved(p).category!;
    client.deleteChannel(first);
    const again = await start(client, p);
    expect(again.setup!.recreated).toEqual(["Orchid (category)"]);
    expect(client.info.get(saved(p).category!)!.name).toBe("Orchid");
    for (const id of ["c-inbox", "c-orch", "c-alerts", "c-activity", "f-tasks"]) expect(client.info.get(id)!.parentId).toBe(saved(p).category);
  });
});
