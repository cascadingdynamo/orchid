import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { setTaskKind } from "../../src/ledger/spec.js";
import { admitFinish, FINISH_ADMITTED, finishOffer, finishTitle } from "../../src/streams/finish.js";
import { nextWork } from "../../src/streams/next.js";
import { recordWait, type WaitKind } from "../../src/streams/pressure.js";
import { git, tempDir, tempRepo, testEnv, testLedger } from "../helpers.js";

/**
 * The finish action (#428): a stuck PR of an approved stream, with no fix round under way, gets one
 * fix task from `orchid next` under integration pressure. The class it guards: an authority bypass
 * through "finishing" work. Each case below names what it holds.
 */

const SRC = path.resolve(import.meta.dirname, "../../src");

/**
 * A ledger with maxStreams 2: with no landing history the norm is 1 PR waiting, so two stuck PRs
 * put integration pressure on.
 */
function project(dir = tempDir()) {
  const ledger = testLedger(path.join(dir, ".orchid", "orchid.db"));
  const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 2, lanes: {} };
  return { dir, ledger, config, ...helpers(ledger, { root: dir, config }) };
}

function helpers(ledger: Ledger, o: { root: string; config: OrchidConfig }) {
  return {
    /** A finished stream with Orchid's PR `pr`, whose land pass saw `kinds` on its head. */
    finished(stream: string, pr: number, kinds: string[], extra: { taskStatus?: "done" | "dropped" } = {}) {
      ledger.addStream({ id: stream, lane: "feature", branch: `orchid/${stream}` });
      ledger.addTask({ id: `${stream}-t`, title: `Work of ${stream}`, status: extra.taskStatus ?? "done", lane: "feature", stream_id: stream });
      ledger.setSetting(`github.pr:${stream}`, JSON.stringify({ number: pr, url: `https://forge.test/pr/${pr}` }));
      ledger.logEvent("stream.pr_opened", { stream, pr });
      recordWait(ledger, o, stream, { number: pr, headSha: `${stream}-head` }, kinds.map((kind) => ({ kind: kind as WaitKind, text: kind })), Date.now(), ["src/x.ts"]);
    },
  };
}

const finishEvents = (ledger: Ledger) => ledger.eventsSince(0, FINISH_ADMITTED);

describe("(a) a stuck PR gets one finish action", () => {
  it("offers one fix task for the oldest stuck PR, admits it into that stream under its approved work, and never twice", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["findings", "ci-queued"]);
    const next = nextWork(p.ledger, p.config, path.join(p.dir, ".orchid"), p.dir);
    expect(next).toMatchObject({ action: "finish", pr: 11, kinds: ["changes"], authorisedBy: "a-t" });
    expect(next.action === "finish" && next.stream.id).toBe("a");

    const t = admitFinish(p.ledger, p.config, "a");
    expect(t).toMatchObject({ id: "a-finish-1", status: "ready", stream_id: "a", parent: "a-t", lane: "feature" });
    expect(t.title).toBe("Finish PR #11 of a: address the changes requested and the open review threads. Only that PR's open findings; new work goes to the inbox");
    // Recorded with its authority, so it can be audited.
    expect(finishEvents(p.ledger).map((e) => e.payload)).toEqual([{ task: "a-finish-1", stream: "a", authorised_by: "a-t", pr: 11, head: "a-head", branch: "orchid/a", kinds: ["changes"] }]);

    // The fix round is under way: `a` continues with it, and is never offered again.
    const after = nextWork(p.ledger, p.config, path.join(p.dir, ".orchid"), p.dir);
    expect(after).toMatchObject({ action: "continue", task: { id: "a-finish-1" } });
    expect(() => admitFinish(p.ledger, p.config, "a")).toThrow(/no finish action now/);
  });

  it("offers it for a conflict with Orchid's own work recorded on the PR (#429's `conflict` kind)", () => {
    const p = project();
    p.finished("a", 11, ["conflict"]);
    p.finished("b", 12, ["changes"]);
    p.finished("c", 13, ["ci-failed"]);
    expect(finishOffer(p.ledger, p.config)).toMatchObject({ pr: 11, kinds: ["conflict"] });
    expect(finishTitle(finishOffer(p.ledger, p.config)!)).toContain("resolve its conflict with Orchid's own work");
  });

  it("offers nothing without integration pressure", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    expect(nextWork(p.ledger, p.config, path.join(p.dir, ".orchid"), p.dir).action).toBe("wait");
  });
});

