import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { timedRunner } from "../../src/forge/cli.js";
import { setStartDeadline, START_DEADLINE_MS, within } from "../../src/process/deadline.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * The class these guard (#526): a call on the start path that leaves the process and is awaited
 * with no deadline, so a network stall or a stuck CLI holds `orchid supervise` at start, saying
 * nothing. Each stand-in here never answers: with its deadline removed, its test hangs and fails
 * on its budget. Each sits beside the same start with a stand-in that answers.
 *
 * The start path's calls out of the process, and what bounds each:
 * - Discord's login and ready event: START_DEADLINE_MS, then the start goes on without Discord.
 * - The forge CLI reading where main is (verifiedBase's `gh api`): timedRunner(START_DEADLINE_MS),
 *   which stops the CLI; main is left unverified and the start goes on.
 * - verifiedBase's `git fetch`: 60s (src/authority/real-base.ts); every other git: its budget (src/git/process.ts).
 * - `claude auth status`: 30s (src/supervisor/auth.ts); the update check: STEP_BUDGET_MS (src/update/update.ts).
 * - Discord's channel setup: discord.js's own 15s per request, with 3 retries.
 */

const quiet = { pollMs: 0, watchMs: 0, questionMs: 0 } as const;
const SHORT = 300;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

/** A Discord that takes the login and never says it is ready. */
class SilentDiscord extends FakeChatClient {
  disconnects = 0;
  override connect(): Promise<void> {
    return new Promise(() => {});
  }
  override async disconnect(): Promise<void> {
    this.disconnects++;
    await super.disconnect();
  }
}

describe("every call the start waits on outside the process has a deadline (#526)", () => {
  it("names what bounds every await on the daemon's start path: a new one needs a deadline and a line here", () => {
    // From the project checks to the project's start line: what `orchid supervise` waits on before it runs.
    const text = readFileSync(path.join(import.meta.dirname, "..", "..", "src", "daemon.ts"), "utf8");
    const from = text.indexOf("const skipped = new Set<string>();");
    const to = text.indexOf("running.push({ entry, project, supervisor, bot, syncIssues");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const BOUNDED: Record<string, string> = {
      within: "Discord's login and ready event, under the start deadline",
      verifiedBase: "gh through timedRunner(startDeadlineMs()); git fetch at 60s",
      stopSessionOrphans: "local: ps with its own timeout, a few seconds' grace, at most three rounds",
      serveAgents: "local: binds a socket file",
      "bot.start": "connects the client the deadline above already connected; channel setup is discord.js REST, 15s per request",
      "supervisor.start": "local: ledger and timers; a session's own start has its timer (src/supervisor/session-start.ts)",
      // Inside callbacks made during the start, run later, never awaited by it.
      runAsOwner: "runs on an owner's confirmed Discord command, after the start",
      "supervisor?.noticePause": "runs on an owner's confirmed Discord command, after the start",
      syncGitHub: "the issue sync pass, started with `void`, never awaited by the start",
      roadmapPass: "the issue sync pass, started with `void`, never awaited by the start",
    };
    const section = text.slice(from, to);
    const awaited = [...section.matchAll(/\bawait\s+([A-Za-z_][\w.?!]*)\(/g)].map((m) => m[1]!);
    expect(awaited.filter((c) => !(c in BOUNDED))).toEqual([]);
    expect(Object.keys(BOUNDED).filter((c) => !awaited.includes(c))).toEqual([]);
    // The start's forge is the timed one.
    expect(section).toContain("projectForge(entry.root, config, timedRunner(startDeadlineMs()))");
  });

  it("keeps the deadline at 30s, the wait a slow but working network still makes", () => {
    expect(START_DEADLINE_MS).toBe(30_000);
  });

  it("starts without Discord, saying why, when Discord never gets ready", async () => {
    restore = setStartDeadline(SHORT);
    const client = new SilentDiscord();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner" }, ...quiet, log: (l) => lines.push(l) });
    try {
      expect(lines).toContain(`Starting without Discord: Discord (login and ready) did not answer within ${SHORT / 1000}s. Alerts and questions come to this terminal; restart Orchid to try Discord again.`);
      expect(lines.join("\n")).not.toContain("Discord bot ready");
      expect(lines.at(-1)).toMatch(/^\[app\] supervising /);
      // The half-made connection is closed, so it can't connect later behind the owner's back.
      expect(client.disconnects).toBe(1);
      expect(daemon.projects[0]!.bot).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo"));

  it("starts with Discord when Discord answers", async () => {
    restore = setStartDeadline(SHORT);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), chat: { client: new FakeChatClient(), ownerId: "owner" }, ...quiet, log: (l) => lines.push(l) });
    try {
      expect(lines.join("\n")).not.toContain("Starting without Discord");
      expect(lines.join("\n")).toContain("[app] Discord bot ready");
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo"));

  it("still fails the start when Discord refuses the login, rather than hiding it", async () => {
    const client = new FakeChatClient();
    client.connect = () => Promise.reject(new Error("An invalid token was provided."));
    await expect(startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner" }, ...quiet, log: () => {} })).rejects.toThrow("An invalid token was provided.");
  }, budget(20_000, "starts a daemon on a temp repo"));

  it("a deadline that passes keeps the call's own answer when it comes first", async () => {
    await expect(within(Promise.resolve("yes"), SHORT, "x")).resolves.toBe("yes");
    await expect(within(Promise.reject(new Error("no")), SHORT, "x")).rejects.toThrow("no");
  });

  describe.skipIf(process.platform === "win32")("with a stand-in gh on PATH", () => {
    /** A GitHub project whose `gh` is the given script; issue sync in dry-run, so only the start's gh call runs. */
    function githubProject(script: (head: string) => string) {
      const repo = tempRepo();
      git(repo, "remote", "add", "origin", "https://github.com/example/demo.git");
      writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "example/demo", dryRun: true } }));
      const bin = path.join(tempDir(), "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "gh"), script(git(repo, "rev-parse", "HEAD")));
      chmodSync(path.join(bin, "gh"), 0o755);
      const was = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${was}`;
      const back = setStartDeadline(SHORT);
      restore = () => {
        process.env.PATH = was;
        back();
      };
      return repo;
    }

    it("starts, saying gh did not answer, when gh never answers (and ignores SIGTERM)", async () => {
      const repo = githubProject(() => `#!/bin/sh\ntrap "" INT TERM\nexec sleep 600\n`);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
      try {
        const said = lines.find((l) => l.includes("did not answer"));
        expect(said, lines.join("\n")).toBe(`[app] Orchid can't read where main really is: asking the forge failed (gh api -X GET repos/example/demo/git/ref/heads/main did not answer within ${SHORT / 1000}s; Orchid stopped it).`);
        expect(lines.at(-1)).toMatch(/^\[app\] supervising /);
      } finally {
        await daemon.stop();
      }
    }, budget(20_000, "starts a daemon on a temp repo"));

    it("says nothing of a deadline when gh answers", async () => {
      const repo = githubProject((head) => `#!/bin/sh\necho '{"object":{"sha":"${head}","type":"commit"}}'\n`);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
      try {
        expect(lines.join("\n")).not.toContain("did not answer");
        expect(lines.at(-1)).toMatch(/^\[app\] supervising /);
      } finally {
        await daemon.stop();
      }
    }, budget(20_000, "starts a daemon on a temp repo"));

    it("timedRunner stops a gh that never answers and names it; an answering gh's output comes back", async () => {
      githubProject(() => `#!/bin/sh\ncase "$1" in slow) trap "" TERM; exec sleep 600;; esac\necho hello\n`);
      await expect(timedRunner(SHORT)("gh", ["slow"])).rejects.toThrow(`gh slow did not answer within ${SHORT / 1000}s; Orchid stopped it`);
      await expect(timedRunner(SHORT)("gh", ["fast"])).resolves.toBe("hello\n");
    });
  });
});
