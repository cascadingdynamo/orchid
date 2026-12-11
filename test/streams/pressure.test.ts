import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { checksState } from "../../src/forge/pulls.js";
import { markPromoted } from "../../src/direction/serves.js";
import { recordServes, setFoundBy } from "../../src/direction/record.js";
import type { Ledger, Task } from "../../src/ledger/ledger.js";
import { Account, accountAllows, fairShares } from "../../src/streams/account.js";
import { landReady } from "../../src/streams/land.js";
import { afterMerged } from "../../src/streams/merge.js";
import { canOpen, nextWork, reportClaim } from "../../src/streams/next.js";
import { blockedBy, clearWait, headWaits, integrationPressure, landingHistory, landPassDone, pressureLines, recordWait, waitLabel, type WaitKind } from "../../src/streams/pressure.js";
import { usageBudget } from "../../src/streams/usage.js";
import { onCleanup, tempDir, tempRepo, testLedger } from "../helpers.js";
import { finish, landEnv, world } from "./merge-world.js";

/**
 * Finish before starting (#319). Integration pressure is a separate input to canOpen and
 * `orchid next`, measured from the project's own landings, and counts only waits Orchid can act on.
 * Scenarios 1-7 are the owner's, from the approval on #319.
 */

const H = 3_600_000;
// Now, as canOpen reads it: records are written on the same clock.
const T0 = Date.now();

function project(maxStreams = 4) {
  let clock = T0;
  const dir = tempDir();
  const ledger = testLedger(path.join(dir, "orchid.db"), { now: () => new Date(clock) });
  const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams, lanes: {} };
  const o = { root: dir, config };
  return {
    dir,
    ledger,
    config,
    now: () => clock,
    at: (ms: number) => {
      clock = ms;
    },
    /** A ready task whose plan names `files`. */
    ready(id: string, files: string[], extra: Partial<Task> = {}) {
      const plan = path.join(dir, "plans", `${id}.md`);
      mkdirSync(path.dirname(plan), { recursive: true });
      writeFileSync(plan, `# ${id}\n\n## Files\n\n${files.map((f) => `- \`${f}\``).join("\n")}\n`);
      return ledger.addTask({ id, title: `Task ${id}`, status: "ready", lane: "feature", plan_path: plan, ...extra } as Parameters<Ledger["addTask"]>[0]);
    },
    /** A finished stream with PR `pr` whose land pass saw `kinds`, changing `files`. */
    finished(stream: string, pr: number, kinds: WaitKind[], files: string[], o2: { lane?: string; owns?: string[] } = {}) {
      ledger.addStream({ id: stream, lane: o2.lane ?? "feature", branch: `orchid/${stream}`, owned_paths: o2.owns ?? [] });
      ledger.addTask({ id: `${stream}-t`, title: `Work of ${stream}`, status: "done", lane: o2.lane ?? "feature", stream_id: stream });
      ledger.setSetting(`github.pr:${stream}`, JSON.stringify({ number: pr, url: `https://forge.test/pr/${pr}` }));
      ledger.logEvent("stream.pr_opened", { stream, pr });
      recordWait(ledger, o, stream, { number: pr, headSha: `${stream}-head` }, kinds.map((kind) => ({ kind, text: kind })), clock, files);
    },
    /** The land pass sees the same wait again on the same head (at the current clock). */
    refresh(stream: string, pr: number, kinds: WaitKind[], files: string[]) {
      recordWait(ledger, o, stream, { number: pr, headSha: `${stream}-head` }, kinds.map((kind) => ({ kind, text: kind })), clock, files);
    },
    /** `n` earlier landings, one opened every `every` ms, each merged `takes` ms after it opened. */
    landed(n: number, every: number, takes: number) {
      for (let i = 0; i < n; i++) {
        clock = T0 - 1000 * H + i * every;
        ledger.logEvent("stream.pr_opened", { stream: `old-${i}`, pr: i + 1 });
        clock += takes;
        ledger.logEvent("stream.pr_merged", { stream: `old-${i}`, pr: i + 1 });
      }
      clock = T0;
    },
  };
}

