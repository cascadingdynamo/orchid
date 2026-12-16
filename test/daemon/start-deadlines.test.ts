import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli as runOrchid } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import { START_NO_DISCORD } from "../../src/ledger/answer-how.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { timedRunner } from "../../src/forge/cli.js";
import { PASS_DEADLINE_MS, setPassDeadline, setStartDeadline, START_DEADLINE_MS, within } from "../../src/process/deadline.js";
import { setTerminalForTests } from "../../src/shell/process-tree.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempDir, tempRepo, testEnv } from "../helpers.js";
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
 * - verifiedBase's `git fetch`: up to two fetches one after the other, 60s each (src/authority/real-base.ts),
 *   so with gh's 30s the forge check can take 150s at worst; every other git: its budget (src/git/process.ts).
 * - `claude auth status`: 30s (src/supervisor/auth.ts); the update check: STEP_BUDGET_MS (src/update/update.ts).
 * - Discord's channel setup: discord.js's own 15s per request, with 3 retries.
 */

const quiet = { pollMs: 0, watchMs: 0, questionMs: 0 } as const;
const SHORT = 300;
const SKIPPED_LINE = `Starting without Discord: Discord (login and ready) did not answer within ${SHORT / 1000}s. Alerts and questions come to this terminal; stop Orchid and start it again (orchid supervise) to try Discord again.`;

/** `orchid <argv>` in `cwd`, in this process: what it printed. */
async function runCli(argv: string[], cwd: string): Promise<string> {
  const out: string[] = [];
  await runOrchid(argv, { cwd, env: testEnv(), out: (l) => out.push(l), err: (l) => out.push(l) });
  return out.join("\n");
}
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

/**
 * A GitHub project whose `gh` is the given script, with the start's and the passes' deadlines short.
 * Issue sync in dry-run unless `sync`, so only the start's gh call runs. A gh that answers gets
 * `ms` room, so a loaded machine's slow process start is not taken for a hang.
 */
