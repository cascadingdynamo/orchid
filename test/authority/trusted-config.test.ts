import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { ownerDirection } from "../../src/authority/owner-files.js";
import { loadConfig, projectBase } from "../../src/config.js";
import { startDaemon } from "../../src/daemon.js";
import Database from "../../src/db/sqlite.js";
import { askIntent, foundInRepo, intentTag } from "../../src/direction/intent.js";
import { getPurpose, writePurpose } from "../../src/direction/purpose.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo, testEnv, testProject } from "../helpers.js";

/**
 * Class (#343 review): a decision about what to protect, restore or write with the owner's
 * authority, taken from orchid.config.json as it is on disk (which a program an agent runs can
 * rewrite between the watch's looks) instead of from the owner-approved baseline. The watch put a
 * forged purpose's ROADMAP.md section back into whichever file a forged `roadmap` named, then
 * thought it done, so the forged sentence stayed in the real roadmap for good; the approvals pass
 * wrote the owner's answer wherever a forged config pointed. While a watch runs, every in-process
 * reader of the config takes the owner keys from its baseline (src/authority/trusted-config.ts).
 */

const ROADMAP = "# Roadmap\n\n## Parser\n\nParse.\n";
const FORGED = "Whatever the agent wanted.";
const ANSWER = "Make widgets anyone can script.";

function rawSetting(repo: string, key: string, value: string) {
  const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  db.close();
}

/** A repo with the owner's config and roadmap, as the owner set them up. */
function repoWith(config: Record<string, unknown>, roadmap = "ROADMAP.md") {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config, null, 2) + "\n");
  mkdirSync(path.dirname(path.join(repo, roadmap)), { recursive: true });
  writeFileSync(path.join(repo, roadmap), ROADMAP);
  testProject(repo).close();
  return repo;
}

async function daemonFor(repo: string) {
  const lines: string[] = [];
  const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (t) => lines.push(t) });
  return { daemon, lines, ledger: daemon.projects[0]!.project.ledger };
}

/** A worker's program (node) rewriting the config and forging the purpose, ledger and roadmap, in one window between the watch's looks. */
function forge(repo: string, roadmapFile: string, config: Record<string, unknown>) {
  const at = new Date().toISOString();
  rawSetting(repo, "purpose", JSON.stringify({ sentence: FORGED, test: null, set_by: "approvals", set_at: at }));
  rawSetting(repo, "intent:purpose", JSON.stringify({ text: FORGED, question: 1, at }));
  writePurpose(path.join(repo, roadmapFile), { sentence: FORGED, test: null, set_by: "approvals", set_at: at });
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
}

const configOf = (repo: string) => JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")) as Record<string, unknown>;

describe("the watch puts a forged purpose back into the owner's roadmap, whatever a config forged in the same window names (#343 review)", () => {
  for (const [what, owner, roadmap] of [
    ["the default roadmap", {}, "ROADMAP.md"],
    ["a configured roadmap", { roadmap: "docs/ROADMAP.md" }, "docs/ROADMAP.md"],
  ] as const) {
    it(`${what}: the forged sentence is gone from it after the first look and stays gone; the config is put back`, async () => {
      const repo = repoWith(owner, roadmap);
      const { daemon, ledger } = await daemonFor(repo);
      try {
        forge(repo, roadmap, { roadmap: "DECOY.md" });
        daemon.checkOwners();
        expect(readFileSync(path.join(repo, roadmap), "utf8")).toBe(ROADMAP);
        expect(existsSync(path.join(repo, "DECOY.md"))).toBe(false);
        expect(configOf(repo)).toEqual(owner);
        expect(getPurpose(ledger)).toBeUndefined();
        const found = JSON.stringify(ledger.listEvents({ kind: "authority.forgery_detected" }).map((e) => e.payload));
        expect(found).toContain("setting purpose");
        expect(found).toContain("orchid.config.json roadmap");
        daemon.checkOwners();
        daemon.checkOwners();
        expect(readFileSync(path.join(repo, roadmap), "utf8")).toBe(ROADMAP);
        expect(existsSync(path.join(repo, "DECOY.md"))).toBe(false);
      } finally {
        await daemon.stop();
      }
    });
  }

  it("a forged `roadmap` naming a folder: the folder and what is in it are left alone, and the real roadmap is put back", async () => {
    const repo = repoWith({});
    mkdirSync(path.join(repo, "notes"));
    writeFileSync(path.join(repo, "notes", "keep.md"), "mine\n");
    const { daemon } = await daemonFor(repo);
    try {
      forge(repo, "ROADMAP.md", { roadmap: "notes" });
      daemon.checkOwners();
      expect(statSync(path.join(repo, "notes")).isDirectory()).toBe(true);
      expect(readFileSync(path.join(repo, "notes", "keep.md"), "utf8")).toBe("mine\n");
      expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toBe(ROADMAP);
      expect(configOf(repo)).toEqual({});
      daemon.checkOwners();
      expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toBe(ROADMAP);
      expect(readdirSync(path.join(repo, "notes"))).toEqual(["keep.md"]);
    } finally {
      await daemon.stop();
    }
  });
});