describe("the wait reasons are one structured type", () => {
  it("splits a check waiting for a runner from one running and one failed", () => {
    const s = checksState(
      [
        { name: "mac", status: "queued", conclusion: null },
        { name: "linux", status: "in_progress", conclusion: null },
        { name: "win", status: "completed", conclusion: "failure" },
      ],
      ["mac", "linux", "win", "lint"],
    );
    expect(s).toMatchObject({ green: false, queued: ["mac"], pending: ["linux"], failed: ["win"], missing: ["lint"] });
  });

  it("keeps the record's since across passes on one head, resets it on a new head, and clears it on merge", () => {
    const p = project();
    p.finished("a", 10, ["ci-queued"], ["src/a.ts"]);
    const o = { root: p.dir, config: p.config };
    const first = integrationPressure(p.ledger, p.config).external[0]!.since;
    p.at(T0 + H);
    recordWait(p.ledger, o, "a", { number: 10, headSha: "a-head" }, [{ kind: "ci-queued", text: "" }], p.now(), ["src/a.ts"]);
    expect(integrationPressure(p.ledger, p.config, p.now()).external[0]!.since).toBe(first);
    recordWait(p.ledger, o, "a", { number: 10, headSha: "a-new" }, [{ kind: "ci-queued", text: "" }], p.now(), ["src/a.ts"]);
    expect(integrationPressure(p.ledger, p.config, p.now()).external[0]!.since).toBe(new Date(T0 + H).toISOString());
    afterMerged(p.ledger, "a");
    expect(p.ledger.settingsWithPrefix("land.wait:")).toEqual([]);
    clearWait(p.ledger, "a");
  });

  it("guard: only pressure.ts reads a land.wait record, and canOpen and the claim import blockedBy instead of restating it", () => {
    const src = path.join(import.meta.dirname, "..", "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const readers = files(src).filter((f) => readFileSync(f, "utf8").includes("land.wait:"));
    expect(readers.map((f) => path.relative(src, f).split(path.sep).join("/"))).toEqual(["streams/pressure.ts"]);
    const next = readFileSync(path.join(src, "streams", "next.ts"), "utf8");
    expect(next).toContain("blockedBy(ledger, t, p)");
    expect(next).toContain("blockedBy(ledger, t, pressure)");
    expect(readFileSync(path.join(src, "streams", "pressure.ts"), "utf8")).not.toMatch(/fixOnly/);
  });
});

/** Open streams in `w` for `ids` in order until one is refused: what opened, and why the next did not. */
function openAll(w: ReturnType<typeof project>, config: OrchidConfig, account: Account, ids: string[]): { ids: string[]; refused?: string } {
  const out: string[] = [];
  for (const id of ids) {
    const r = canOpen(w.ledger, config, "feature", { root: w.dir, account, task: [w.ledger.getTask(id)!] });
    if (!r.ok) return { ids: out, refused: r.reason };
    w.ledger.addStream({ id: `b-${id.toLowerCase()}`, lane: "feature" });
    w.ledger.updateTask(id, { stream_id: `b-${id.toLowerCase()}` });
    out.push(id);
  }
  return { ids: out };
}

describe("records, order and closed PRs", () => {
  it("ignores a record the land pass has not refreshed for 3 of its passes", () => {
    const p = project(4);
    p.finished("a", 11, ["changes"], ["src/a/x.ts"]);
    landPassDone(p.ledger); // the pass that wrote it
    landPassDone(p.ledger);
    landPassDone(p.ledger);
    expect(integrationPressure(p.ledger, p.config).stuck).toHaveLength(1);
    landPassDone(p.ledger);
    expect(integrationPressure(p.ledger, p.config).stuck).toEqual([]);
    expect(waitLabel(p.ledger, p.ledger.getStream("a")!)).toBe("waiting to merge");
    expect(headWaits(p.ledger, "a")).toBeUndefined();
  });

  it("#434: a record's age is counted in land passes, not wall-clock time: a slow pass, a daemon down or a machine asleep drops nothing", () => {
    const p = project(4);
    p.finished("a", 11, ["changes"], ["src/a/x.ts"]);
    landPassDone(p.ledger);
    // A day with no pass: the daemon was down, or the machine slept, or one pass ran that long.
    const later = T0 + 24 * H;
    expect(integrationPressure(p.ledger, p.config, later).stuck).toMatchObject([{ stream: "a", state: "actionable" }]);
    expect(waitLabel(p.ledger, p.ledger.getStream("a")!)).toBe("waiting on review fixes");
    expect(headWaits(p.ledger, "a")).toMatchObject({ pr: 11, kinds: ["changes"] });
    // A pass that refreshes it keeps it, however long ago the last one was.
    p.at(later);
    p.refresh("a", 11, ["changes"], ["src/a/x.ts"]);
    for (let i = 0; i < 3; i++) landPassDone(p.ledger);
    expect(integrationPressure(p.ledger, p.config, later).stuck).toHaveLength(1);
  });

  it("#434: a record the daemon's own pass writes is counted from the end of that pass, and ages out after 3 more", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const { FakeSessionRunner } = await import("../../src/supervisor/fake.js");
    const repo = tempRepo();
    let calls = 0;
    const daemon = await startDaemon({
      projects: [{ name: "app", root: repo }],
      runner: new FakeSessionRunner(),
      log: () => {},
      // Inside the pass, before landing: the first pass records a wait, then this forge fails every pass.
      forge: () => {
        if (calls++ === 0) recordWait(daemon.projects[0]!.project.ledger, { root: repo, config: DEFAULT_CONFIG }, "a", { number: 11, headSha: "a-head" }, [{ kind: "changes", text: "changes" }], Date.now(), ["src/a.ts"]);
        throw new Error("no forge");
      },
    });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      ledger.addStream({ id: "a", lane: "feature", branch: "orchid/a" });
      ledger.addTask({ id: "a-t", title: "Work of a", status: "done", lane: "feature", stream_id: "a" });
      ledger.setSetting("github.pr:a", JSON.stringify({ number: 11, url: "https://forge.test/pr/11" }));
      const config = { ...DEFAULT_CONFIG, maxStreams: 4 };
      for (let i = 0; i < 3; i++) await daemon.land(); // the pass that wrote it, then 2 that did not
      expect(calls).toBe(3);
      expect(integrationPressure(ledger, config).stuck).toHaveLength(1);
      await daemon.land(); // the 3rd pass that did not refresh it
      expect(integrationPressure(ledger, config).stuck).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("#434: a pass count that fails to save for one project does not stop the next project's pass", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const { FakeSessionRunner } = await import("../../src/supervisor/fake.js");
    const repos = [tempRepo(), tempRepo()];
    for (const r of repos) writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ actors: { autoLand: false } }));
    const logged: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "one", root: repos[0]! }, { name: "two", root: repos[1]! }], runner: new FakeSessionRunner(), log: (l) => logged.push(l), forge: () => { throw new Error("no forge"); } });
    try {
      const [one, two] = daemon.projects.map((r) => r.project.ledger);
      const set = one!.setSetting.bind(one);
      one!.setSetting = (key: string, value: string | undefined) => {
        if (key === "land.passes") throw new Error("SQLITE_BUSY: database is locked");
        set(key, value);
      };
      await daemon.land();
      expect(two!.getSetting("land.passes")).toBe("1");
      expect(logged.filter((l) => l.includes("SQLITE_BUSY"))).toEqual(["[one] could not count the landing pass: SQLITE_BUSY: database is locked"]);
    } finally {
      await daemon.stop();
    }
  });

  it("#434: the daemon's land pass counts as a pass when landing is off, so a record no pass refreshes still ages out", async () => {
    const { startDaemon } = await import("../../src/daemon.js");
    const { FakeSessionRunner } = await import("../../src/supervisor/fake.js");
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ actors: { autoLand: false } }));
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), log: () => {}, forge: () => { throw new Error("no forge"); } });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      ledger.addStream({ id: "a", lane: "feature", branch: "orchid/a" });
      ledger.addTask({ id: "a-t", title: "Work of a", status: "done", lane: "feature", stream_id: "a" });
      ledger.setSetting("github.pr:a", JSON.stringify({ number: 11, url: "https://forge.test/pr/11" }));
      recordWait(ledger, { root: repo, config: DEFAULT_CONFIG }, "a", { number: 11, headSha: "a-head" }, [{ kind: "changes", text: "changes" }], Date.now(), ["src/a.ts"]);
      const config = { ...DEFAULT_CONFIG, maxStreams: 4 };
      for (let i = 0; i < 3; i++) await daemon.land();
      expect(integrationPressure(ledger, config).stuck).toHaveLength(1);
      await daemon.land();
      expect(integrationPressure(ledger, config).stuck).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("critical work comes before interrupted work, without pressure and under it (#624)", () => {
    for (const pressured of [false, true]) {
      const p = project(4);
      if (pressured) for (const [s, n] of [["a", 11], ["b", 12], ["c", 13]] as const) p.finished(s, n, ["changes"], ["src/core/x.ts"]);
      p.ledger.addStream({ id: "x", lane: "feature" });
      p.ledger.addTask({ id: "x-1", title: "Interrupted", status: "paused", lane: "feature", stream_id: "x" });
      p.ledger.addStream({ id: "y", lane: "fix" });
      p.ledger.addTask({ id: "y-1", title: "Critical", status: "ready", lane: "fix", stream_id: "y", severity: "critical" });
      expect(integrationPressure(p.ledger, p.config).on).toBe(pressured);
      expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "continue", task: { id: "y-1" } });
    }
  });

  it("a closed PR's wait is cleared, so its failed CI holds nothing", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "failure");
    await landReady(env);
    expect(integrationPressure(env.ledger, env.config).stuck).toMatchObject([{ stream: "parser", kinds: ["ci-failed"] }]);
    w.pulls.prs[0]!.state = "closed";
    await landReady(env);
    expect(env.ledger.settingsWithPrefix("land.wait:")).toEqual([]);
    expect(integrationPressure(env.ledger, env.config).stuck).toEqual([]);
  });
});

