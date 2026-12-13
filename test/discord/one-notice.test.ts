import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { noteToolCall } from "../../src/streams/worker-status.js";
import { tempRepo, testProject } from "../helpers.js";

const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" };
/** Where Orchid's notices to the owner go; #activity and a stream's thread are the stream's log. */
const NOTICES = new Set([CHANNELS.inbox, CHANNELS.orchestrator, CHANNELS.alerts]);

afterEach(() => vi.restoreAllMocks());

describe("one notice per event over a worker's life (#635)", () => {
  it("guard: a worker's start, work and end post one notice each, naming a stream once, and its activity line on the board is edited in place", async () => {
    const project = testProject(tempRepo());
    const ledger = project.ledger;
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: "owner-1", project, notifier: new MemoryNotifier(), pollMs: 0 });
    await bot.start();
    ledger.addStream({ id: "mdlinkcheck", lane: "feature", branch: "feat/mdlinkcheck" });
    ledger.addTask({ id: "mdlinkcheck", title: "Markdown link checker CLI", status: "ready", stream_id: "mdlinkcheck" });
    await bot.sync();

    const boards = () => client.sent.filter((m) => m.channelId === CHANNELS.orchestrator && m.content.startsWith("**Orchid board**"));
    expect(boards()).toHaveLength(1);
    const board = boards()[0]!;
    let seen = client.sent.length;
    const noticesSince = () => {
      const posted = client.sent.slice(seen).filter((m) => NOTICES.has(m.channelId));
      seen = client.sent.length;
      return posted.map((m) => m.content);
    };
    let now = Date.now();
    // Past the board's edit throttle, so the activity line may change.
    const later = () => vi.spyOn(Date, "now").mockReturnValue((now += 16_000));

    // Start: one line, no "Why this, why now", the stream named once as it is the task's id, and a
    // link to the board. A start while the owner is answered is guarded in worker-status.test.ts.
    ledger.registerAgent({ id: "w1", role: "worker", task_id: "mdlinkcheck", stream_id: "mdlinkcheck", status: "running" });
    ledger.updateTask("mdlinkcheck", { status: "running" });
    await bot.sync();
    expect(noticesSince()).toEqual([`Started **Markdown link checker CLI** (mdlinkcheck). [The board](<${client.messageUrl(CHANNELS.orchestrator, board.id)}>) shows what its worker is doing.`]);
    expect(board.content).toMatch(/`w1` \(mdlinkcheck\): working, starting, since <t:\d+:R>/);

    // Work: what it does changes the one board line in place, never a new message.
    noteToolCall(ledger, "w1", "Edit", { file_path: "/x/src/parse.py" });
    later();
    await bot.sync();
    expect(board.content).toMatch(/`w1` \(mdlinkcheck\): working, editing `parse\.py`, since <t:\d+:R>/);
    noteToolCall(ledger, "w1", "Bash", { command: "pytest -q" });
    later();
    await bot.sync();
    expect(board.content).toMatch(/`w1` \(mdlinkcheck\): working, running `pytest`, since <t:\d+:R>/);
    expect(noticesSince()).toEqual([]);

    // End: its last task built and the worker gone, the stream's merge post is the one notice.
    ledger.updateTask("mdlinkcheck", { status: "done" });
    ledger.updateAgent("w1", { status: "done" });
    later();
    await bot.sync();
    await bot.sync();
    const end = noticesSince();
    expect(end).toHaveLength(1);
    expect(end[0]).toMatch(/^Stream .*mdlinkcheck.* has finished all its tasks and waits to be merged/);
    // The stream's name is its task's id: said once, not as "(mdlinkcheck) in mdlinkcheck".
    expect(end.join("\n")).not.toMatch(/in mdlinkcheck/);
    expect(boards()).toHaveLength(1);
    expect(board.content).toContain("built, waiting to merge");
    await bot.stop();
  });

  it("a stream with more work to do still says each task it built, once, naming the stream only when it differs", async () => {
    const project = testProject(tempRepo());
    const ledger = project.ledger;
    const client = new FakeChatClient(CHANNELS, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: "owner-1", project, notifier: new MemoryNotifier(), pollMs: 0 });
    await bot.start();
    ledger.addStream({ id: "math", lane: "feature", branch: "feat/math" });
    ledger.addTask({ id: "M1", title: "Add sum.js", status: "running", stream_id: "math" });
    ledger.addTask({ id: "M2", title: "Add mul.js", status: "ready", stream_id: "math" });
    await bot.sync();
    ledger.updateTask("M1", { status: "done" });
    await bot.sync();
    expect(client.inChannel("orchestrator").map((m) => m.content).filter((c) => c.startsWith("Built:"))).toEqual(["Built: **Add sum.js** (M1) in math, not landed yet."]);
    await bot.stop();
  });
});
