import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enterIdle } from "../../src/actors/index.js";
import { CHANNELS_SETTING, ControlBot, type StoredChannels } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { combinedPresence, DiscordProjects, OUTSIDE_REPLY } from "../../src/discord/projects.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, tempDir, tempRepo } from "../helpers.js";

const OWNER = "owner-1";
const open: { bots: ControlBot[]; registries: DiscordProjects[] } = { bots: [], registries: [] };

afterEach(async () => {
  for (const b of open.bots.splice(0)) await b.stop();
  for (const r of open.registries.splice(0)) r.close();
});

function registry(file = path.join(tempDir(), "account.db")) {
  const r = new DiscordProjects(file);
  open.registries.push(r);
  return r;
}

/** One Orchid daemon: its own project, the shared fake server (one bot token), the machine-wide record. */
async function daemon(client: FakeChatClient, projects: DiscordProjects, label: string) {
  const project = new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
  const bot = new ControlBot(client, { ownerId: OWNER, project, pollMs: 0, label, projects });
  await bot.start();
  open.bots.push(bot);
  return { bot, project, ledger: project.ledger, ids: JSON.parse(project.ledger.getSetting(CHANNELS_SETTING) ?? "{}") as StoredChannels };
}

const FIVE = ["activity", "alerts", "inbox", "orchestrator", "tasks"];