describe("the norm comes from the project's own landings", () => {
  it("uses half the stream cap before 3 landings, then landing rate times the median time to land", () => {
    const p = project(4);
    expect(landingHistory(p.ledger, p.config)).toMatchObject({ landings: 0, baseline: 2 });
    // 5 landings, one opened each hour, each merged 2 h later: 5 landings over 6 h, median 2 h.
    p.landed(5, H, 2 * H);
    const h = landingHistory(p.ledger, p.config);
    expect(h.landings).toBe(5);
    expect(h.medianMs).toBe(2 * H);
    expect(h.baseline).toBeCloseTo((5 / (6 * H)) * 2 * H);
    // A slower project has a larger norm: nothing here is a fixed count.
    const q = project(4);
    q.landed(5, H, 8 * H);
    expect(landingHistory(q.ledger, q.config).baseline).toBeGreaterThan(h.baseline);
  });
});

describe("scenario tests (owner, #319)", () => {
  it("1. A solo repo where Orchid starts faster than it lands", () => {
    const p = project(4);
    p.landed(5, H, 2 * H); // norm about 1.7 waiting at once
    p.finished("a", 11, ["changes"], ["src/a/x.ts"]);
    p.finished("b", 12, ["findings"], ["src/b/y.ts"]);
    p.finished("c", 13, ["ci-queued"], ["src/c/z.ts"]);
    // A fix round under way on a fourth PR, and an open stream with no PR yet.
    p.finished("d", 14, ["ci-failed"], ["src/d/w.ts"]);
    p.ledger.addTask({ id: "d-fix", title: "Fix d", status: "ready", lane: "feature", stream_id: "d", priority: 0 });
    p.ledger.addStream({ id: "e", lane: "feature" });
    p.ledger.addTask({ id: "e-1", title: "New e", status: "ready", lane: "feature", stream_id: "e", priority: 5 });
    const pr = integrationPressure(p.ledger, p.config);
    expect(pr.stuck.map((w) => `${w.stream}:${w.state}`)).toEqual(["a:actionable", "b:actionable", "d:fixing"]);
    expect(pr.on).toBe(true);
    expect(pr.finishingNeeded).toBe(2);
    // Finishing comes first: the fix round on d goes before e's higher-priority new work.
    const next = nextWork(p.ledger, p.config, p.dir);
    expect(next).toMatchObject({ action: "continue", stream: { id: "d" }, task: { id: "d-fix" } });
    // The status names the reason in one sentence.
    const lines = pressureLines(pr);
    expect(lines[0]).toBe("Finishing first: 3 of Orchid's PRs are stuck, and this project usually has about 2 PRs waiting, so new work in their files waits and 2 slots are kept to fix them. Other work still starts.");
    // Two slots held (d, e), two kept for a and b: nothing new opens, and the reason says why.
    const t = p.ready("N1", ["src/new/n.ts"]);
    const r = canOpen(p.ledger, p.config, "feature", { task: [t] });
    expect(r.ok).toBe(false);
    // The refusal is its own sentence: it never says "other work still starts" when nothing can.
    expect(r.reason).toBe("the 2 free slots are kept to fix 2 stuck PRs of Orchid's (#11, #12), so new work waits until one is fixed or lands");
    // As the stuck PRs land, the floor goes and the same task opens.
    afterMerged(p.ledger, "a");
    p.ledger.updateStream("a", { status: "merged" });
    afterMerged(p.ledger, "b");
    p.ledger.updateStream("b", { status: "merged" });
    expect(canOpen(p.ledger, p.config, "feature", { task: [t] }).ok).toBe(true);
  });

  it("2. A repo with 300 open PRs from other people: Orchid's behaviour depends only on its own work", async () => {
    const w = await world();
    for (let i = 0; i < 300; i++) {
      const pr = await w.pulls.create({ head: `someone/branch-${i}`, base: "main", title: `Theirs ${i}`, body: "" });
      w.pulls.reviews.set(pr.number, ["a-reviewer"]);
    }
    const env = landEnv(w);
    finish(w);
    await landReady(env); // opens Orchid's PR
    w.pulls.calls.length = 0;
    await landReady(env); // CI has not reported: it waits for a runner
    // Only Orchid's own PR was looked up, and only its wait was recorded.
    expect(w.pulls.calls.filter((c) => c.startsWith("find") || c.startsWith("get")).every((c) => c === "get 400" || c === "find orchid/parser")).toBe(true);
    expect(env.ledger.settingsWithPrefix("land.wait:").map((s) => s.key)).toEqual(["land.wait:parser"]);
    const pr = integrationPressure(env.ledger, env.config);
    expect(pr).toMatchObject({ on: false, stuck: [], external: [{ stream: "parser", pr: 400, kinds: ["ci-queued"] }] });
    expect(waitLabel(env.ledger, env.ledger.getStream("parser")!)).toBe("waiting on CI capacity");
    // The same ledger with no foreign PRs reads the same.
    w.pulls.prs.splice(0, 300);
    expect(integrationPressure(env.ledger, env.config)).toEqual(pr);
  });

  it("3. All of Orchid's PRs approved and waiting on CI: new independent starts continue", () => {
    const p = project(4);
    p.landed(5, H, 2 * H);
    p.finished("a", 11, ["ci-queued"], ["src/a/x.ts"]);
    p.finished("b", 12, ["ci-running"], ["src/b/y.ts"]);
    p.finished("c", 13, ["ci-queued"], ["src/c/z.ts"]);
    const pr = integrationPressure(p.ledger, p.config);
    expect(pr).toMatchObject({ on: false, stuck: [], finishingNeeded: 0 });
    expect(pr.external).toHaveLength(3);
    // Waits on CI capacity are shown but never slow new starts by themselves: even work in their files opens.
    expect(canOpen(p.ledger, p.config, "feature", { task: [p.ready("I1", ["src/other/o.ts"])] }).ok).toBe(true);
    expect(canOpen(p.ledger, p.config, "feature", { task: [p.ready("O1", ["src/a/x.ts"])] }).ok).toBe(true);
    expect(pressureLines(pr)).toEqual(["3 of Orchid's PRs wait only on others (2 for a CI runner); that does not hold new work."]);
    // A very long CI wait still counts as risk: past 9 in 10 of this project's landings, work in its files waits.
    p.at(T0 + 3 * H);
    // The land pass keeps seeing the same waits on the same heads: their since stays.
    p.refresh("a", 11, ["ci-queued"], ["src/a/x.ts"]);
    p.refresh("b", 12, ["ci-running"], ["src/b/y.ts"]);
    p.refresh("c", 13, ["ci-queued"], ["src/c/z.ts"]);
    const late = integrationPressure(p.ledger, p.config, p.now());
    expect(late.stuck.map((w) => w.state)).toEqual(["prolonged", "prolonged", "prolonged"]);
    expect(late.finishingNeeded).toBe(0); // nothing for Orchid to fix: no slot is kept
    expect(blockedBy(p.ledger, p.ledger.getTask("O1")!, late)).toBe("O1 waits for PR #11 (a) to land: both change src/a/x.ts");
    expect(blockedBy(p.ledger, p.ledger.getTask("I1")!, late)).toBeUndefined();
  });

  it("4. Two of Orchid's PRs overlap the same files with fix rounds pending: overlapping new work waits, independent work proceeds", () => {
    const p = project(6);
    p.finished("a", 11, ["changes"], ["src/x/y.ts", "src/x/z.ts"], { owns: ["src/x/**"] });
    p.finished("b", 12, ["findings"], ["src/x/y.ts"]);
    const pr = integrationPressure(p.ledger, p.config);
    expect(pr.on).toBe(false); // 2 stuck is within half the 6-slot cap here
    const overlapping = p.ready("O1", ["src/x/new.ts"]);
    const r = canOpen(p.ledger, p.config, "feature", { task: [overlapping] });
    expect(r).toMatchObject({ ok: false, reason: "O1 waits for PR #11 (a) to land: both change src/x/new.ts" });
    const dependent = p.ready("D1", ["src/q/q.ts"], { depends_on: ["b-t"] });
    expect(canOpen(p.ledger, p.config, "feature", { task: [dependent] }).reason).toBe("D1 waits for PR #12 (b) to land: it depends on b-t, which is in that PR");
    const independent = p.ready("I1", ["src/z/z.ts"]);
    expect(canOpen(p.ledger, p.config, "feature", { task: [independent] }).ok).toBe(true);
    // orchid next skips the blocked tasks and opens the independent one.
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "I1" } });
  });

  it("5. Two projects on one account, one backlogged: its unused slots go to the other, its finishing floor holds, and the slots return as it lands", () => {
    const account = new Account(path.join(tempDir(), "account.db"));
    onCleanup(() => account.close());
    const a = project(4);
    const b = project(4);
    const config = { ...a.config, usage: { ...a.config.usage, accountStreams: 4 } };
    // A is backlogged: 3 PRs need fixes (norm 2), and its only ready work is in their files.
    a.finished("a1", 11, ["changes"], ["src/x/a.ts"]);
    a.finished("a2", 12, ["findings"], ["src/x/b.ts"]);
    a.finished("a3", 13, ["ci-failed"], ["src/x/c.ts"]);
    a.ready("A-more", ["src/x/a.ts"]);
    // B has plenty of independent work.
    for (const id of ["B1", "B2", "B3", "B4"]) b.ready(id, [`src/${id}/f.ts`]);
    const claimA = reportClaim(a.ledger, config, a.dir, account, Date.now());
    expect(claimA).toMatchObject({ wanting: false, finishing: 3, share: 1 });
    expect(claimA.scale).toBeCloseTo(2 / 3);
    // B takes the slots A leaves, but not A's floor: within A's fair share of 4 (2 slots, its
    // configured share, not the one pressure lowered: #434), 2 slots.
    const opened = openAll(b, config, account, ["B1", "B2", "B3", "B4"]);
    expect(opened.ids).toEqual(["B1", "B2"]);
    expect(opened.refused).toBe(`the account's 2 free slots are kept for fix rounds of ${path.basename(a.dir)}, which is finishing first`);
    // A lands two of them: its floor goes, its ready work is no longer blocked, and the slot returns to A.
    for (const s of ["a1", "a2"]) {
      afterMerged(a.ledger, s);
      a.ledger.updateStream(s, { status: "merged" });
    }
    expect(reportClaim(a.ledger, config, a.dir, account, Date.now())).toMatchObject({ finishing: 0, share: 1, scale: 1, wanting: true });
    expect(canOpen(a.ledger, config, "feature", { root: a.dir, account, task: [a.ledger.getTask("A-more")!] }).ok).toBe(true);
    // B's running streams were never taken back.
    expect(["b-b1", "b-b2"].map((id) => b.ledger.getStream(id)!.status)).toEqual(["open", "open"]);
    // Older claims without the field keep no floor.
    expect(accountAllows({ root: "x", name: "x", open: 0, wanting: true, share: 1, priority: 0, maxStreams: 4, updated: "" }, [{ root: "y", name: "y", open: 3, wanting: false, share: 1, priority: 0, maxStreams: 4, updated: "" }], 4).ok).toBe(true);
  });

  it("#434 guard: pressure lowers a project's place in the line once; its finishing floor is the same at any scale", () => {
    const b = { root: "b", name: "b", open: 0, wanting: true, share: 1, priority: 0, maxStreams: 4, updated: "" };
    const a = { ...b, root: "a", name: "a", wanting: false, finishing: 3 };
    const free = (scale: number) => {
      // How many streams B can open, one after another, while A keeps its floor.
      const me = { ...b };
      while (accountAllows(me, [{ ...a, scale }], 4).ok) me.open++;
      return me.open;
    };
    expect([1, 2 / 3, 0.25, 0.01].map(free)).toEqual([2, 2, 2, 2]);
    // The line still uses the lowered share: with A wanting too, B is ahead of it.
    const shares = fairShares(4, [{ ...a, wanting: true, scale: 0.25 }, b]);
    expect(shares.get("b")!).toBeGreaterThan(shares.get("a")!);
    // And accountAllows' line reads the scale: a lowered claim falls behind an equal one.
    const base = { open: 0, wanting: true, share: 1, priority: 0, maxStreams: 4, updated: "" };
    const at = (scale: number) => ({ ...base, root: "a", name: "a", scale });
    const others = [{ ...base, root: "b", name: "b" }, { ...base, root: "c", name: "c", open: 2, wanting: false }];
    expect(accountAllows(at(1), others, 3).ok).toBe(true);
    expect(accountAllows(at(0.25), others, 3).ok).toBe(false);
  });

  it("5b. A backlog larger than the project could run never starves the other project", () => {
    const account = new Account(path.join(tempDir(), "account.db"));
    onCleanup(() => account.close());
    const a = project(2);
    const b = project(4);
    const usage = { ...a.config.usage, accountStreams: 6 };
    for (let i = 0; i < 8; i++) a.finished(`a${i}`, 20 + i, ["changes"], [`src/a${i}/x.ts`]);
    const claimA = reportClaim(a.ledger, { ...a.config, usage }, a.dir, account, Date.now());
    // 8 stuck PRs, but A can run only 2 streams: it keeps at most 2.
    expect(integrationPressure(a.ledger, a.config).finishingNeeded).toBe(8);
    expect(claimA.finishing).toBe(2);
    // And never past its fair share either: an old claim that asks for 8 keeps at most its share.
    expect(accountAllows({ root: "b", name: "b", open: 0, wanting: true, share: 1, priority: 0, maxStreams: 4, updated: "" }, [{ ...claimA, finishing: 8 }], 6).ok).toBe(true);
    for (const id of ["B1", "B2", "B3", "B4", "B5"]) b.ready(id, [`src/${id}/f.ts`]);
    const opened = openAll(b, { ...b.config, usage }, account, ["B1", "B2", "B3", "B4", "B5"]);
    expect(opened.ids).toEqual(["B1", "B2", "B3", "B4"]); // 6 slots, 2 kept for A
  });

  it("6. Critical fix under pressure: it still opens", () => {
    const p = project(4);
    for (const [s, n] of [["a", 11], ["b", 12], ["c", 13]] as const) p.finished(s, n, ["changes"], ["src/core/x.ts"], { owns: ["src/core/**"] });
    expect(integrationPressure(p.ledger, p.config).on).toBe(true);
    const crit = p.ready("C1", ["src/core/x.ts"], { lane: "fix", severity: "critical" });
    expect(canOpen(p.ledger, p.config, "fix", { critical: true, task: [crit] }).ok).toBe(true);
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "C1" }, critical: true });
  });

  it("6b. Critical work under pressure, with a fix stream already open, is held by neither finishing floor", () => {
    const account = new Account(path.join(tempDir(), "account.db"));
    onCleanup(() => account.close());
    const p = project(4);
    const config = { ...p.config, usage: { ...p.config.usage, accountStreams: 4 } };
    for (const [s, n] of [["a", 11], ["b", 12], ["c", 13]] as const) p.finished(s, n, ["changes"], ["src/core/x.ts"]);
    p.ledger.addStream({ id: "fixing", lane: "fix" });
    p.ledger.addTask({ id: "f-1", title: "A fix", status: "ready", lane: "fix", stream_id: "fixing" });
    expect(integrationPressure(p.ledger, p.config)).toMatchObject({ on: true, finishingNeeded: 3 });
    const crit = p.ready("C2", ["src/other/y.ts"], { lane: "fix", severity: "critical" });
    // Normal work in the same place is held by the floor (local and account)...
    const normal = p.ready("N2", ["src/other/z.ts"], { lane: "fix" });
    expect(canOpen(p.ledger, config, "fix", { root: p.dir, account, task: [normal] }).ok).toBe(false);
    // ...critical work is not: the critical early return does not fire (a fix stream is open), the floors must skip it.
    expect(canOpen(p.ledger, config, "fix", { root: p.dir, account, critical: true, task: [crit] }).ok).toBe(true);
  });

  it("7. A bug-fix stream under pressure is not exempt just because it is in the fix lane", () => {
    const p = project(4);
    for (const [s, n] of [["a", 11], ["b", 12], ["c", 13]] as const) p.finished(s, n, ["findings"], ["src/core/x.ts"], { owns: ["src/core/**"] });
    const fix = p.ready("F1", ["src/core/x.ts"], { lane: "fix", severity: "normal" });
    const r = canOpen(p.ledger, p.config, "fix", { task: [fix] });
    expect(r).toMatchObject({ ok: false, reason: "F1 waits for PR #11 (a) to land: both change src/core/x.ts" });
    // Integration pressure is a separate input, never fix-only mode.
    expect(usageBudget(p.ledger, p.config).fixOnly).toBeFalsy();
    expect(r.budget.fixOnly).toBeFalsy();
    // An independent feature still starts under the same pressure.
    expect(canOpen(p.ledger, p.config, "feature", { task: [p.ready("I1", ["src/ui/b.ts"])] }).ok).toBe(true);
  });
});