describe("(c) fail closed: no action for an unapproved or foreign stream, or with nothing to finish", () => {
  const cases: [string, (p: ReturnType<typeof project>) => void][] = [
    ["a stream with no accepted work done", (p) => p.finished("a", 11, ["changes"], { taskStatus: "dropped" })],
    [
      "a spike stream",
      (p) => {
        p.finished("a", 11, ["changes"]);
        setTaskKind(p.ledger, "a-t", "spike");
      },
    ],
    [
      "a stream that is not open",
      (p) => {
        p.finished("a", 11, ["changes"]);
        p.ledger.updateStream("a", { status: "waiting" });
      },
    ],
    [
      "a PR that is not Orchid's own (none saved for the stream)",
      (p) => {
        p.finished("a", 11, ["changes"]);
        p.ledger.setSetting("github.pr:a", undefined);
      },
    ],
    [
      "a record for another PR than the one Orchid opened",
      (p) => {
        p.finished("a", 11, ["changes"]);
        p.ledger.setSetting("github.pr:a", JSON.stringify({ number: 99, url: "" }));
      },
    ],
    ["no open finding or recorded conflict", (p) => p.finished("a", 11, ["ci-failed", "stale-head"])],
  ];
  for (const [name, setup] of cases) {
    it(`offers nothing for ${name}, and admitFinish refuses it`, () => {
      const p = project();
      setup(p);
      // The other stuck PR keeps pressure on; it has a CI failure only, so it is not finishable either.
      p.finished("other", 50, ["ci-failed"]);
      p.finished("third", 51, ["ci-failed"]);
      expect(finishOffer(p.ledger, p.config)).toBeUndefined();
      expect(() => admitFinish(p.ledger, p.config, "a")).toThrow(/no finish action now/);
      expect(p.ledger.getTask("a-finish-1")).toBeUndefined();
      expect(finishEvents(p.ledger)).toEqual([]);
    });
  }
});

describe("(d) no action while a fix round is already running", () => {
  it("offers nothing for a stream with unfinished work in it, or for a head it already admitted one on", () => {
    const p = project();
    p.finished("a", 11, ["findings"]);
    p.finished("b", 12, ["changes"]);
    // A pre-merge review finding filed into `a` is its fix round.
    p.ledger.addTask({ id: "REV-a-1", title: "Finding", status: "ready", lane: "fix", stream_id: "a" });
    expect(finishOffer(p.ledger, p.config)).toMatchObject({ stream: { id: "b" } });
    p.ledger.updateTask("REV-a-1", { status: "done" });
    // Once it is done, `a` gets its round; after that one is done on the same head, `b` is next,
    // and then neither is offered again until the land pass sees a new head.
    admitFinish(p.ledger, p.config, "a");
    p.ledger.updateTask("a-finish-1", { status: "done" });
    expect(finishOffer(p.ledger, p.config)).toMatchObject({ stream: { id: "b" } });
    admitFinish(p.ledger, p.config, "b");
    p.ledger.updateTask("b-finish-1", { status: "done" });
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
  });
});