function githubProject(script: (head: string) => string, sync = false, ms = SHORT) {
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", "https://github.com/example/demo.git");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "example/demo", dryRun: !sync } }));
  const bin = path.join(tempDir(), "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), script(git(repo, "rev-parse", "HEAD")));
  chmodSync(path.join(bin, "gh"), 0o755);
  const was = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${was}`;
  const backs = [setStartDeadline(ms), setPassDeadline(ms), setTerminalForTests(false)];
  restore = () => {
    process.env.PATH = was;
    backs.forEach((b) => b());
  };
  return repo;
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
      verifiedBase: "gh through timedRunner(startDeadlineMs()); then up to two git fetches at 60s each",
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
      expect(lines).toContain(SKIPPED_LINE);
      expect(lines.join("\n")).not.toContain("Discord bot ready");
      expect(lines).toContainEqual(expect.stringMatching(/^\[app\] supervising /));
      expect(daemon.projects[0]!.bot).toBeUndefined();
      expect(daemon.discordSkipped).toBeDefined();
      // Never closed mid-login: discord.js's login goes on to the gateway after a destroy (#526 review).
      expect(client.disconnects).toBe(0);
    } finally {
      await daemon.stop();
    }
    // The stop closes it.
    expect(client.disconnects).toBe(1);
  }, budget(20_000, "starts a daemon on a temp repo"));

  it("closes a Discord that gets ready after the deadline, and makes no bot on it", async () => {
    restore = setStartDeadline(SHORT);
    const client = new FakeChatClient();
    let ready!: () => void;
    const late = new Promise<void>((r) => (ready = r));
    client.connect = async () => {
      await late;
      client.connected = true;
    };
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo() }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner" }, ...quiet, log: (l) => lines.push(l) });
    try {
      expect(lines).toContain(SKIPPED_LINE);
      ready();
      await new Promise((r) => setTimeout(r, 50));
      expect(client.connected).toBe(false);
      expect(client.sent).toEqual([]);
      expect(client.posts).toEqual([]);
      expect(daemon.projects[0]!.bot).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo"));

  it("tells the owner of a start without Discord by push, in the ledger and in orchid status, and the restart it names tries Discord", async () => {
    restore = setStartDeadline(SHORT);
    const repo = tempRepo();
    const pushed: string[] = [];
    const notifier = { push: async (title: string, message: string) => void pushed.push(`${title}: ${message}`) };
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), chat: { client: new SilentDiscord(), ownerId: "owner" }, notifier, startCommand: START_NO_DISCORD, ...quiet, log: (l) => lines.push(l) });
    const ledger = daemon.projects[0]!.project.ledger;
    try {
      expect(pushed).toEqual([`Orchid started without Discord: ${SKIPPED_LINE}`]);
      expect(ledger.listEvents({ kind: "orchid.discord_skipped" })).toHaveLength(1);
      const status = await runCli(["status", "--no-reconcile"], repo);
      expect(status).toContain(`Orchid is running without Discord: ${SKIPPED_LINE.slice("Starting without Discord: ".length)}`);
      // The terminal's question blocks name a restart that tries Discord, as the line above says.
      ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "The checks pass." });
      daemon.tellOwner();
      const block = lines.at(-1)!;
      expect(block).toContain("then start it again: orchid supervise");
      expect(block).not.toContain("--no-discord");
    } finally {
      await daemon.stop();
    }
    expect(await runCli(["status", "--no-reconcile"], repo)).not.toContain("without Discord");
  }, budget(30_000, "starts a daemon on a temp repo and runs orchid status twice"));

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
    it("starts, saying gh did not answer, when gh never answers (and ignores SIGTERM)", async () => {
      const repo = githubProject(() => `#!/bin/sh\ntrap "" INT TERM\nexec sleep 600\n`);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
      try {
        const said = lines.find((l) => l.includes("did not answer"));
        expect(said, lines.join("\n")).toBe(`[app] Orchid can't read where main really is: asking the forge failed (gh api -X GET repos/example/demo/git/ref/heads/main did not answer within ${SHORT / 1000}s; Orchid stopped it).`);
        expect(lines).toContainEqual(expect.stringMatching(/^\[app\] supervising /));
      } finally {
        await daemon.stop();
      }
    }, budget(20_000, "starts a daemon on a temp repo"));

    it("says nothing of a deadline when gh answers", async () => {
      const repo = githubProject((head) => `#!/bin/sh\necho '{"object":{"sha":"${head}","type":"commit"}}'\n`, false, 10_000);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
      try {
        expect(lines.join("\n")).not.toContain("did not answer");
        expect(lines).toContainEqual(expect.stringMatching(/^\[app\] supervising /));
      } finally {
        await daemon.stop();
      }
    }, budget(20_000, "starts a daemon on a temp repo"));

    it("timedRunner stops a gh that never answers and names it; an answering gh's output comes back", async () => {
      githubProject(() => `#!/bin/sh\ncase "$1" in slow) trap "" TERM; exec sleep 600;; esac\necho hello\n`);
      await expect(timedRunner(SHORT)("gh", ["slow"])).rejects.toThrow(`gh slow did not answer within ${SHORT / 1000}s; Orchid stopped it`);
      await expect(timedRunner(10_000)("gh", ["fast"])).resolves.toBe("hello\n");
    });

    it.each(["wait", "exit 0"])("timedRunner stops a child holding pipes open whether the gh wrapper waits or exits first (%s)", async (end) => {
      const pidFile = path.join(tempDir(), "child.pid");
      githubProject(() => `#!/bin/sh\ntrap "" TERM\nsleep 4 &\necho $! > '${pidFile}'\n${end}\n`);
      const started = Date.now();
      // Exactly this: no note that what it started may still run.
      await expect(timedRunner(SHORT)("gh", ["api"])).rejects.toThrow(new RegExp(`^gh api did not answer within ${SHORT / 1000}s; Orchid stopped it$`));
      // Answered once the group was gone, not after the leftover wait (LEFTOVER_WAIT_MS).
      expect(Date.now() - started).toBeLessThan(3000);
      const child = Number(readFileSync(pidFile, "utf8"));
      const alive = () => {
        try {
          process.kill(child, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(child).toBeGreaterThan(0);
      expect(alive()).toBe(false);
    });

    it.each(["wait", "exit 0"])("timedRunner in a terminal bounds inherited pipes and reports the surviving child whether the wrapper waits or exits first (%s)", async (end) => {
      const pidFile = path.join(tempDir(), "child.pid");
      githubProject(() => `#!/bin/sh\ntrap "" TERM\nsleep 4 &\necho $! > '${pidFile}'\n${end}\n`);
      // In a terminal gh stays in Orchid's group, so a Ctrl+C reaches it; its group is not Orchid's to kill.
      const back = setTerminalForTests(true);
      const started = Date.now();
      try {
        await expect(timedRunner(SHORT)("gh", ["api"])).rejects.toThrow(`gh api did not answer within ${SHORT / 1000}s; Orchid stopped it (what it started may still be running (Orchid runs in a terminal, so it stops only the program itself))`);
        expect(Date.now() - started).toBeLessThan(3000);
      } finally {
        back();
        // The sleep this test's stand-in started, by its own pid.
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      }
    });
  });
});

/**
 * The class these guard (#686): a background pass that awaits the forge's CLI with no deadline, so
 * one hung gh keeps its busy flag set and the pass never runs again, saying nothing. The passes' gh
 * calls run through timedRunner(passDeadlineMs()); with that removed, these tests hang and fail.
 */