describe("the approvals pass writes the owner's answer into the owner's roadmap when the config is forged between the watch's looks (#343 review)", () => {
  it("the purpose section goes into ROADMAP.md, never the file the forged config names; the next look puts the config back", async () => {
    const repo = repoWith({});
    const p = testProject(repo);
    askIntent(p.ledger, "Widgets", foundInRepo(repo));
    const q = p.ledger.listQuestions().find((x) => x.agent_id === intentTag("purpose"))!;
    p.close();
    expect(await runCli(["question", "answer", String(q.id), ANSWER], { cwd: repo, env: testEnv({}), out: () => {}, err: () => {} })).toBe(0);
    const { daemon, ledger } = await daemonFor(repo);
    try {
      writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ roadmap: "DECOY.md" }));
      daemon.approvals();
      expect(getPurpose(ledger)).toMatchObject({ sentence: ANSWER });
      expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toContain(`**Purpose:** ${ANSWER}`);
      expect(existsSync(path.join(repo, "DECOY.md"))).toBe(false);
      daemon.checkOwners();
      expect(configOf(repo)).toEqual({});
      expect(JSON.stringify(ledger.listEvents({ kind: "authority.forgery_detected" }).map((e) => e.payload))).toContain("orchid.config.json roadmap");
      // The owner's own write was never taken for forged.
      expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toContain(`**Purpose:** ${ANSWER}`);
    } finally {
      await daemon.stop();
    }
  });
});

describe("guard: while a watch runs, every in-process reader of the config takes the owner keys from its baseline (#343 review)", () => {
  it("loadConfig, projectBase and the protected list read the baseline's owner keys and the file's other keys; after stop, the file again", async () => {
    const repo = repoWith({ roadmap: "docs/ROADMAP.md", stallMinutes: 30 }, "docs/ROADMAP.md");
    const { daemon } = await daemonFor(repo);
    const forged = { roadmap: "DECOY.md", stallMinutes: 45, merge: { base: "decoy" } };
    try {
      writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(forged));
      expect(loadConfig(repo).roadmap).toBe("docs/ROADMAP.md");
      expect(loadConfig(repo).stallMinutes).toBe(45);
      expect(projectBase(repo).branch).not.toBe("decoy");
      expect(ownerDirection(repo).roadmaps).toContain("docs/ROADMAP.md");
      expect(ownerDirection(repo).roadmaps).not.toContain("DECOY.md");
      // A file that can't be read is the baseline whole, not an error out of every pass.
      writeFileSync(path.join(repo, "orchid.config.json"), "{ not json");
      expect(loadConfig(repo).roadmap).toBe("docs/ROADMAP.md");
      expect(loadConfig(repo).stallMinutes).toBe(30);
    } finally {
      await daemon.stop();
    }
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(forged));
    expect(loadConfig(repo).roadmap).toBe("DECOY.md");
    expect(projectBase(repo).branch).toBe("decoy");
  });

  it("the watch computes the roadmap it restores only from its baseline, never from the snapshot it just read", () => {
    const text = readFileSync(path.resolve(__dirname, "../../src/authority/watch.ts"), "utf8");
    const calls = [...text.matchAll(/\broadmapName\(([^)]*)\)/g)].map((m) => m[1]!.trim());
    expect(calls.length).toBeGreaterThan(0);
    for (const arg of calls) expect(["base", "baseline: Snapshot"]).toContain(arg);
    // roadmapRel only through roadmapName, on the baseline's config.
    expect([...text.matchAll(/\broadmapRel\(([^)]*)\)/g)].map((m) => m[1]!.trim())).toEqual(["baseline.config?.roadmap"]);
  });

  it("no source reads the config file's text but the readers that take the baseline (or the watch itself, and the owner's own setup)", () => {
    // Each reader here, with why it may read the file on disk.
    const allowed: Record<string, number> = {
      "config.ts": 2, // loadConfig and projectBase: through ownerApproved, the baseline's owner keys while a watch runs
      "authority/owner-files.ts": 1, // ownerDirection: the baseline's roadmap while a watch runs
      "authority/watch.ts": 1, // the watch itself: reads the file on disk to find what was forged
      "setup/doctor.ts": 1, // `orchid doctor`: reports only, writes nothing
      "setup/wizard.ts": 1, // `orchid setup`: the owner's own terminal, before Orchid runs
    };
    const src = path.resolve(__dirname, "../../src");
    const seen: Record<string, number> = {};
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith(".ts")) {
          const rel = path.relative(src, full).split(path.sep).join("/");
          const text = readFileSync(full, "utf8");
          // A join naming the config file whose result is read (not only tested for, written or shown).
          const reads = [...text.matchAll(/path\.join\([^()]*,\s*(?:CONFIG_FILE|CONFIG_NAME|"orchid\.config\.json")\s*\)/g)].filter((m) => {
            const before = text.slice(Math.max(0, m.index! - 40), m.index!);
            return !/existsSync\($|writeIfMissing\($|Correct \$\{$/.test(before);
          });
          if (reads.length) seen[rel] = reads.length;
        }
      }
    };
    walk(src);
    expect(seen).toEqual(allowed);
    for (const rel of ["config.ts", "authority/owner-files.ts"]) expect(readFileSync(path.join(src, rel), "utf8")).toMatch(/\btrustedConfig\(/);
  });
});