describe("several projects on one Discord server (issue #22)", () => {
  it("gives each project its own category and five channels, moving nothing of the other's", async () => {
    const client = new FakeChatClient({}, []);
    const projects = registry();
    const orchid = await daemon(client, projects, "orchid");
    const placed = new Map([...client.info.values()].map((c) => [c.id, c.parentId]));
    const kinetic = await daemon(client, projects, "kinetic");

    for (const [p, name] of [[orchid, "Orchid · orchid"], [kinetic, "Orchid · kinetic"]] as const) {
      expect(client.info.get(p.ids.category!)).toMatchObject({ name, kind: "category" });
      const inside = [...client.info.values()].filter((c) => c.parentId === p.ids.category);
      expect(inside.map((c) => c.name).sort()).toEqual(FIVE);
    }
    const mine = (p: typeof orchid) => Object.values(p.ids);
    expect(mine(orchid).filter((id) => mine(kinetic).includes(id))).toEqual([]);
    // Nothing of the first project moved.
    for (const [id, parent] of placed) expect(client.info.get(id)?.parentId).toBe(parent);
    expect(kinetic.bot.setup!.moved).toEqual([]);
  });

  it("never takes channels a running project already has, even under the old shared category name", async () => {
    // Orchid's own channels, plain names in a plain "Orchid" category, as before the fix.
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const cat = await client.createChannel("Orchid", "category");
    for (const id of ["c-inbox", "c-orch", "c-alerts", "c-activity", "f-tasks"]) await client.moveChannel(id, cat);
    const projects = registry();
    const project = new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
    project.ledger.setSetting(CHANNELS_SETTING, JSON.stringify({ category: cat, inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity", tasks: "f-tasks" }));
    const orchid = new ControlBot(client, { ownerId: OWNER, project, pollMs: 0, projects });
    await orchid.start();
    open.bots.push(orchid);

    const kinetic = await daemon(client, projects, "kinetic");
    expect(Object.values(kinetic.ids)).not.toContain("c-inbox");
    expect(Object.values(kinetic.ids)).not.toContain(cat);
    for (const id of ["c-inbox", "c-orch", "c-alerts", "c-activity", "f-tasks"]) expect(client.info.get(id)!.parentId).toBe(cat);
  });

  it("drops ids another project claimed that a project saved before the fix", async () => {
    const client = new FakeChatClient({}, []);
    const projects = registry();
    const orchid = await daemon(client, projects, "orchid");
    const project = new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
    project.ledger.setSetting(CHANNELS_SETTING, JSON.stringify(orchid.ids));
    const kinetic = new ControlBot(client, { ownerId: OWNER, project, pollMs: 0, label: "kinetic", projects });
    await kinetic.start();
    open.bots.push(kinetic);
    const ids = JSON.parse(project.ledger.getSetting(CHANNELS_SETTING)!) as StoredChannels;
    for (const id of Object.values(ids)) expect(Object.values(orchid.ids)).not.toContain(id);
    expect(client.info.get(orchid.ids.inbox!)!.parentId).toBe(orchid.ids.category);
  });

  it("handles every event only in the project that owns its channel", async () => {
    const client = new FakeChatClient({}, []);
    const projects = registry();
    const a = await daemon(client, projects, "orchid");
    const b = await daemon(client, projects, "kinetic");
    // Both ledgers have a question #1: the card's channel decides whose it is.
    const qa = a.ledger.askQuestion({ text: "Merge the lexer?", recommend: "approve", why: "Test reason." });
    const qb = b.ledger.askQuestion({ text: "Ship the timeline?", kind: "text" });
    await a.bot.sync();
    await b.bot.sync();
    const cardA = { id: a.ledger.getQuestion(qa.id)!.discord_message_id! };
    const cardB = { id: b.ledger.getQuestion(qb.id)!.discord_message_id! };
    expect(qa.id).toBe(qb.id);

    await client.press(cardA.id, `q:${qa.id}:approve`, OWNER);
    expect(a.ledger.getQuestion(qa.id)).toMatchObject({ status: "answered", answer: "Approved" });
    expect(b.ledger.getQuestion(qb.id)!.status).toBe("open");

    // A form opened on B's card is B's alone.
    await client.press(cardB.id, `q:${qb.id}:form`, OWNER);
    await client.submitForm(`q:${qb.id}:form`, "Yes, Friday.", OWNER);
    expect(b.ledger.getQuestion(qb.id)!.answer).toBe("Yes, Friday.");
    expect(a.ledger.getQuestion(qa.id)!.answer).toBe("Approved");
    expect(client.replies).toEqual([]);

    // A Discord reply to A's card, in A's #inbox, answers A's question only.
    const qa2 = a.ledger.askQuestion({ text: "Name the parser?", kind: "text" });
    const qb2 = b.ledger.askQuestion({ text: "Name the clip?", kind: "text" });
    await a.bot.sync();
    await b.bot.sync();
    expect(qa2.id).toBe(qb2.id);
    const cardA2 = a.ledger.getQuestion(qa2.id)!.discord_message_id!;
    await client.deliver({ channelId: a.ids.inbox!, authorId: OWNER, content: "Pratt", replyToId: cardA2 });
    expect(a.ledger.getQuestion(qa2.id)!.answer).toBe("Pratt");
    expect(b.ledger.getQuestion(qb2.id)!.status).toBe("open");
    // A thread on B's card (its id is the card's) belongs to the card's channel, so to B.
    expect(await client.channelInfo(cardB.id)).toMatchObject({ parentId: b.ids.inbox });
  });

  it("answers a slash command only from the project whose channels it was used in, and once outside them", async () => {
    const client = new FakeChatClient({ general: "c-general" }, []);
    const projects = registry();
    const a = await daemon(client, projects, "orchid");
    const b = await daemon(client, projects, "kinetic");
    const qa = a.ledger.askQuestion({ text: "A's question", recommend: "approve", why: "Test reason." });
    const qb = b.ledger.askQuestion({ text: "B's question", recommend: "approve", why: "Test reason." });

    const replies = await client.command("answer", OWNER, { id: qb.id, text: "from B's channel" }, b.ids.alerts!);
    expect(replies).toHaveLength(1);
    expect(b.ledger.getQuestion(qb.id)!.answer).toBe("from B's channel");
    expect(a.ledger.getQuestion(qa.id)!.status).toBe("open");

    const outside = await client.command("pause", OWNER, {}, "general");
    expect(outside).toEqual([OUTSIDE_REPLY]);
    expect(client.replies.at(-1)!.ephemeral).toBe(true);
    expect(await client.command("status", OWNER, {}, "general")).toHaveLength(1);
  });

  it("registers the slash commands once per server", async () => {
    const client = new FakeChatClient({}, []);
    let registered = 0;
    const register = client.registerCommands.bind(client);
    client.registerCommands = async (c) => {
      registered++;
      await register(c);
    };
    const projects = registry();
    await daemon(client, projects, "orchid");
    await daemon(client, projects, "kinetic");
    expect(registered).toBe(1);
  });

  it("combines both projects in the one bot presence, the same from either daemon", async () => {
    const client = new FakeChatClient({}, []);
    const projects = registry();
    const a = await daemon(client, projects, "orchid");
    const b = await daemon(client, projects, "kinetic");
    b.ledger.askQuestion({ text: "One", recommend: "approve", why: "Test reason." });
    b.ledger.askQuestion({ text: "Two", recommend: "approve", why: "Test reason." });
    await b.bot.sync();
    await a.bot.sync();
    expect(client.statuses.at(-1)).toBe("kinetic: 2 waiting · orchid: stopped");
    const before = client.statuses.length;
    await b.bot.sync();
    await a.bot.sync();
    // Both daemons write the same text, so nothing flaps.
    expect(client.statuses.length).toBe(before);
    // Idle is part of each project's own segment.
    enterIdle(b.ledger, "owner");
    enterIdle(a.ledger, "owner");
    await b.bot.sync();
    await a.bot.sync();
    expect(client.statuses.at(-1)).toBe("kinetic: Idle · 2 waiting · orchid: Idle");
    // A project that stops leaves the presence.
    await a.bot.stop();
    await b.bot.sync();
    expect(client.statuses.at(-1)).toBe("Idle · 2 waiting on you");
  });

  it("keeps the presence within Discord's 128 characters", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ project: `p${i}`, label: `project-${i}`, anchor: `${i}`, status: "waiting for the usage limit" }));
    expect(combinedPresence(many).length).toBeLessThanOrEqual(128);
  });
});
