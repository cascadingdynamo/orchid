import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { archiveOldAttachments, ATTACHMENT_CAP, attachmentKind, viewable } from "../../src/discord/attachments.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { OwnerQueue } from "../../src/discord/owner-queue.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import { FakeSessionProbe, tempDir, tempRepo } from "../helpers.js";

const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" };

async function waitFor(cond: () => boolean, what = "condition", ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function setup() {
  const project = new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  let release: (() => void) | undefined;
  const held = new Promise<void>((r) => (release = r));
  let holding = false;
  const runner = new FakeSessionRunner(async (m, s) => {
    if (holding && m.includes("hold")) await held;
    s.emit({ type: "text", text: "heard" });
  });
  const supervisor = new Supervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, idleCheckMs: 10_000 });
  const bot = new ControlBot(client, { ownerId: OWNER, project, supervisor, pollMs: 0, typingMs: 5 });
  await bot.start();
  await supervisor.start();
  await waitFor(() => !supervisor.status().turnActive, "first turn");
  return { project, client, runner, supervisor, bot, hold: () => (holding = true), release: () => release?.() };
}

const file = (id: string, name: string, size = 100, contentType?: string) => ({ id, name, size, url: `https://cdn.example/${id}/${name}`, ...(contentType ? { contentType } : {}) });

describe("the owner's attachments", () => {
  it("saves them in the project, marks the message 📎 and tells the orchestrator where they are and what it can view", async () => {
    const t = await setup();
    t.client.files.set("https://cdn.example/a1/screen.png", "PNGDATA");
    const id = await t.client.deliver({
      channelId: "c-orch",
      authorId: OWNER,
      content: "see these",
      attachments: [file("a1", "screen.png"), file("a2", "report.pdf"), file("a3", "build.log"), file("a4", "clip.mp4"), file("a5", "logs.zip")],
    });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("see these")), "relay");
    const dir = path.join(t.project.paths.dir, "attachments", id);
    expect(readFileSync(path.join(dir, "screen.png"), "utf8")).toBe("PNGDATA");
    for (const n of ["report.pdf", "build.log", "clip.mp4", "logs.zip"]) expect(existsSync(path.join(dir, n))).toBe(true);
    const sent = t.runner.current!.received.find((m) => m.includes("see these"))!;
    expect(sent).toContain(`${path.join(dir, "screen.png")} (image; open it with the Read tool)`);
    expect(sent).toContain(`${path.join(dir, "report.pdf")} (PDF; open it with the Read tool)`);
    expect(sent).toContain(`${path.join(dir, "build.log")} (text; open it with the Read tool)`);
    expect(sent).toContain(`${path.join(dir, "clip.mp4")} (video; you cannot view it, only know it exists`);
    expect(sent).toContain(`${path.join(dir, "logs.zip")} (archive; you cannot view it, only know it exists. Do not unpack`);
    expect(t.client.reactionsOn.get(id)).toContain("📎");
    // Nothing was unpacked next to the archive.
    expect(existsSync(path.join(dir, "logs"))).toBe(false);
    await t.supervisor.stop();
  });

  it("relays a message that is only a file", async () => {
    const t = await setup();
    await t.client.deliver({ channelId: "c-orch", authorId: OWNER, content: "", attachments: [file("b1", "error.txt")] });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("error.txt")), "relay");
    expect(t.runner.current!.received.find((m) => m.includes("error.txt"))).toMatch(/\]\s*The owner attached a file, saved here:/);
    await t.supervisor.stop();
  });

  it("refuses a file over the cap with one short reply and saves the rest", async () => {
    const t = await setup();
    const id = await t.client.deliver({ channelId: "c-orch", authorId: OWNER, content: "two files", attachments: [file("c1", "huge.mov", ATTACHMENT_CAP + 1), file("c2", "small.png")] });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("two files")), "relay");
    const replies = t.client.sent.filter((m) => m.replyTo === id && m.content.startsWith("Not saved"));
    expect(replies.map((m) => m.content)).toEqual(["Not saved, over the 20 MB limit: huge.mov."]);
    expect(t.client.downloads).toEqual(["https://cdn.example/c2/small.png"]);
    expect(t.runner.current!.received.find((m) => m.includes("two files"))).not.toContain("huge.mov");
    await t.supervisor.stop();
  });

  it("keeps the files in the owner queue, so a restart sends them again", async () => {
    const t = await setup();
    t.hold();
    await t.client.deliver({ channelId: "c-orch", authorId: OWNER, content: "hold this", attachments: [file("d1", "shot.webp")] });
    await waitFor(() => new OwnerQueue(t.project.ledger).list().length === 1, "queued");
    expect(new OwnerQueue(t.project.ledger).list()[0]!.text).toContain("shot.webp (image; open it with the Read tool)");
    t.release();
    await t.supervisor.stop();
  });

  it("follows an edit that removes a file, without downloading or replying again", async () => {
    const t = await setup();
    const a = [file("e1", "one.png"), file("e2", "two.png")];
    const id = await t.client.deliver({ channelId: "c-orch", authorId: OWNER, content: "pics", attachments: a });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("pics")), "relay");
    await waitFor(() => !t.supervisor.status().turnActive, "turn");
    await t.client.editIncoming({ id, channelId: "c-orch", authorId: OWNER, authorIsBot: false, content: "pics", attachments: [a[0]!] });
    await waitFor(() => t.runner.current!.received.some((m) => m.includes("edited") || m.includes("corrected")), "edit relayed");
    const edit = t.runner.current!.received.find((m) => m.includes("edited") || m.includes("corrected"))!;
    expect(edit).toContain("one.png");
    expect(edit).not.toContain("two.png");
    expect(t.client.downloads).toHaveLength(2);
    expect(t.client.reactionsOn.get(id)!.filter((e) => e === "📎")).toHaveLength(1);
    await t.supervisor.stop();
  });

  it("archives attachment folders older than 30 days instead of deleting them", () => {
    const dir = tempDir();
    const old = path.join(dir, "attachments", "m-old");
    const fresh = path.join(dir, "attachments", "m-new");
    mkdirSync(old, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    writeFileSync(path.join(old, "a.png"), "x");
    const now = Date.now();
    const longAgo = new Date(now - 31 * 86_400_000);
    utimesSync(old, longAgo, longAgo);
    expect(archiveOldAttachments(dir, now)).toEqual(["m-old"]);
    expect(readFileSync(path.join(dir, "archive", "attachments", "m-old", "a.png"), "utf8")).toBe("x");
    expect(existsSync(fresh)).toBe(true);
  });

  it("knows which files the orchestrator can open", () => {
    expect(viewable(attachmentKind("Shot.JPG"))).toBe(true);
    expect(viewable(attachmentKind("paper.pdf"))).toBe(true);
    expect(viewable(attachmentKind("notes", "text/plain"))).toBe(true);
    expect(viewable(attachmentKind("movie.mp4"))).toBe(false);
    expect(viewable(attachmentKind("app.exe", "application/octet-stream"))).toBe(false);
  });
});
