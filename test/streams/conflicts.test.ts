import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { emptyTree, mergeConflicts, mergeDrivers, mergeInputs } from "../../src/git/gate-read.js";
import type { Ledger, Task } from "../../src/ledger/ledger.js";
import { checkConflicts } from "../../src/streams/conflicts.js";
import { landReady } from "../../src/streams/land.js";
import { finish, landEnv, world as landWorld } from "./merge-world.js";
import { blockedBy, integrationPressure, landPassDone, recordWait, waitLabel, type WaitKind } from "../../src/streams/pressure.js";
import { commitTree, git, onCleanup, stubHome, tempDir, tempRepo, testLedger } from "../helpers.js";

/**
 * Real conflicts between Orchid's own open PRs (#429). Shared files are only the filter: git's
 * merge-tree decides, once per pair of heads, and only for pairs that share an authored file.
 */

const BASE = ["one", "two", "three", "four", "five", "six", "seven", "eight"].join("\n") + "\n";
const edit = (line: number, to: string) => BASE.split("\n").map((l, i) => (i === line ? to : l)).join("\n");

/** Empty trees: the SHA-1 one, as every repository here but the SHA-256 one uses. */
const SHA1_EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function world(repo = tempRepo(), extra: Record<string, string> = {}) {
  // Files git writes are read back: the same bytes on every OS.
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.eol", "lf");
  const base = commitTree(repo, { "src/a.ts": BASE, "src/b.ts": "b\n", "docs/doc-map.json": BASE, ...extra }, { ref: "refs/heads/main" });
  let n = 0;
  const head = (entries: Record<string, string | null>) => commitTree(repo, entries, { parent: base, ref: `refs/heads/t${++n}` });
  const ledger = testLedger(path.join(tempDir(), "orchid.db"));
  const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 4, lanes: {} };
  /** Counts the reads git is asked for; `fail` makes each merge fail as gate-read does. */
  const calls: [string, string][] = [];
  let driverReads = 0;
  let pickReads = 0;
  let fail = false;
  let pickFails = false;
  let treeFails = false;
  let inputsMiss = false;
  const reads = {
    merge: ((root, a, b, empty) => {
      calls.push([a, b]);
      return fail ? mergeConflicts(root, "no-such-commit", b, empty) : mergeConflicts(root, a, b, empty);
    }) as typeof mergeConflicts,
    tree: ((root) => (treeFails ? emptyTree(path.join(tempDir(), "not-a-repo")) : emptyTree(root))) as typeof emptyTree,
    drivers: ((root) => {
      driverReads++;
      return mergeDrivers(root);
    }) as typeof mergeDrivers,
    inputs: ((root, a, b, empty, config) => {
      pickReads++;
      if (inputsMiss) return mergeInputs(root, a, a, empty, config);
      return pickFails ? mergeInputs(root, "no-such-commit", b, empty, config) : mergeInputs(root, a, b, empty, config);
    }) as typeof mergeInputs,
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
    pickReads: () => pickReads,
    failing: (on: boolean) => {
      fail = on;
    },
    /** Each read of the drivers a merge would run fails as gate-read does. */
    pickFailing: (on: boolean) => {
      pickFails = on;
    },
    /** The pre-check sees no path at all, as if it missed every name merge-ort merges under. */
    inputsMissing: (on: boolean) => {
      inputsMiss = on;
    },
    /** The empty tree can't be read. */
    treeFailing: (on: boolean) => {
      treeFails = on;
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
    pass: () => checkConflicts(ledger, repo, config, reads),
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
    const r = mergeConflicts(w.repo, a, a, SHA1_EMPTY);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.why).toMatch(/could not merge/);
    vi.unstubAllEnvs();
    expect(mergeConflicts(w.repo, a, a, SHA1_EMPTY)).toMatchObject({ ok: true, out: [] });
  });

  /**
   * #473 guard. The owner's global git config, a fixture (never the real one): it defines a merge
   * driver that would leave `marker` behind if a merge ran it.
   */
  function ownerDriver(w: ReturnType<typeof world>, extra = "") {
    const home = tempDir();
    const marker = path.join(tempDir(), "driver-ran").split(path.sep).join("/");
    const global = path.join(home, ".gitconfig");
    writeFileSync(global, `[merge "npm"]\n\tname = a lockfile merge\n\tdriver = touch '${marker}' && false\n${extra}`);
    stubHome(home);
    vi.stubEnv("GIT_CONFIG_GLOBAL", global);
    onCleanup(() => {
      vi.unstubAllEnvs();
    });
    const attributes = (text: string) => writeFileSync(path.join(w.repo, ".git", "info", "attributes"), text);
    return { marker, attributes, ran: () => existsSync(marker) };
  }
  const unchecked = (w: ReturnType<typeof world>) => w.ledger.listEvents({ kind: "stream.conflicts_unchecked", limit: 10 }).map((e) => String(e.payload.why));

  it("(f) #473 guard: a merge driver in the owner's global config that no attribute picks stops nothing: the pair is merged", () => {
    const w = world();
    const d = ownerDriver(w);
    expect(mergeDrivers(w.repo)).toMatchObject({ ok: true, out: { drivers: ["npm"] } });
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(stuck(w).stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["src/a.ts"]]]);
    expect(unchecked(w)).toEqual([]);
    expect(d.ran()).toBe(false);
  });

  it("(f) a driver an attribute picks for a file the pair changes: that pair is not merged, the log says why once; picked only for other files, it stops nothing", () => {
    const w = world();
    const d = ownerDriver(w);
    // Through a macro: git's own check-attr reads the attributes, never a parser of Orchid's.
    d.attributes("[attr]lockfile merge=npm\nsrc/a.ts lockfile\n");
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    w.tick();
    w.pass();
    expect(w.calls).toEqual([]);
    expect(d.ran()).toBe(false);
    expect(stuck(w).stuck).toEqual([]);
    expect(unchecked(w)).toHaveLength(1);
    expect(unchecked(w)[0]).toMatch(/merge drivers git config names \(merge\.npm\.driver\)/);
    // The attribute now picks it for lockfiles only, which neither PR changes: the pair is merged.
    d.attributes("*.lock merge=npm\n");
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(d.ran()).toBe(false);
    expect(stuck(w).stuck.map((s) => s.state)).toEqual(["conflict"]);
    expect(pairs(w).drivers).toBeUndefined();
  });

  it("(f) merge.default naming a configured driver picks it for every file with no merge attribute", () => {
    const w = world();
    const d = ownerDriver(w, '[merge]\n\tdefault = npm\n');
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    expect(w.calls).toEqual([]);
    expect(d.ran()).toBe(false);
    expect(unchecked(w)[0]).toMatch(/merge\.npm\.driver/);
  });

  it("(f) the checkout's .gitattributes can't pick a driver: the attributes are the merge's own (--attr-source)", () => {
    const w = world();
    const d = ownerDriver(w);
    writeFileSync(path.join(w.repo, ".gitattributes"), "src/a.ts merge=npm\n");
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(d.ran()).toBe(false);
    expect(stuck(w).stuck.map((s) => s.state)).toEqual(["conflict"]);
  });

  it("(f) when git can't tell which drivers a merge would run, or can't list them, the pair is not merged and never read as clean", () => {
    const w = world();
    ownerDriver(w);
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"], ["changes"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pickFailing(true);
    w.pass();
    expect(w.pickReads()).toBe(1);
    expect(w.calls).toEqual([]);
    expect(pairs(w).pairs).toEqual({});
    expect(unchecked(w)[0]).toMatch(/can't tell which merge drivers/);
    // The hold by files stands for the stuck PR.
    expect(blockedBy(w.ledger, w.task("T1", ["src/a.ts"]), stuck(w))).toMatch(/PR #10 \(a\)/);
    // A config git can't read: the same.
    const bad = path.join(tempDir(), "bad.gitconfig");
    writeFileSync(bad, "[merge\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", bad);
    expect(mergeDrivers(w.repo).ok).toBe(false);
  });

  it("(f) two heads with more than one merge base: which drivers would run can't be told; with none configured, both bases are read", () => {
    const w = world();
    const x = w.head({ "src/a.ts": edit(0, "ONE") });
    const y = w.head({ "src/b.ts": "B\n" });
    const tree = (c: string) => git(w.repo, "rev-parse", `${c}^{tree}`).trim();
    const a = git(w.repo, "commit-tree", tree(x), "-p", x, "-p", y, "-m", "a").trim();
    const b = git(w.repo, "commit-tree", tree(y), "-p", y, "-p", x, "-m", "b").trim();
    const r = mergeInputs(w.repo, a, b, SHA1_EMPTY, { drivers: ["npm"] });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.why).toMatch(/more than one merge base/);
    expect(mergeInputs(w.repo, a, b, SHA1_EMPTY, { drivers: [] })).toMatchObject({ ok: true, out: { picked: [], unmergeable: [] } });
  });

  it("(f) #486 guard: a rename on both sides (1 to 2) merges under the base's name: a driver picked there stops the pair and never runs", () => {
    const w = world(undefined, { "app.conf": BASE });
    const d = ownerDriver(w);
    d.attributes("*.conf merge=npm\n");
    w.pr("a", 10, w.head({ "app.conf": null, "app.yml": edit(0, "ONE") }), ["app.conf", "app.yml"]);
    w.pr("b", 11, w.head({ "app.conf": null, "app.yaml": edit(7, "EIGHT") }), ["app.conf", "app.yaml"]);
    w.pass();
    expect(w.calls).toEqual([]);
    expect(d.ran()).toBe(false);
    expect(pairs(w).pairs).toEqual({});
    expect(unchecked(w)[0]).toMatch(/merge\.npm\.driver/);
  });

  it("(f) #486 guard: folder renames: a driver picked for the base's name, or for a name only the merge makes, stops the pair and never runs", () => {
    // dir1/ becomes dir2/ in a; b renames dir1/f.txt to dir1/f.lock. Both change it.
    const w = world(undefined, { "dir1/f.txt": BASE, "dir1/g.txt": "g1\ng2\ng3\n", "dir1/h.txt": "h1\nh2\nh3\n" });
    const d = ownerDriver(w);
    d.attributes("dir1/f.txt merge=npm\n");
    const gone = null;
    w.pr("a", 10, w.head({ "dir1/f.txt": gone, "dir1/g.txt": gone, "dir1/h.txt": gone, "dir2/f.txt": edit(0, "ONE"), "dir2/g.txt": "g1\ng2\ng3\n", "dir2/h.txt": "h1\nh2\nh3\n" }), ["dir1/f.txt", "dir1/g.txt", "dir1/h.txt", "dir2/f.txt", "dir2/g.txt", "dir2/h.txt"]);
    w.pr("b", 11, w.head({ "dir1/f.txt": gone, "dir1/f.lock": edit(7, "EIGHT") }), ["dir1/f.txt", "dir1/f.lock"]);
    w.pass();
    expect(w.calls).toEqual([]);
    expect(d.ran()).toBe(false);
    // b moves other/y.txt into dir1/, which a renamed: merge-ort merges it as dir2/z.txt, a name neither head has.
    const v = world(undefined, { "other/y.txt": BASE, "dir1/g.txt": "g1\ng2\ng3\n", "dir1/h.txt": "h1\nh2\nh3\n" });
    const e = ownerDriver(v);
    e.attributes("dir2/z.txt merge=npm\n");
    v.pr("a", 10, v.head({ "dir1/g.txt": gone, "dir1/h.txt": gone, "dir2/g.txt": "g1\ng2\ng3\n", "dir2/h.txt": "h1\nh2\nh3\n", "other/y.txt": edit(0, "ONE") }), ["dir1/g.txt", "dir1/h.txt", "dir2/g.txt", "dir2/h.txt", "other/y.txt"]);
    v.pr("b", 11, v.head({ "other/y.txt": gone, "dir1/z.txt": edit(7, "EIGHT") }), ["other/y.txt", "dir1/z.txt"]);
    v.pass();
    expect(v.calls).toEqual([]);
    expect(e.ran()).toBe(false);
    expect(unchecked(v)[0]).toMatch(/merge\.npm\.driver/);
  });

  it("#486 guard: a file both PRs change that their own .gitattributes keep from a text merge (binary, -merge) is a conflict, never clean", () => {
    for (const rule of ["*.dat binary", "*.dat -merge"]) {
      const w = world(undefined, { ".gitattributes": `${rule}\n`, "d.dat": BASE });
      w.pr("a", 10, w.head({ "d.dat": edit(0, "ONE") }), ["d.dat"]);
      w.pr("b", 11, w.head({ "d.dat": edit(7, "EIGHT") }), ["d.dat"]);
      w.pass();
      expect(w.calls).toHaveLength(1);
      expect(stuck(w).stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["d.dat"]]]);
      // Changed by one PR only: nothing to merge there, and the pair is clean.
      const v = world(undefined, { ".gitattributes": `${rule}\n`, "d.dat": BASE });
      v.pr("a", 10, v.head({ "d.dat": edit(0, "ONE"), "src/a.ts": edit(0, "ONE") }), ["d.dat", "src/a.ts"]);
      v.pr("b", 11, v.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
      v.pass();
      expect(v.calls).toHaveLength(1);
      expect(stuck(v).stuck).toEqual([]);
    }
  });

  it("a pass whose empty tree can't be read leaves no stale reason for merges being off", () => {
    const w = world();
    const d = ownerDriver(w);
    d.attributes("src/a.ts merge=npm\n");
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    expect(pairs(w).drivers).toMatch(/merge\.npm\.driver/);
    w.treeFailing(true);
    w.pass();
    expect(pairs(w).drivers).toBeUndefined();
  });

  it("(f) #486 guard: a driver the pre-check misses still never runs: every configured driver is switched off in Orchid's merge, and its path conflicts", () => {
    const w = world();
    const d = ownerDriver(w);
    d.attributes("src/a.ts merge=npm\n");
    // Lines apart: a text merge would be clean, so only the switched-off driver can make it conflict.
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
    w.inputsMissing(true);
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(d.ran()).toBe(false);
    expect(stuck(w).stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["src/a.ts"]]]);
  });

  it("#475 guard: a conflict only in the owner's declared generated paths is not real, and those files never hold work", () => {
    const w = world();
    w.config.generated = [{ paths: ["build/**"], command: "npm run build" }];
    w.pr("a", 10, w.head({ "build/out.txt": "a\n", "src/a.ts": edit(0, "ONE") }), ["build/out.txt", "src/a.ts"], ["changes"], []);
    w.pr("b", 11, w.head({ "build/out.txt": "b\n", "src/a.ts": edit(7, "EIGHT") }), ["build/out.txt", "src/a.ts"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
    const p = stuck(w);
    expect(p.stuck.map((s) => [s.stream, s.state])).toEqual([["a", "actionable"]]);
    expect(blockedBy(w.ledger, w.task("T1", ["build/out.txt"]), p)).toBeUndefined();
    expect(blockedBy(w.ledger, w.task("T2", ["src/a.ts"]), p)).toMatch(/PR #10/);
  });

  it("#475: PRs that share only declared generated files never run git, and a kept answer follows a change to generated", () => {
    const w = world();
    w.pr("a", 10, w.head({ "build/out.txt": "a\n" }), ["build/out.txt"]);
    w.pr("b", 11, w.head({ "build/out.txt": "b\n" }), ["build/out.txt"]);
    // Not declared yet: build/ is hand-written, and the conflict there is real.
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(stuck(w).stuck.map((s) => [s.stream, s.files])).toEqual([["b", ["build/out.txt"]]]);
    // Declared: the kept answer no longer holds, with no new merge, and no new pair runs git.
    w.config.generated = [{ paths: ["build/**"], command: "npm run build" }];
    w.pass();
    expect(w.calls).toHaveLength(1);
    expect(stuck(w).stuck).toEqual([]);
    w.pr("b", 11, w.head({ "build/out.txt": "c\n" }), ["build/out.txt"]);
    w.pass();
    expect(w.calls).toHaveLength(1);
  });

  it("(f) the checkout's .gitattributes can't change a merge's answer", () => {
    const w = world();
    const a = w.head({ "src/a.ts": edit(0, "ONE") });
    const b = w.head({ "src/a.ts": edit(0, "uno") });
    writeFileSync(path.join(w.repo, ".gitattributes"), "src/a.ts merge=union\n");
    expect(mergeConflicts(w.repo, a, b, SHA1_EMPTY)).toMatchObject({ ok: true, out: ["src/a.ts"] });
  });

  it("a conflict found in a SHA-256 repository is real: the empty tree follows the object format", (ctx) => {
    const repo = path.join(tempDir(), "repo256");
    try {
      execFileSync("git", ["init", "-q", "--object-format=sha256", "-b", "main", repo], { stdio: "pipe" });
    } catch {
      ctx.skip("this git can't make a SHA-256 repository (git init --object-format=sha256 failed)");
    }
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const w = world(repo);
    expect(emptyTree(repo)).toMatchObject({ ok: true, out: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321" });
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pr("b", 11, w.head({ "src/a.ts": edit(0, "uno") }), ["src/a.ts"]);
    w.pass();
    expect(stuck(w).stuck.map((s) => [s.stream, s.state, s.files])).toEqual([["b", "conflict", ["src/a.ts"]]]);
  });

  it("a conflict that is gone leaves no conflicting paths on the record, by the check or by a new head", () => {
    const w = world();
    const raw = (s: string) => JSON.parse(w.ledger.getSetting(`land.wait:${s}`)!) as { kinds: string[]; conflicts?: string[] };
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    const b = w.head({ "src/a.ts": edit(0, "uno") });
    w.pr("b", 11, b, ["src/a.ts"]);
    w.pass();
    expect(raw("b")).toMatchObject({ kinds: ["ci-queued", "conflict"], conflicts: ["src/a.ts"] });
    // The check finds it gone (a's head moved to one that merges cleanly).
    w.pr("a", 10, w.head({ "src/a.ts": edit(7, "EIGHT") }), ["src/a.ts"]);
    w.pass();
    expect(raw("b").kinds).toEqual(["ci-queued"]);
    expect(raw("b")).not.toHaveProperty("conflicts");
    // The land pass records a new head: the old head's conflict and its paths go with it.
    w.pr("a", 10, w.head({ "src/a.ts": edit(0, "ONE") }), ["src/a.ts"]);
    w.pass();
    expect(raw("b")).toHaveProperty("conflicts");
    w.pr("b", 11, w.head({ "src/b.ts": "B\n" }), ["src/b.ts"]);
    expect(raw("b").kinds).toEqual(["ci-queued"]);
    expect(raw("b")).not.toHaveProperty("conflicts");
  });

  it("the land pass goes on when the conflict check throws, logs it once, and stops only for a closed ledger", async () => {
    for (const message of ["boom", "database is not open"]) {
      const w = await landWorld();
      const env = landEnv(w);
      finish(w);
      const order: string[] = [];
      const ledger = new Proxy(env.ledger, {
        get(target, key) {
          const v = Reflect.get(target, key, target) as unknown;
          if (typeof v !== "function") return v;
          return (...args: unknown[]) => {
            if (key === "getSetting" && args[0] === "land.pairs") {
              order.push("check");
              throw new Error(message);
            }
            if (key === "listStreams" && order.includes("check")) order.push("after");
            return (v as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const pass = landReady({ ...env, ledger });
      if (message === "boom") {
        await pass;
        // syncVerifyStages, after the check, still ran.
        expect(order).toEqual(["check", "after"]);
        const logged = env.ledger.listEvents({ kind: "stream.conflicts_failed", limit: 10 });
        expect(logged.map((e) => e.payload.why)).toEqual(["boom"]);
      } else {
        await expect(pass).rejects.toThrow(/database is not open/);
        expect(order).toEqual(["check"]);
      }
    }
  });

  it("guard: only the land pass asks git to merge, and nothing but conflicts.ts calls it", () => {
    const src = path.join(import.meta.dirname, "..", "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
    // streams/merge.ts: once per landed stream, for each open stream with work left (#622), never per pass.
    expect(files(src).filter((f) => /\bmergeConflicts\b/.test(readFileSync(f, "utf8"))).map(rel).sort()).toEqual(["git/gate-read.ts", "streams/conflicts.ts", "streams/merge.ts"]);
    expect(files(src).filter((f) => /\bcheckConflicts\(/.test(readFileSync(f, "utf8"))).map(rel).sort()).toEqual(["streams/conflicts.ts", "streams/land.ts"]);
    // #486 review: one merge-tree run in src, and it carries the driver overrides.
    expect(files(src).filter((f) => readFileSync(f, "utf8").includes('"merge-tree"')).map(rel)).toEqual(["git/gate-read.ts"]);
    const runs = readFileSync(path.join(src, "git", "gate-read.ts"), "utf8").split("\n").filter((l) => l.includes('"merge-tree"'));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatch(/run\(root, \[\.\.\.off\.out, /);
  });
});
