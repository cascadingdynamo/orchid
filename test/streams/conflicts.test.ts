import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { mergeConflicts, setGitVersion } from "../../src/git/gate-read.js";
import type { Ledger, Task } from "../../src/ledger/ledger.js";
import { checkConflicts } from "../../src/streams/conflicts.js";
import { blockedBy, integrationPressure, recordWait, waitLabel, type WaitKind } from "../../src/streams/pressure.js";
import { commitTree, onCleanup, tempDir, tempRepo, testLedger } from "../helpers.js";

/**
 * Real conflicts between Orchid's own open PRs (#429). Shared files are only the filter: git's
 * merge-tree decides, once per pair of heads, and only for pairs that share a file.
 */

const BASE = ["one", "two", "three", "four", "five", "six", "seven", "eight"].join("\n") + "\n";
const edit = (line: number, to: string) => BASE.split("\n").map((l, i) => (i === line ? to : l)).join("\n");

function world() {
  const repo = tempRepo();
  const base = commitTree(repo, { "src/a.ts": BASE, "src/b.ts": "b\n" }, { ref: "refs/heads/main" });
  let n = 0;
  const head = (entries: Record<string, string>) => commitTree(repo, entries, { parent: base, ref: `refs/heads/t${++n}` });
  const ledger = testLedger(path.join(tempDir(), "orchid.db"));
  const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 4, lanes: {} };
  /** Counts the merges git is asked for; `fail` makes each one fail as gate-read does. */
  const calls: [string, string][] = [];
  let fail = false;
  const merge: typeof mergeConflicts = (root, a, b) => {
    calls.push([a, b]);
    return fail ? mergeConflicts(root, "no-such-commit", b) : mergeConflicts(root, a, b);
  };
  return {
    repo,
    ledger,
    config,
    calls,
    failing: (on: boolean) => {
      fail = on;
    },
    head,
    /** Orchid's PR `pr` for `stream` at `sha`, waiting with `kinds`, changing `files`. */
    pr(stream: string, pr: number, sha: string, files: string[], kinds: WaitKind[] = ["ci-queued"]) {
      if (!ledger.getStream(stream)) {
        ledger.addStream({ id: stream, lane: "feature", branch: `orchid/${stream}`, owned_paths: [] });
        ledger.addTask({ id: `${stream}-t`, title: `Work of ${stream}`, status: "done", lane: "feature", stream_id: stream });
        ledger.setSetting(`github.pr:${stream}`, JSON.stringify({ number: pr, url: `https://forge.test/pr/${pr}` }));
      }
      recordWait(ledger, { root: repo, config }, stream, { number: pr, headSha: sha }, kinds.map((kind) => ({ kind, text: kind })), Date.now(), files);
    },
    pass: () => checkConflicts(ledger, repo, merge),
  };
}

const kinds = (l: Ledger, stream: string) => integrationPressure(l, { maxStreams: 4 }).stuck.find((w) => w.stream === stream)?.kinds ?? [];