describe("work serving the owner's request before incidental improvements (#624)", () => {
  /** A promoted improvement and a review finding, filed before the owner's request so the order tasks were added favours them. */
  function setup(request: Partial<Task> = {}, improvement: Partial<Task> = {}) {
    const p = project(4);
    p.ledger.addTask({ id: "F", title: "Feature", status: "done", lane: "feature" });
    p.ready("I1", ["src/i1.ts"], improvement);
    markPromoted(p.ledger, "I1", "cli");
    p.ready("REV-1", ["src/rev.ts"], { parent: "F" });
    recordServes(p.ledger, "REV-1", { kind: "goal", ref: "M1" });
    p.ready("R1", ["src/r1.ts"], request);
    recordServes(p.ledger, "R1", { kind: "request", ref: "added by the owner" });
    return p;
  }

  it("both ready: the request goes first", () => {
    const p = setup();
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "R1" } });
  });

  it("a blocked request doesn't hold the improvement", () => {
    const p = setup({ status: "blocked" });
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "I1" } });
  });

  it("a critical improvement still comes first", () => {
    const p = setup({}, { severity: "critical", lane: "fix" });
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "I1" } });
  });

  it("a task the request depends on inherits its precedence", () => {
    const p = project(4);
    p.ready("I1", ["src/i1.ts"]);
    markPromoted(p.ledger, "I1", "cli");
    p.ready("D1", ["src/d1.ts"]);
    markPromoted(p.ledger, "D1", "cli");
    p.ledger.addTask({ id: "R1", title: "Request", status: "planned", lane: "feature", depends_on: ["D1"] });
    recordServes(p.ledger, "R1", { kind: "goal", ref: "M1" });
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "D1" } });
  });

  it("an agent's priority orders within a group, never above the owner's request", () => {
    const p = setup({}, { priority: 1 });
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "R1" } });
  });

  it("an inbox item the owner promoted is incidental, whatever goal its agent said it serves", () => {
    const p = project(4);
    p.ledger.addTask({ id: "A1", title: "Agent idea", status: "inbox", lane: "feature" });
    setFoundBy(p.ledger, "A1", "orchid");
    recordServes(p.ledger, "A1", { kind: "goal", ref: "M1" });
    p.ledger.updateTask("A1", { status: "ready" });
    p.ledger.logEvent("task.promoted", { task: "A1", via: "cli" }, "owner");
    markPromoted(p.ledger, "A1", "cli");
    p.ready("R1", ["src/r1.ts"]);
    setFoundBy(p.ledger, "R1", "owner");
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: "R1" } });
  });

  it("the owner's own forge issue, promoted from the inbox, ranks as their request; an issue Orchid filed doesn't", () => {
    for (const [created, first] of [[undefined, "G1"], ["orchid", "I1"]] as const) {
      const p = project(4);
      p.ledger.setSetting("github.access", JSON.stringify({ login: "owner-login" }));
      p.ready("I1", ["src/i1.ts"]);
      markPromoted(p.ledger, "I1", "cli");
      // As issue sync files it: an inbox task with the issue's author on record, then promoted.
      p.ready("G1", ["src/g1.ts"], { status: "inbox", issue: 7 });
      p.ledger.setSetting("github.author:7", "owner-login");
      if (created) p.ledger.setSetting("github.created:7", created);
      p.ledger.updateTask("G1", { status: "ready" });
      p.ledger.logEvent("task.promoted", { task: "G1", via: "github label" }, "github");
      markPromoted(p.ledger, "G1", "github");
      expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "open", task: { id: first } });
    }
  });

  it("a stream's finish and merge-main tasks rank with its objective work (#428)", () => {
    for (const id of ["obj-sync-other", "obj-finish-0123456789ab"]) {
      const p = project(4);
      p.ledger.addStream({ id: "other", lane: "feature" });
      p.ledger.addStream({ id: "obj", lane: "feature" });
      p.ledger.addTask({ id: "R1", title: "Request", status: "done", lane: "feature", stream_id: "obj" });
      recordServes(p.ledger, "R1", { kind: "request", ref: "added by the owner" });
      p.ledger.addTask({ id, title: "Finish it", status: "ready", lane: "feature", stream_id: "obj", parent: "R1", priority: 1 });
      p.ledger.addStream({ id: "imp", lane: "feature" });
      p.ledger.addTask({ id: "I1", title: "Improvement", status: "ready", lane: "feature", stream_id: "imp", priority: 2 });
      markPromoted(p.ledger, "I1", "cli");
      expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "continue", task: { id } });
    }
  });

  it("an open stream continuing its improvement isn't preempted by a new request", () => {
    const p = setup({}, { stream_id: "s" });
    p.ledger.addStream({ id: "s", lane: "feature" });
    expect(nextWork(p.ledger, p.config, p.dir)).toMatchObject({ action: "continue", stream: { id: "s" }, task: { id: "I1" } });
  });
});
