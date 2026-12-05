import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { checkImage, IMAGE_MAX_BYTES } from "../../src/ledger/images.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, tempDir, tempRepo } from "../helpers.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const OWNER = "owner-1";
const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-act" };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("orchid image", () => {
  it("takes only real PNG, JPEG, GIF or WebP files of at most 8 MB inside the project", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "shot.png"), PNG);
    expect(checkImage(path.join(repo, "shot.png"), [repo]).type).toBe("png");
    writeFileSync(path.join(repo, "notes.png"), "just text");
    expect(() => checkImage(path.join(repo, "notes.png"), [repo])).toThrow(/not a PNG, JPEG, GIF or WebP/);
    writeFileSync(path.join(repo, "shot.jpg"), PNG);
    expect(() => checkImage(path.join(repo, "shot.jpg"), [repo])).toThrow(/is a png image but its name says otherwise/);
    writeFileSync(path.join(repo, "big.png"), Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]));
    expect(() => checkImage(path.join(repo, "big.png"), [repo])).toThrow(/the limit is 8 MB/);
    const outside = path.join(tempDir(), "secret.png");
    writeFileSync(outside, PNG);
    expect(() => checkImage(outside, [repo])).toThrow(/outside the project/);
    expect(() => checkImage(path.join(repo, "missing.png"), [repo])).toThrow(/No file/);
  });

  it("is uploaded by the bot to the stream's thread, #inbox with a question, or #orchestrator, with Orchid's caption", async () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, "shots"));
    writeFileSync(path.join(repo, "shots", "board.png"), PNG);
    await orchid(repo, ["task", "add", "M1", "Restyle the board"]);
    await orchid(repo, ["stream", "open", "ui", "--task", "M1"]);
    const a = await orchid(repo, ["image", "shots/board.png", "--caption", "The new board, dark mode"], { ORCHID_ROLE: "worker", ORCHID_TASK_ID: "M1" });
    expect(a.out).toBe("Image 1 (board.png) will appear in stream ui's thread.");
    expect(existsSync(path.join(repo, ".orchid", "images", "1-board.png"))).toBe(true);
    await orchid(repo, ["question", "ask", "Keep the dark board?", "--recommend", "approve", "--why", "Test reason."]);
    expect((await orchid(repo, ["image", "shots/board.png", "--question", "1"])).out).toBe("Image 2 (board.png) will appear in #inbox with question #1.");
    expect((await orchid(repo, ["image", "shots/board.png", "--caption", "Overview"])).out).toBe("Image 3 (board.png) will appear in #orchestrator.");
    expect((await orchid(repo, ["image", "shots/board.png", "--question", "9"])).err).toMatch(/No question #9/);

    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    project.ledger.setSetting("discord.lastEvent", "0");
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: OWNER, project, pollMs: 0 });
    await bot.start();
    const thread = client.posts.find((x) => x.files.length)!;
    expect(thread.files).toEqual(["board.png"]);
    expect(thread.messages).toContain("Picture from ui on **Restyle the board** (M1): The new board, dark mode");
    expect(client.inChannel("inbox").find((m) => m.file)!.content).toBe("Picture for question #1.");
    expect(client.inChannel("orchestrator").find((m) => m.file)!.content).toBe("Picture: Overview");
    await bot.stop();
    project.close();
  });
});
