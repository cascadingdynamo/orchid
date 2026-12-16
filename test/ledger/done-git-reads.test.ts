import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { execGit } from "../../src/git/daemon-git.js";
import { commitAt, setGateReadTimeout, sharedReads } from "../../src/git/gate-read.js";
import { watchGit } from "../../src/git/process.js";
import { checkMove } from "../../src/ledger/gates.js";
import { git, runPassed, selfChecked, tempRepo, testEnv, testLedger } from "../helpers.js";

/**
 * Guard (#662; class: every done gate asked git the same question for itself). Each gate works out
 * the branch's base and changes (bugs, spec, identity, ratchet, docs, modularity, comments,
 * selfcheck): one done ran merge-base 5 times and 93 git in all. One judgment now asks git each
 * read once (sharedReads, src/git/gate-read.ts), and never past a write.
 *
 * Counted as Orchid's own git invocations (watchGit, src/git/process.ts), not OS processes: macOS's
 * /usr/bin/git is a shim that starts the real git, and a git trace misses a git run with Orchid's
 * own config (GIT_CONFIG_GLOBAL=/dev/null in an agent's place).
 */

afterEach(() => {
  watchGit(undefined);
  vi.useRealTimers();
});

/** The gits `fn` starts, each as its folder and args. */
async function gitsOf(fn: () => unknown): Promise<string[]> {
  const seen: string[] = [];
  watchGit((args, cwd) => seen.push(`${cwd} ${args.join(" ")}`));
  try {
    await fn();
  } finally {
    watchGit(undefined);
  }
  return seen;
}

const twice = (calls: string[]) => calls.filter((c, i) => calls.indexOf(c) !== i);

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: () => {}, err: (t) => err.push(t), echoRuns: false });
  return { code, err: err.join("\n") };
}

const WORKER = { ORCHID_ROLE: "worker", ORCHID_TASK_ID: "A1" };

/** A stream `a` in its own clone whose task A1 is verifying, with a commit, a passing run and a self-check: ready for done. */
async function readyForDone() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ release: { enabled: false, checks: ["npm test"] }, attribution: { claude: false } }));
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e 0" } }));
  writeFileSync(path.join(repo, "lib.js"), "export const f = () => 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "lib");
  await runPassed(orchid(repo, ["task", "add", "A1", "Work a", "--status", "ready"]));
  await runPassed(orchid(repo, ["stream", "open", "a", "--task", "A1", "--branch", "feat/a", "--worktree", "a"]));
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  const place = ledger.getStream("a")!.worktree!;
  const commit = (file: string, text: string) => {
    writeFileSync(path.join(place, file), text);
    git(place, "add", "-A");
    git(place, "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", `work on ${file}`);
  };
  commit("a.js", "export const g = () => 2;\n");
  ledger.updateTask("A1", { status: "verifying" });
  selfChecked(ledger, "A1");
  await runPassed(orchid(place, ["run", "test", "--task", "A1", "--", "node -e 0"], WORKER));
  const ctx = { ledger, orchidDir: path.join(repo, ".orchid"), root: repo, config: loadConfig(repo) };
  return { repo, ledger, place, commit, ctx };
}

/**
 * The caches trust no stamp newer than two seconds (src/fs/stamp-cache.ts), and the test wrote
 * everything within that: the clock is moved a minute ahead, so the count does not depend on how
 * fast the host runs (as test/supervisor/git-cost.test.ts does).
 */
function clockAhead(): void {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now() + 60_000);
}

describe("one done judgment asks git each read once (#662)", () => {
  it("the done gates ask no git question twice, and a commit after the judgment is seen by the next one", async () => {
    const p = await readyForDone();
    clockAhead();
    const judge = () => checkMove(p.ctx, p.ledger.getTask("A1")!, "done");
    let result: ReturnType<typeof judge> | undefined;
    const calls = await gitsOf(() => (result = judge()));
    expect(result).toMatchObject({ ok: true });
    // Each of these was a git process the gates started again for the same answer.
    expect(twice(calls), `asked git twice in one judgment:\n${calls.join("\n")}`).toEqual([]);
    expect(calls.filter((c) => / merge-base --end-of-options HEAD /.test(c))).toHaveLength(1);
    // A new commit with no passing run: the next judgment reads the new head, not the last one's answer.
    p.commit("b.js", "export const h = () => 3;\n");
    expect(judge()).toMatchObject({ ok: false, gate: "evidence", reason: expect.stringContaining(git(p.place, "rev-parse", "HEAD").slice(0, 10)) });
  });

  it("`orchid task done` by a worker starts at most 60 git (was 93)", async () => {
    const p = await readyForDone();
    clockAhead();
    // The judgment (about 30), the review refresh after it, the fetch and stream-start after a done.
    let r: Awaited<ReturnType<typeof orchid>> | undefined;
    const calls = await gitsOf(async () => (r = await orchid(p.place, ["task", "done", "A1"], WORKER)));
    expect(r!.code, r!.err).toBe(0);
    expect(calls.length, calls.join("\n")).toBeLessThanOrEqual(60);
  });
});

describe("sharedReads (#662)", () => {
  it("answers a repeated read once, and asks git again after any other git, such as a commit", () => {
    const repo = tempRepo();
    const first = git(repo, "rev-parse", "HEAD");
    sharedReads(() => {
      const reads = (fn: () => unknown) => {
        const seen: string[] = [];
        watchGit((args) => seen.push(args.join(" ")));
        fn();
        watchGit(undefined);
        return seen.length;
      };
      expect(reads(() => commitAt(repo, "HEAD"))).toBeGreaterThan(0);
      expect(reads(() => expect(commitAt(repo, "HEAD")).toMatchObject({ ok: true, out: first }))).toBe(0);
      // A commit through Orchid's own git: what was read before it is not used again.
      execGit(["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "moved"], { cwd: repo });
      const moved = git(repo, "rev-parse", "HEAD");
      expect(moved).not.toBe(first);
      expect(commitAt(repo, "HEAD")).toMatchObject({ ok: true, out: moved });
    });
  });

  it("never keeps a failed read: once the cause is gone, the same read goes to git again and succeeds", () => {
    const repo = tempRepo();
    sharedReads(() => {
      // A budget no git can meet: the read fails as a timeout would.
      const restore = setGateReadTimeout(1);
      try {
        expect(commitAt(repo, "HEAD")).toMatchObject({ ok: false });
      } finally {
        restore();
      }
      const seen: string[] = [];
      watchGit((args) => seen.push(args.join(" ")));
      const again = commitAt(repo, "HEAD");
      watchGit(undefined);
      expect(again).toMatchObject({ ok: true, out: git(repo, "rev-parse", "HEAD") });
      expect(seen.length).toBeGreaterThan(0);
    });
  });

  it("refuses an async function, whose reads after an await would not be shared", async () => {
    // @ts-expect-error: a function that returns a promise is refused by its type too.
    expect(() => sharedReads(async () => 1)).toThrow("synchronous");
  });

  it("keeps nothing past its call, even one that throws", () => {
    const repo = tempRepo();
    expect(() =>
      sharedReads(() => {
        commitAt(repo, "HEAD");
        throw new Error("stop");
      }),
    ).toThrow("stop");
    // Moved outside any Orchid git: only a read outside the call can see it.
    git(repo, "commit", "-q", "--allow-empty", "-m", "moved");
    expect(commitAt(repo, "HEAD")).toMatchObject({ ok: true, out: git(repo, "rev-parse", "HEAD") });
  });
});
