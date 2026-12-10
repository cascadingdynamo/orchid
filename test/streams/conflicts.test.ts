import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { mergeConflicts, mergeDrivers } from "../../src/git/gate-read.js";
import type { Ledger, Task } from "../../src/ledger/ledger.js";
import { checkConflicts } from "../../src/streams/conflicts.js";
import { blockedBy, integrationPressure, landPassDone, recordWait, waitLabel, type WaitKind } from "../../src/streams/pressure.js";
import { commitTree, git, onCleanup, tempDir, tempRepo, testLedger } from "../helpers.js";

/**
 * Real conflicts between Orchid's own open PRs (#429). Shared files are only the filter: git's
 * merge-tree decides, once per pair of heads, and only for pairs that share an authored file.
 */

const BASE = ["one", "two", "three", "four", "five", "six", "seven", "eight"].join("\n") + "\n";
const edit = (line: number, to: string) => BASE.split("\n").map((l, i) => (i === line ? to : l)).join("\n");

function world() {
  const repo = tempRepo();
  const base = commitTree(repo, { "src/a.ts": BASE, "src/b.ts": "b\n", "docs/doc-map.json": BASE }, { ref: "refs/heads/main" });
  let n = 0;
  const head = (entries: Record<string, string>) => commitTree(repo, entries, { parent: base, ref: `refs/heads/t${++n}` });
  const ledger = testLedger(path.join(tempDir(), "orchid.db"));
  const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 4, lanes: {} };
  /** Counts the reads git is asked for; `fail` makes each merge fail as gate-read does. */
  const calls: [string, string][] = [];
  let driverReads = 0;
  let fail = false;
  const reads = {
    merge: ((root, a, b) => {
      calls.push([a, b]);
      return fail ? mergeConflicts(root, "no-such-commit", b) : mergeConflicts(root, a, b);
    }) as typeof mergeConflicts,
    drivers: ((root) => {
      driverReads++;
      return mergeDrivers(root);
    }) as typeof mergeDrivers,
  };
  const prs = new Map<string, [number, string, string[], WaitKind[]]>();
  const record = (stream: string) => {
    const [pr, sha, files, kinds] = prs.get(stream)!;
    recordWait(ledger, { root: repo, config }, stream, { number: pr, headSha: sha }, kinds.map((kind) => ({ kind, text: kind })), Date.now(), files);
  };
  return {
    repo,
    ledger,
    config,
    calls,
    driverReads: () => driverReads,
    failing: (on: boolean) => {
      fail = on;
    },
    head,
    /** Orchid's PR `pr` for `stream` at `sha`, waiting with `kinds`, changing `files`; its stream works in `owns`. */
    pr(stream: string, pr: number, sha: string, files: string[], kinds: WaitKind[] = ["ci-queued"], owns: string[] = ["src/**"]) {
      if (!ledger.getStream(stream)) {
        ledger.addStream({ id: stream, lane: "feature", branch: `orchid/${stream}`, owned_paths: owns });
        ledger.addTask({ id: `${stream}-t`, title: `Work of ${stream}`, status: "done", lane: "feature", stream_id: stream });
        ledger.setSetting(`github.pr:${stream}`, JSON.stringify({ number: pr, url: `https://forge.test/pr/${pr}` }));
      }
      prs.set(stream, [pr, sha, files, kinds]);
      record(stream);
    },
    pass: () => checkConflicts(ledger, repo, reads),
    /** One land pass ends, and the next records every PR's wait again. */
    tick() {
      landPassDone(ledger);
      for (const s of prs.keys()) record(s);
    },
    /** A ready task whose plan names `files`. */
    task(id: string, files: string[]): Task {
      const plan = path.join(tempDir(), `${id}.md`);
      writeFileSync(plan, `# ${id}\n\n## Files\n\n${files.map((f) => `- \`${f}\``).join("\n")}\n`);
      return ledger.addTask({ id, title: id, status: "ready", lane: "feature", plan_path: plan } as Parameters<Ledger["addTask"]>[0]);
    },
  };
}

const stuck = (w: ReturnType<typeof world>) => integrationPressure(w.ledger, w.config);
const pairs = (w: ReturnType<typeof world>) => JSON.parse(w.ledger.getSetting("land.pairs") ?? "{}") as { pairs?: Record<string, unknown>; drivers?: string };

describe("real conflicts between Orchid's own PRs (#429)", () => {
  it("(a) two PRs that really conflict: the later waits on conflict, counts as stuck without a fix slot, and holds only the conflicting paths", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    const b = w.head({ "src/a.ts": edit(0, "uno"), "src/b.ts": "B\n", "dist/x.js": "x\n" });
    w.pr("b", 11, b, ["src/a.ts", "src/b.ts", "dist/x.js"]);
    w.pass();
    const p = stuck(w);
    expect(p.stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["src/a.ts"]]]);
    expect(p.stuck[0]!.kinds).toContain("conflict");
    expect(p.finishingNeeded).toBe(0);
    expect(blockedBy(w.ledger, w.task("T1", ["src/a.ts"]), p)).toMatch(/PR #11 \(b\) to land: both change src\/a\.ts/);
    // Not its other files, nor its folder (src/**), nor its generated output.
    expect(blockedBy(w.ledger, w.task("T2", ["src/b.ts"]), p)).toBeUndefined();
    expect(blockedBy(w.ledger, w.task("T3", ["src/c.ts"]), p)).toBeUndefined();
    expect(blockedBy(w.ledger, w.task("T4", ["dist/x.js"]), p)).toBeUndefined();
    expect(waitLabel(w.ledger, w.ledger.getStream("b")!)).toBe("conflicts with another of Orchid's PRs");
    // The land pass records the same head again: the conflict and its paths stay until the check says otherwise.
    w.tick();
    expect(stuck(w).stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["src/a.ts"]]]);
  });

  it("(a) a conflict in docs/doc-map.json is real: the doc map is written by hand", () => {
    const w = world();
    w.pr("a", 10, w.head({ "docs/doc-map.json": edit(0, "ONE") }), ["docs/doc-map.json"], ["ci-queued"], []);
    w.pr("b", 11, w.head({ "docs/doc-map.json": edit(0, "uno") }), ["docs/doc-map.json"], ["ci-queued"], []);
    w.pass();
    const p = stuck(w);
    expect(p.stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["docs/doc-map.json"]]]);
    expect(blockedBy(w.ledger, w.task("T1", ["docs/doc-map.json"]), p)).toMatch(/PR #11/);
  });

  it("(b) the same file changed without a real conflict holds nothing", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    const p = stuck(w);
    expect(p.stuck).toEqual([]);
    expect(blockedBy(w.ledger, w.task("T1", ["src/a.ts"]), p)).toBeUndefined();
  });

  it("(b) a conflict only in generated output (dist/) is not real", () => {
    const w = world();
    w.pr("a", 10, w.head({ "dist/x.js": "a\n", "src/a.ts": edit(0, "ONE") }), ["dist/x.js", "src/a.ts"]);
    w.pr("b", 11, w.head({ "dist/x.js": "b\n", "src/a.ts": edit(7, "EIGHT") }), ["dist/x.js", "src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(stuck(w).stuck).toEqual([]);
  });

  it("generated files never hold work, even for a PR stuck on fixes", () => {
    const w = world();
    w.pr("a", 10, w.head({ "dist/x.js": "a\n", "src/a.ts": edit(0, "ONE") }), ["dist/x.js", "src/a.ts"], ["changes"], []);
    const p = stuck(w);
    expect(p.stuck.map((s) => s.state)).toEqual(["actionable"]);
    expect(blockedBy(w.ledger, w.task("T1", ["dist/x.js"]), p)).toBeUndefined();
    expect(blockedBy(w.ledger, w.task("T2", ["src/a.ts"]), p)).toMatch(/PR #10/);
  });

  it("(c) PRs that share no file never run git, nor ones that share only generated files", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE"), "dist/x.js": "a\n" }), ["src/a.ts", "dist/x.js"]);
    w.pr("b", 11, w.head({ "src/b.ts": "B\n", "dist/x.js": "b\n" }), ["src/b.ts", "dist/x.js"]);
    w.pass();
    w.pass();
    expect(w.calls).toEqual([]);
    expect(w.driverReads()).toBe(0);
    expect(stuck(w).stuck).toEqual([]);
  });

  it("(d) the same heads checked again run git once, across passes and a restart (the answer is in the ledger)", () => {
    const w = world();
    const a = w.head({ "src/a.ts": edit(0, "ONE") });
    w.pr("a", 10, a, ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    w.tick();
    w.pass();
    // Routine readings never run git.
    integrationPressure(w.ledger, w.config);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(stuck(w).stuck.map((s) => s.state)).toEqual(["conflict"]);
    // A new head on one side is a new pair: asked once, and the old pair's answer goes.
    const fixed = w.head({ "src/a.ts": edit(7, "EIGHT") });
    w.pr("b", 11, fixed, ["src/a.ts"]);
    w.pass();
    w.pass();
    expect(w.calls).toHaveLength(2);
    expect(Object.keys(pairs(w).pairs!)).toEqual([[a, fixed].sort().join(" ")]);
    expect(stuck(w).stuck).toEqual([]);
  });

  it("(e) a merge git could not make is unknown: no conflict, never kept as clean, and the files still hold stuck work", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"], ["changes"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
    w.failing(true);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(Object.values(pairs(w).pairs!)).toEqual([{ fails: 1, retry: 2 }]);
    const p = stuck(w);
    expect(p.stuck.map((s) => [s.stream, s.state])).toEqual([["a", "actionable"]]);
    // Today's hold by files alone stands for the stuck PR.
    expect(blockedBy(w.ledger, w.task("T1", ["src/a.ts"]), p)).toMatch(/PR #10 \(a\)/);
    // Asked again once its wait is over, since unknown is not clean; then kept.
    w.failing(false);
    w.tick();
    w.tick();
    w.pass();
    expect(w.calls).toHaveLength(2);
    expect(Object.values(pairs(w).pairs!)).toEqual([{ clean: true }]);
  });

  it("(e) a pair that keeps failing is asked again after 2, 4, 8 passes, not every pass", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.failing(true);
    const asked: number[] = [];
    for (let pass = 0; pass <= 15; pass++) {
      const before = w.calls.length;
      w.pass();
      if (w.calls.length > before) asked.push(pass);
      w.tick();
    }
    // Failed at 0, 2 and 6: the third failure waits 8 passes, so pass 7 does not ask.
    expect(asked).toEqual([0, 2, 6, 14]);
    expect(stuck(w).stuck).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("(e) git too old for merge-tree --write-tree (exit 129) is unknown, never clean", () => {
    const w = world();
    const a = w.head({ "src/a.ts": edit(0, "ONE") });
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(tempDir(), "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = merge-tree ] && { echo "usage: git merge-tree <base> <branch1> <branch2>" >&2; exit 129; }; done\nexec ${real} "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    onCleanup(() => {
      vi.unstubAllEnvs();
    });
    const r = mergeConflicts(w.repo, a, a);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.why).toMatch(/could not merge/);
    vi.unstubAllEnvs();
    expect(mergeConflicts(w.repo, a, a)).toMatchObject({ ok: true, out: [] });
  });

  it("(f) a configured merge driver: no pair is merged, every pair keeps the hold by files, and the log says why once", () => {
    const w = world();
    git(w.repo, "config", "merge.ours.driver", "true");
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    w.tick();
    w.pass();
    expect(w.calls).toEqual([]);
    expect(stuck(w).stuck).toEqual([]);
    const logged = w.ledger.listEvents({ kind: "stream.conflicts_unchecked", limit: 10 });
    expect(logged).toHaveLength(1);
    expect(String(logged[0]!.payload.why)).toMatch(/merge drivers \(merge\.ours\.driver\)/);
    // The driver goes: the pair is merged.
    git(w.repo, "config", "--unset", "merge.ours.driver");
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(stuck(w).stuck.map((s) => s.state)).toEqual(["conflict"]);
  });

  it("(f) the checkout's .gitattributes can't change a merge's answer", () => {
    const w = world();
    const a = w.head({ "src/a.ts": edit(0, "ONE") });
    const b = w.head({ "src/a.ts": edit(0, "uno") });
    writeFileSync(path.join(w.repo, ".gitattributes"), "src/a.ts merge=union\n");
    expect(mergeConflicts(w.repo, a, b)).toMatchObject({ ok: true, out: ["src/a.ts"] });
  });

  it("guard: only the land pass asks git to merge, and nothing but conflicts.ts calls it", () => {
    const src = path.join(import.meta.dirname, "..", "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
    expect(files(src).filter((f) => /\bmergeConflicts\b/.test(readFileSync(f, "utf8"))).map(rel).sort()).toEqual(["git/gate-read.ts", "streams/conflicts.ts"]);
    expect(files(src).filter((f) => /\bcheckConflicts\(/.test(readFileSync(f, "utf8"))).map(rel).sort()).toEqual(["streams/conflicts.ts", "streams/land.ts"]);
  });
});