describe("(e) the finish action's scope can't be widened", () => {
  it("takes only the stream id: a description, branch or other stream passed in never reaches the task", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["changes"]);
    // The offer is for `a`: `b` is refused, and nothing is written.
    expect(() => admitFinish(p.ledger, p.config, "b")).toThrow(/no finish action now/);
    expect(p.ledger.getTask("b-finish-1")).toBeUndefined();
    // Extra arguments, as an agent might try, change nothing.
    const widen = admitFinish as unknown as (...args: unknown[]) => ReturnType<typeof admitFinish>;
    const t = widen(p.ledger, p.config, "a", { title: "Build the new exporter", branch: "orchid/new", stream: "new", plan: "x" }, "Build the new exporter");
    expect(t.title).toBe(finishTitle({ stream: p.ledger.getStream("a")!, pr: 11, head: "a-head", kinds: ["changes"], authorisedBy: "a-t" }));
    expect(t).toMatchObject({ stream_id: "a", parent: "a-t", plan_path: null, depends_on: [] });
    expect(p.ledger.getStream("a")!.branch).toBe("orchid/a");
    expect(p.ledger.listStreams().map((s) => s.id).sort()).toEqual(["a", "b"]);
    expect(finishEvents(p.ledger)[0]!.payload).toMatchObject({ stream: "a", branch: "orchid/a", pr: 11 });
  });
});

describe("(b) and the CLI: `orchid next` admits the finish task; an agent's task still goes to the inbox", () => {
  async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("prints the finish action once, and an agent filing work for the stuck stream files it in the inbox", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ maxStreams: 2, lanes: {} }));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "config");
    mkdirSync(path.join(repo, ".orchid"), { recursive: true });
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const h = helpers(ledger, { root: repo, config: { ...DEFAULT_CONFIG, maxStreams: 2, lanes: {} } });
    h.finished("a", 11, ["changes"]);
    h.finished("b", 12, ["changes"]);
    ledger.close();

    // An agent's own idea for the stream is not finishing work: it goes to the inbox, as before.
    const AGENT = { ORCHID_ROLE: "orchestrator" };
    await orchid(repo, ["task", "add", "X1", "Rewrite the exporter while fixing PR 11"], AGENT);

    const next = await orchid(repo, ["next"]);
    expect(next.out).toContain("Finish stream a: PR #11 is stuck and no fix round is under way, so Orchid added a-finish-1 to it under a-t, its approved work");
    expect(next.out).toContain("--task a-finish-1");
    const again = await orchid(repo, ["next"]);
    expect(again.out).toMatch(/^Continue stream a with a-finish-1/m);

    await orchid(repo, ["task", "add", "X2", "Also add CSV export", "--stream", "a"], AGENT);
    const l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    try {
      expect(l.getTask("X1")!.status).toBe("inbox");
      expect(l.getTask("X2")!.status).toBe("inbox");
      expect(l.listTasks().filter((t) => t.id.includes("-finish-")).map((t) => t.id)).toEqual(["a-finish-1"]);
    } finally {
      l.close();
    }
  });
});

describe("guard: admitFinish is the one admission path, reached only from `orchid next`", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
  const using = (re: RegExp) =>
    files(SRC)
      .filter((f) => re.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();

  it("calls admitFinish only in `orchid next`'s finish case, with the stream that nextWork named", () => {
    expect(using(/\badmitFinish\(/)).toEqual(["cli/app.ts", "streams/finish.ts"]);
    const app = readFileSync(path.join(SRC, "cli/app.ts"), "utf8");
    expect([...app.matchAll(/\badmitFinish\(([^)]*)\)/g)].map((m) => m[1])).toEqual(["p.ledger, config, next.stream.id"]);
    expect(app).toMatch(/case "finish": \{[^}]*admitFinish\(p\.ledger, config, next\.stream\.id\)/);
    // The admission event is written only by admitFinish, and the task only there.
    expect(using(/FINISH_ADMITTED|"stream\.finish_admitted"/)).toEqual(["streams/finish.ts"]);
    expect(using(/-finish-/)).toEqual(["streams/finish.ts"]);
    // admitFinish takes the stream's id and nothing that could describe work.
    expect(readFileSync(path.join(SRC, "streams/finish.ts"), "utf8")).toMatch(/export function admitFinish\(ledger: Ledger, config: OrchidConfig, stream: string\): Task \{/);
  });
});