describe.skipIf(process.platform === "win32")("a background pass whose gh never answers ends within its deadline and runs again (#686)", () => {
  /** A gh that never answers (and ignores SIGTERM), writing each call to a file first. */
  const silent = (calls: string) => () => `#!/bin/sh\necho "$*" >> '${calls}'\ntrap "" INT TERM\nexec sleep 600\n`;
  /** A gh that answers: main's head for the ref, an empty list for anything else. */
  const answering = (calls: string) => (head: string) => `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in *git/ref/heads/*) echo '{"object":{"sha":"${head}","type":"commit"}}';; *) echo '[]';; esac\n`;
  const count = (calls: string) => readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  const timed = async (work: () => Promise<void>) => {
    const started = Date.now();
    await work();
    return Date.now() - started;
  };
  /** One issue sync of the test's own, awaited to its end: the start's (started with `void`) may still run, and a sync while one runs returns at once. */
  const ownSync = async (daemon: { projects: { syncIssues?: () => Promise<void> }[] }, calls: string) => {
    for (let i = 0; i < 100; i++) {
      const before = existsSync(calls) ? count(calls) : 0;
      await daemon.projects[0]!.syncIssues!();
      if (existsSync(calls) && count(calls) > before) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the issue sync never ran");
  };
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  };

  it("keeps the passes' deadline at 5 minutes, longer than the start's: a big issue list or a merge can take that long", () => {
    expect(PASS_DEADLINE_MS).toBe(300_000);
    expect(PASS_DEADLINE_MS).toBeGreaterThan(START_DEADLINE_MS);
  });

  it("every forge the daemon's passes build after the start goes through timedRunner(passDeadlineMs())", () => {
    // Name-based (it cannot see a forge class's own default execRunner, or a forge made in another
    // file and passed in): a new projectForge/requireForge/recordOptions call here fails until timed.
    const text = readFileSync(path.join(import.meta.dirname, "..", "..", "src", "daemon.ts"), "utf8");
    const calls = text.split("\n").filter((l) => /\b(projectForge|requireForge|recordOptions)\(/.test(l));
    const NO_CALL = [
      "!projectForge(entry.root, config)) {", // only whether a forge is configured
      "compare: projectForge(root, cfg)?.compareUrl,", // builds a URL, runs nothing
      "projectForge(entry.root, config, timedRunner(startDeadlineMs()))", // the start's, guarded above
    ];
    expect(calls.filter((l) => !l.includes("timedRunner(passDeadlineMs())") && !NO_CALL.some((n) => l.includes(n)))).toEqual([]);
    expect(calls.length).toBeGreaterThanOrEqual(8);
  });

  it("the land pass ends at the deadline when gh never answers, says so once, and checks again on the next pass", async () => {
    const calls = path.join(tempDir(), "calls");
    const repo = githubProject(silent(calls));
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
    try {
      expect(await timed(() => daemon.land())).toBeLessThan(5000);
      const said = lines.filter((l) => l.includes("did not answer"));
      expect(said).toEqual([`[app] Nothing lands or releases: Orchid can't read where main really is: asking the forge failed (gh api -X GET repos/example/demo/git/ref/heads/main did not answer within ${SHORT / 1000}s; Orchid stopped it).`]);
      const first = count(calls);
      expect(await timed(() => daemon.land())).toBeLessThan(5000);
      // Run again, not held by the first: gh asked again, and the same problem not said twice.
      expect(count(calls)).toBeGreaterThan(first);
      expect(lines.filter((l) => l.includes("did not answer"))).toEqual(said);
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo and runs two land passes"));

  it("the land pass reads main and goes on when gh answers", async () => {
    const calls = path.join(tempDir(), "calls");
    const repo = githubProject(answering(calls), false, 10_000);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
    try {
      await daemon.land();
      expect(lines.join("\n")).not.toMatch(/did not answer|Nothing lands|landing pass failed/);
      expect(readFileSync(calls, "utf8")).toContain("git/ref/heads/main");
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo"));

  it("the issue sync ends at the deadline when gh never answers, says which command, and runs again on the next pass", async () => {
    const calls = path.join(tempDir(), "calls");
    const repo = githubProject(silent(calls), true);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
    const failed = () => lines.filter((l) => l.startsWith("[app] GitHub sync failed: "));
    try {
      // The start's own sync (started with `void`).
      await until(() => failed().length > 0);
      expect(failed()).toHaveLength(1);
      expect(failed()[0]).toMatch(new RegExp(`^\\[app\\] GitHub sync failed: gh api -X GET repos/example/demo/issues .* did not answer within ${SHORT / 1000}s; Orchid stopped it$`));
      const first = count(calls);
      // The next pass is not held by the first one's busy flag.
      expect(await timed(() => daemon.projects[0]!.syncIssues!())).toBeLessThan(5000);
      expect(count(calls)).toBeGreaterThan(first);
      expect(failed()).toHaveLength(2);
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo and runs two issue syncs"));

  it("the issue sync runs with nothing about a deadline when gh answers", async () => {
    const calls = path.join(tempDir(), "calls");
    const repo = githubProject(answering(calls), true, 10_000);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), ...quiet, log: (l) => lines.push(l) });
    try {
      await ownSync(daemon, calls);
      expect(readFileSync(calls, "utf8")).toContain("repos/example/demo/issues");
      expect(lines.join("\n")).not.toMatch(/did not answer|GitHub sync failed/);
    } finally {
      await daemon.stop();
    }
  }, budget(20_000, "starts a daemon on a temp repo"));
});