describe("real conflicts between Orchid's own PRs (#429)", () => {
  it("(a) two PRs that really conflict: the later records a conflict wait, and work in its files waits", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    const b = w.head({ "src/a.ts": edit(0, "uno") });
    w.pr("b", 11, b, ["src/a.ts"]);
    w.pass();
    const p = integrationPressure(w.ledger, w.config);
    expect(p.stuck.map((s) => [s.stream, s.state])).toEqual([["b", "conflict"]]);
    expect(kinds(w.ledger, "b")).toContain("conflict");
    expect(p.finishingNeeded).toBe(0);
    expect(blockedBy(w.ledger, taskWith(w, "T1", ["src/a.ts"]), p)).toMatch(/PR #11 \(b\) to land: both change src\/a\.ts/);
    expect(blockedBy(w.ledger, taskWith(w, "T2", ["src/c.ts"]), p)).toBeUndefined();
    expect(waitLabel(w.ledger, w.ledger.getStream("b")!)).toBe("conflicts with another of Orchid's PRs");
    // The land pass records the same head again: the conflict stays until the check says otherwise.
    w.pr("b", 11, b, ["src/a.ts"]);
    expect(kinds(w.ledger, "b")).toContain("conflict");
  });

  it("(b) the same file changed without a real conflict holds nothing", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    const p = integrationPressure(w.ledger, w.config);
    expect(p.stuck).toEqual([]);
    expect(blockedBy(w.ledger, taskWith(w, "T1", ["src/a.ts"]), p)).toBeUndefined();
  });

  it("(b) a conflict only in generated files (dist/, the doc map) is not real", () => {
    const w = world();
    w.pr("a", 10, w.head({ "dist/x.js": "a\n", "src/a.ts": edit(0, "ONE") }), ["dist/x.js", "src/a.ts"]);
    w.pr("b", 11, w.head({ "dist/x.js": "b\n", "src/a.ts": edit(7, "EIGHT") }), ["dist/x.js", "src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(integrationPressure(w.ledger, w.config).stuck).toEqual([]);
  });

  it("(c) PRs that share no file never run git, nor ones that share only generated files", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE"), "dist/x.js": "a\n" }), ["src/a.ts", "dist/x.js"]);
    w.pr("b", 11, w.head({ "src/b.ts": "B\n", "dist/x.js": "b\n" }), ["src/b.ts", "dist/x.js"]);
    w.pass();
    w.pass();
    expect(w.calls).toEqual([]);
    expect(integrationPressure(w.ledger, w.config).stuck).toEqual([]);
  });

  it("(d) the same heads checked again run git once, across passes and a restart (the answer is in the ledger)", () => {
    const w = world();
    const a = w.head({ "src/a.ts": edit(0, "ONE") });
    w.pr("a", 10, a, ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    w.pass();
    // Routine readings never run git.
    integrationPressure(w.ledger, w.config);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(kinds(w.ledger, "b")).toContain("conflict");
    // A new head on one side is a new pair: asked once, and the old pair's answer goes.
    const fixed = w.head({ "src/a.ts": edit(7, "EIGHT") });
    w.pr("b", 11, fixed, ["src/a.ts"]);
    w.pass();
    w.pass();
    expect(w.calls).toHaveLength(2);
    expect(Object.keys(JSON.parse(w.ledger.getSetting("land.pairs")!))).toEqual([[a, fixed].sort().join(" ")]);
    expect(integrationPressure(w.ledger, w.config).stuck).toEqual([]);
  });

  it("(e) a merge git could not make is unknown: no conflict, not kept as clean, and the files still hold stuck work", () => {
    const w = world();
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"], ["changes"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
    w.failing(true);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(w.ledger.getSetting("land.pairs")).toBeUndefined();
    const p = integrationPressure(w.ledger, w.config);
    expect(p.stuck.map((s) => [s.stream, s.state])).toEqual([["a", "actionable"]]);
    // Today's hold by files alone stands for the stuck PR.
    expect(blockedBy(w.ledger, taskWith(w, "T1", ["src/a.ts"]), p)).toMatch(/PR #10 \(a\)/);
    // Asked again next pass, since unknown is not clean; then kept.
    w.failing(false);
    w.pass();
    expect(w.calls).toHaveLength(2);
    expect(Object.values(JSON.parse(w.ledger.getSetting("land.pairs")!))).toEqual(["clean"]);
  });

  it("(e) git older than 2.38 can't check a merge: unknown, never clean", () => {
    const w = world();
    setGitVersion([2, 37]);
    onCleanup(() => setGitVersion(undefined));
    const a = w.head({ "src/a.ts": edit(0, "ONE") });
    const r = mergeConflicts(w.repo, a, a);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.why).toMatch(/2\.37 .*2\.38/);
    setGitVersion(undefined);
    expect(mergeConflicts(w.repo, a, a)).toMatchObject({ ok: true, out: [] });
  });

  it("guard: only the land pass asks git to merge, and nothing but conflicts.ts calls it", () => {
    const src = path.join(import.meta.dirname, "..", "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
    expect(files(src).filter((f) => /\bmergeConflicts\b/.test(readFileSync(f, "utf8"))).map(rel).sort()).toEqual(["git/gate-read.ts", "streams/conflicts.ts"]);
    expect(files(src).filter((f) => /\bcheckConflicts\(/.test(readFileSync(f, "utf8"))).map(rel).sort()).toEqual(["streams/conflicts.ts", "streams/land.ts"]);
  });
});

/** A ready task in the ledger whose plan names `files`. */
function taskWith(w: ReturnType<typeof world>, id: string, files: string[]): Task {
  const plan = path.join(tempDir(), `${id}.md`);
  writeFileSync(plan, `# ${id}\n\n## Files\n\n${files.map((f) => `- \`${f}\``).join("\n")}\n`);
  return w.ledger.addTask({ id, title: id, status: "ready", lane: "feature", plan_path: plan } as Parameters<Ledger["addTask"]>[0]);
}
