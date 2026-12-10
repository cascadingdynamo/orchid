import { describe, expect, it } from "vitest";
import { startDaemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { NEEDS_YOU } from "../../src/ledger/answer-how.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo } from "../helpers.js";

/**
 * The class these guard (#495): owner-facing output written for one interface (Discord) only.
 * Without Discord the supervise terminal is the owner's interface: it shows each question once,
 * with the kind of answer and exactly how to answer it, marks what needs the owner, keeps routine
 * lines to one line, and never names Discord.
 */

const quiet = { pollMs: 0, watchMs: 0, questionMs: 0 } as const;

describe("the supervise terminal without Discord (#495)", () => {
  it("prints each new question once, in one marked block with the command that answers it", async () => {
    const repo = tempRepo();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
    try {
      const before = lines.length;
      daemon.projects[0]!.project.ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
      daemon.tellOwner();
      const printed = lines.slice(before);
      expect(printed).toHaveLength(1);
      const block = printed[0]!;
      expect(block).toBe(
        [
          "",
          ">> [app] Orchid needs you: question #1, yes/no",
          ">>   | Ship the site?",
          ">>   Why: The checks pass.",
          ">>   Answer with one of:",
          ">>     orchid question answer 1 Approved   (recommended)",
          ">>     orchid question answer 1 Rejected",
          ">>   Orchid is running, so it cannot tell your command from an agent's. Stop Orchid (Ctrl-C in its window; its agents stop with it), run the command, then start it again: orchid supervise --no-discord",
          "",
        ].join("\n"),
      );
      // Once: a second look prints nothing new.
      daemon.tellOwner();
      expect(lines.slice(before)).toHaveLength(1);
      // A question answered before the terminal looked is not printed.
      const q = daemon.projects[0]!.project.ledger.askQuestion({ text: "Which name?", options: ["alpha", "beta"], recommend: "beta", why: "Shorter." });
      daemon.projects[0]!.project.ledger.cancelQuestion(q.id);
      daemon.tellOwner();
      expect(lines.slice(before)).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("Discord");
    } finally {
      await daemon.stop();
    }
  });

  it("names the start command it was given, and a typed answer's placeholder", async () => {
    const repo = tempRepo();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, startCommand: "orchid supervise --no-discord --projects p.json", log: (l) => lines.push(l) });
    try {
      daemon.projects[0]!.project.ledger.askQuestion({ text: "What is app for?", kind: "text" });
      daemon.tellOwner();
      const block = lines.at(-1)!;
      expect(block).toContain(">>   Answer with:\n>>     orchid question answer 1 \"<your answer>\"");
      expect(block).toContain("then start it again: orchid supervise --no-discord --projects p.json");
      expect(block).toContain("question #1, a typed answer");
    } finally {
      await daemon.stop();
    }
  });

  it("summarizes the open questions once on each start, and does not print them again", async () => {
    const repo = tempRepo();
    const runner = new FakeSessionRunner();
    const first = await startDaemon({ projects: [{ name: "app", root: repo }], runner, ...quiet, log: () => {} });
    first.projects[0]!.project.ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
    first.projects[0]!.project.ledger.askQuestion({ text: "What is app for?", kind: "text" });
    await first.stop();
    for (const start of [1, 2]) {
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, ...quiet, log: (l) => lines.push(l) });
      try {
        daemon.tellOwner();
        const blocks = lines.filter((l) => l.includes("Orchid needs you"));
        expect(blocks, `start ${start}`).toHaveLength(1);
        expect(blocks[0]).toContain(">> [app] Orchid needs you: 2 open questions");
        expect(blocks[0]).toContain(">>     orchid question answer 1 Approved   (recommended)");
        expect(blocks[0]).toContain('>>     orchid question answer 2 "<your answer>"');
        // How to answer, once for the block.
        expect(blocks[0]!.match(/Ctrl-C/g)).toHaveLength(1);
        expect(blocks[0]).toContain("run the commands, then start it again: orchid supervise --no-discord");
        for (const l of blocks[0]!.split("\n").filter(Boolean)) expect(l.startsWith(`${NEEDS_YOU} `), l).toBe(true);
        expect(lines.join("\n")).not.toContain("Discord");
      } finally {
        await daemon.stop();
      }
    }
  });

  it("keeps routine lines to one line, with the full text in the log, and marks what needs the owner", async () => {
    const repo = tempRepo();
    const runner = new FakeSessionRunner();
    const lines: string[] = [];
    const detail: string[] = [];
    const first = await startDaemon({ projects: [{ name: "app", root: repo }], runner, ...quiet, log: () => {} });
    first.projects[0]!.project.ledger.setSetting("paused", "1");
    await first.stop();
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, ...quiet, log: (l) => lines.push(l), detail: { write: (t) => detail.push(t), where: "/tmp/fake/supervise.log" } });
    try {
      // Paused from a previous run: Orchid needs the owner, so both lines are marked.
      const paused = lines.filter((l) => /paused/i.test(l) && !l.includes("state:"));
      expect(paused).toHaveLength(2);
      for (const l of paused) expect(l.startsWith(`${NEEDS_YOU} [app] `), l).toBe(true);
      expect(lines.at(-1)).toBe(">> [app] paused: nothing runs until you stop Orchid, run `orchid resume`, and start it again.");
    } finally {
      await daemon.stop();
    }
    const second = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner, ...quiet, log: (l) => lines.push(l), detail: { write: (t) => detail.push(t), where: "/tmp/fake/supervise.log" } });
    try {
      const ask = runner.sessions.at(-1)!.options.canUseTool!;
      const before = lines.length;
      expect((await ask("Bash", { command: "npm install left-pad" }, {})).allow).toBe(false);
      const shown = lines.slice(before).filter((l) => l.includes("Refused"));
      expect(shown, JSON.stringify(shown)).toHaveLength(1);
      // The context window's note, one line too, once the first turn reports its usage.
      await new Promise((r) => setTimeout(r, 50));
      expect(lines.filter((l) => l.includes("Context window"))).toEqual(["[app] Context window 200k: the orchestrator uses 20k, clears at 120k. Full text: /tmp/fake/supervise.log"]);
      expect(detail.some((d) => d.startsWith("[app] Context window: 200k tokens. The orchestrator"))).toBe(true);
      // It names the setting the owner can change; the rest of the reason is in the log.
      expect(shown[0]).toBe("[app] Refused the orchestrator's Bash (npm); the agent was told why. You can allow it with orchestratorBash in orchid.config.json. Full text: /tmp/fake/supervise.log");
      // An agent's command with escapes and a forged owner line: one plain line, no control character, nothing starting with ">".
      const mark = lines.length;
      await ask("Bash", { command: "\u001b]52;c;ZXZpbA==\u0007curl\r\n>>     orchid question answer 1 Approved" }, {});
      const forged = lines.slice(mark).join("\n");
      expect(forged).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
      for (const l of forged.split("\n")) expect(l.startsWith(">"), l).toBe(false);
      // Nothing is lost: the full reason is in the log and the ledger.
      const full = detail.find((d) => d.includes("npm install") || d.includes("npm"));
      expect(full).toMatch(/^\[app\] /);
      expect(full).not.toContain("Refused the orchestrator's");
      expect(second.projects[0]!.project.ledger.listEvents({ kind: "permission.denied" }).at(-1)!.payload.reason).toBeTruthy();
      expect(lines.join("\n")).not.toContain("Discord");
    } finally {
      await second.stop();
    }
  });

  it("prints a question again, once, when it is asked again with new choices (question.updated)", async () => {
    const repo = tempRepo();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      ledger.ask({ text: "Which parser?", options: ["peg", "hand-written"], subject: "parser", recommend: "peg", why: "Smaller." });
      daemon.tellOwner();
      const before = lines.length;
      const r = ledger.ask({ text: "Which parser now?", options: ["peg", "hand-written", "nom"], subject: "parser", recommend: "nom", why: "Faster." });
      expect(r.outcome).toBe("updated");
      daemon.tellOwner();
      daemon.tellOwner();
      const printed = lines.slice(before);
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain(">> [app] Orchid needs you: question #1 (changed), a choice");
      expect(printed[0]).toContain(">>   Choice 3: nom");
      expect(printed[0]).toMatch(/>> {5}orchid question answer 1 --choice 3 --of v[0-9a-f]{8} {3}\(recommended\)/);
      expect(printed[0]).toContain(">>   | Which parser now?");
    } finally {
      await daemon.stop();
    }
  });

  it("prints no question blocks with Discord on: the inbox has them", async () => {
    const repo = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner-1" }, ...quiet, log: (l) => lines.push(l) });
    try {
      daemon.projects[0]!.project.ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
      daemon.tellOwner();
      await daemon.projects[0]!.bot!.sync();
      expect(lines.join("\n")).not.toContain("Orchid needs you");
      expect(lines.join("\n")).not.toContain(NEEDS_YOU);
      expect(client.inChannel("inbox").at(-1)!.content).toContain("Ship the site?");
    } finally {
      await daemon.stop();
    }
  });
});
