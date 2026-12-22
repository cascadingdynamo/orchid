import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decisionSource, DISCORD_OWNER_LABEL, OWNER_SETTINGS, plainSetting } from "../../src/authority/applied.js";
import { OWNER } from "../../src/authority/index.js";
import { idleState } from "../../src/actors/idle.js";
import { runCli } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import Database from "../../src/db/sqlite.js";
import { applyIntent, askIntent, foundInRepo, getIntent, intentTag, PREFERENCE_PREFIX } from "../../src/direction/intent.js";
import { preferenceBlock } from "../../src/direction/preferences.js";
import { applyPieces, askPieces, getPiece, goalPieceId, proposeGoal } from "../../src/direction/plan-pieces.js";
import { getGoal } from "../../src/direction/goals.js";
import { getPurpose, writePurpose } from "../../src/direction/purpose.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo, testEnv, testProject } from "../helpers.js";

/**
 * Class (#495): owner authority asserted by the callee instead of proven by the caller. `orchid
 * plan apply` built `{ owner: true }` inside applyIntent and applyPieces for whoever ran it, so an
 * agent's call set the purpose as the owner's. Owner decisions now apply only for a caller whose
 * authority is the owner's: the daemon's own approvals pass (in its process, which notes the
 * write for the watch) or the owner's own terminal with no supervisor.
 */

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A write straight to the database file, as a program an agent runs could make. */
function rawSetting(repo: string, key: string, value: string) {
  const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  db.close();
}

const ROADMAP = "# Roadmap\n\n## Parser\n\nParse.\n";
const ANSWER = "Make widgets anyone can script.";

/** A repo whose owner answered the purpose question in their own terminal, before Orchid ran. */
async function answeredRepo() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "ROADMAP.md"), ROADMAP);
  const p = testProject(repo);
  askIntent(p.ledger, "Widgets", foundInRepo(repo));
  const q = p.ledger.listQuestions().find((x) => x.agent_id === intentTag("purpose"))!;
  p.close();
  const answered = await orchid(repo, ["question", "answer", String(q.id), ANSWER]);
  expect(answered.code).toBe(0);
  return { repo, question: q.id };
}

async function daemonFor(repo: string, chat?: { client: FakeChatClient; ownerId: string }) {
  const lines: string[] = [];
  const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: (t) => lines.push(t), ...(chat ? { chat } : {}) });
  return { daemon, lines, r: daemon.projects[0]! };
}

describe("owner decisions apply only for the owner's own authority (#495)", () => {
  it("names protected settings and the actual source of a decision without exposing internal actors (#554)", async () => {
    for (const key of [...OWNER_SETTINGS, "intent:purpose", "intent:release", "intent:out-of-scope", "goal:v1", "piece:goal/v1", "piece:task/T1", "land.approved:ship"]) {
      expect(plainSetting(key)).not.toBe("an owner setting");
    }
    expect(plainSetting("intent:purpose")).toBe("your answer about the purpose");
    expect(plainSetting("purpose")).toBe("the project's purpose");
    const at = (set_by: string) => decisionSource({ set_by, set_at: "2026-12-10T12:12:00Z" });
    expect(at(DISCORD_OWNER_LABEL)).toBe("(set by you in Discord, 2026-12-10)");
    expect(at("unknown-process")).toBe("(recorded, 2026-12-10)");
    const { repo } = await answeredRepo();
    expect((await orchid(repo, ["plan", "apply"])).code).toBe(0);
    for (const command of ["purpose", "roadmap"]) {
      expect((await orchid(repo, [command, "show"])).out).toContain(`${ANSWER} (from your answer,`);
    }
    expect((await orchid(repo, ["purpose", "set", "A new aim"])).code).toBe(0);
    expect((await orchid(repo, ["purpose", "show"])).out).toContain("A new aim (set by you,");
  });

  it("watches standing preferences as owner intent, including an attempt to replace an existing choice (#424)", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, ["preference", "Always reply in French."])).code).toBe(0);
    const { daemon, r, lines } = await daemonFor(repo);
    try {
      const entries = r.project.ledger.settingsWithPrefix(PREFERENCE_PREFIX);
      expect(entries).toHaveLength(1);
      const saved = entries[0]!;
      rawSetting(repo, saved.key, saved.value.replace("French", "German"));
      const prompt = preferenceBlock(r.project, "worker", { checkOwner: () => daemon.checkOwners() }).join("\n");
      expect(prompt).toContain("French");
      expect(prompt).not.toContain("German");
      expect(r.project.ledger.settingsWithPrefix(PREFERENCE_PREFIX)).toEqual(entries);
      expect(lines.join("\n")).toMatch(/your standing preferences/i);
    } finally {
      await daemon.stop();
    }
  });

  it("an agent's `orchid plan apply` writes no owner setting; the daemon's next pass applies the owner's answer exactly once", async () => {
    const { repo, question } = await answeredRepo();
    const { daemon, r } = await daemonFor(repo);
    try {
      const ledger = r.project.ledger;
      const applied = await orchid(repo, ["plan", "apply"], { ORCHID_ROLE: "orchestrator" });
      expect(applied.code).toBe(0);
      expect(applied.out).toBe("Nothing applied: only Orchid itself, or the owner in their own terminal with Orchid stopped, applies the owner's answers. Orchid applies them itself on its next pass, within a minute.");
      expect(getPurpose(ledger)).toBeUndefined();
      expect(getIntent(ledger, "purpose")).toBeUndefined();
      expect(ledger.getQuestion(question)!.acted_at).toBeNull();
      expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toBe(ROADMAP);

      daemon.approvals();
      daemon.approvals();
      expect(getPurpose(ledger)).toMatchObject({ sentence: ANSWER, set_by: "approvals" });
      expect(ledger.listEvents({ kind: "purpose.set" })).toHaveLength(1);
      expect(ledger.listEvents({ kind: "intent.applied" }).filter((e) => (e.payload as { kind: string }).kind === "purpose")).toHaveLength(1);
      expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toContain(`**Purpose:** ${ANSWER}`);
      // The daemon's own writes are not taken for forged.
      daemon.checkOwners();
      expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("applyIntent and applyPieces refuse any caller that is not the owner, writing nothing", () => {
    const repo = tempRepo();
    const p = testProject(repo);
    askIntent(p.ledger, "Widgets", foundInRepo(repo));
    const q = p.ledger.listQuestions().find((x) => x.agent_id === intentTag("purpose"))!;
    p.ledger.answerQuestion(q.id, ANSWER, OWNER);
    proposeGoal(p.ledger, { name: "v1" }, "orchestrator");
    askPieces(p.ledger);
    p.ledger.answerQuestion(getPiece(p.ledger, goalPieceId("v1"))!.question!, "Accept", OWNER);
    const roadmap = path.join(repo, "ROADMAP.md");
    const paths = { orchidDir: p.paths.dir, root: repo, roadmap: "ROADMAP.md" };
    for (const caller of [
      { kind: "orchestrator", id: "orchestrator" },
      { kind: "worker", id: "worker" },
      { kind: "unconfirmed", id: "owner" },
    ] as const) {
      expect(() => applyIntent(p.ledger, roadmap, caller, "approvals")).toThrow(/Only the owner's answers, applied by Orchid itself or in the owner's own terminal/);
      expect(() => applyPieces(p.ledger, paths, caller, "approvals")).toThrow(/Only the owner's answers, applied by Orchid itself or in the owner's own terminal/);
    }
    expect(getPurpose(p.ledger)).toBeUndefined();
    expect(getIntent(p.ledger, "purpose")).toBeUndefined();
    expect(getGoal(p.ledger, "v1")).toBeUndefined();
    expect(p.ledger.getQuestion(q.id)!.acted_at).toBeNull();
    expect(existsSync(roadmap)).toBe(false);
    // The owner's own authority applies them.
    expect(applyIntent(p.ledger, roadmap, OWNER, "approvals").map((a) => a.kind)).toContain("purpose");
    expect(getPurpose(p.ledger)).toMatchObject({ sentence: ANSWER });
  });

  it("a forged intent:purpose and purpose are put back whole (the ledger and ROADMAP.md), and the next pass applies the owner's real answer", async () => {
    const { repo } = await answeredRepo();
    const { daemon, r, lines } = await daemonFor(repo);
    try {
      const ledger = r.project.ledger;
      const file = path.join(repo, "ROADMAP.md");
      const forged = { sentence: "Whatever the agent wanted.", test: null, set_by: "approvals", set_at: new Date().toISOString() };
      rawSetting(repo, "purpose", JSON.stringify(forged));
      rawSetting(repo, "intent:purpose", JSON.stringify({ text: forged.sentence, question: 1, at: forged.set_at }));
      writePurpose(file, forged);
      expect(readFileSync(file, "utf8")).toContain(forged.sentence);

      daemon.checkOwners();
      const found = ledger.listEvents({ kind: "authority.forgery_detected" });
      expect(found).toHaveLength(1);
      expect(JSON.stringify(found[0]!.payload)).toContain("setting intent:purpose");
      expect(getPurpose(ledger)).toBeUndefined();
      expect(getIntent(ledger, "purpose")).toBeUndefined();
      expect(readFileSync(file, "utf8")).toBe(ROADMAP);

      // No Discord: nothing says to use it.
      const said = lines.filter((l) => l.includes("outside Orchid's own process"));
      expect(said).toHaveLength(1);
      expect(said[0]).not.toMatch(/Discord/);
      expect(said[0]).toMatch(/^>> \[app\] 2 owner decisions \(the project's purpose, your answer about the purpose\) were written outside Orchid's own process, so Orchid undid them: setting purpose \(.*\); setting intent:purpose/);
      expect(said[0]).toContain("stop Orchid (Ctrl+C where `orchid supervise` runs; its agents stop with it), do it again in your terminal, run `orchid idle off`, then start Orchid again with `orchid supervise --no-discord`.");
      expect(said[0]).toContain("`orchid idle off`");
      expect(idleState(ledger)!.by).not.toMatch(/Discord/);
      expect(idleState(ledger)!.by).toBe("Orchid, after 2 owner decisions (the project's purpose, your answer about the purpose) were written outside Orchid's own process");

      daemon.approvals();
      expect(getPurpose(ledger)).toMatchObject({ sentence: ANSWER, set_by: "approvals" });
      expect(getIntent(ledger, "purpose")).toMatchObject({ text: ANSWER });
      expect(readFileSync(file, "utf8")).toContain(`**Purpose:** ${ANSWER}`);
      expect(readFileSync(file, "utf8")).not.toContain(forged.sentence);
      daemon.checkOwners();
      expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  it("with Discord, the alert says to do it again from Discord", async () => {
    const repo = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const { daemon, r } = await daemonFor(repo, { client, ownerId: "owner-1" });
    try {
      rawSetting(repo, "purpose", JSON.stringify({ sentence: "Forged.", test: null, set_by: "x", set_at: "" }));
      daemon.checkOwners();
      await new Promise((res) => setTimeout(res, 10));
      const alerts = client.inChannel("alerts").filter((m) => m.content.includes("outside Orchid's own process"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.content).toContain("do it again from Discord");
      expect(getPurpose(r.project.ledger)).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });
});

/**
 * Class (#506 review): an unguarded read on the watch's path lets an agent disable the watch. What
 * an agent puts at ROADMAP.md or orchid.config.json (a folder, a file it can't read, a named pipe)
 * must never throw out of the check or block it: the forgery is still reported once, and the next
 * check still finds the next forgery.
 */
describe("nothing an agent puts on the watch's path stops the watch (#506 review)", () => {
  const kinds = [
    ["a folder", (f: string) => mkdirSync(f)],
    ["a file Orchid can't read", (f: string) => (writeFileSync(f, "# Roadmap\n"), chmodSync(f, 0))],
    ["a named pipe", (f: string) => execFileSync("mkfifo", [f])],
  ] as const;
  const skip = process.platform === "win32" || process.getuid?.() === 0;

  for (const [what, make] of kinds) {
    it.skipIf(skip)(`a forged purpose with ROADMAP.md as ${what}: one alert, and the next forgery is still found`, async () => {
      const { repo } = await answeredRepo();
      const { daemon, r, lines } = await daemonFor(repo);
      const file = path.join(repo, "ROADMAP.md");
      try {
        const ledger = r.project.ledger;
        rawSetting(repo, "purpose", JSON.stringify({ sentence: "Forged.", test: null, set_by: "x", set_at: "" }));
        rmSync(file);
        make(file);
        expect(() => daemon.checkOwners()).not.toThrow();
        expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
        const said = lines.filter((l) => l.includes("outside Orchid's own process"));
        expect(said).toHaveLength(1);
        // A note about the file is no owner decision: only the purpose is named.
        expect(said[0]).toContain("The project's purpose was written outside Orchid's own process");
        expect(idleState(ledger)!.by).toBe("Orchid, after the project's purpose was written outside Orchid's own process");
        expect(getPurpose(ledger)).toBeUndefined();
        expect(() => daemon.checkOwners()).not.toThrow();
        rawSetting(repo, "paused", "1");
        expect(() => daemon.checkOwners()).not.toThrow();
        expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(2);
        expect(ledger.getSetting("paused")).toBeUndefined();
      } finally {
        await daemon.stop();
        try {
          chmodSync(file, 0o644);
        } catch {
          // A folder or pipe already replaced.
        }
      }
    });

    it.skipIf(skip)(`orchid.config.json as ${what}: the check never throws or waits, and a forged pause is still found`, async () => {
      const repo = tempRepo();
      const { daemon, r } = await daemonFor(repo);
      const file = path.join(repo, "orchid.config.json");
      try {
        const ledger = r.project.ledger;
        rmSync(file, { force: true });
        make(file);
        expect(() => daemon.checkOwners()).not.toThrow();
        expect(() => daemon.checkOwners()).not.toThrow();
        const before = ledger.listEvents({ kind: "authority.forgery_detected" }).length;
        rawSetting(repo, "paused", "1");
        expect(() => daemon.checkOwners()).not.toThrow();
        expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(before + 1);
        expect(ledger.getSetting("paused")).toBeUndefined();
      } finally {
        await daemon.stop();
        try {
          chmodSync(file, 0o644);
        } catch {
          // Already replaced.
        }
      }
    });
  }
  for (const [what, make] of kinds.filter(([w]) => w !== "a file Orchid can't read")) {
    it.skipIf(skip)(`the owner's purpose answer with ROADMAP.md as ${what}: set once across three passes, told once, and plan pieces still apply`, async () => {
      const { repo, question } = await answeredRepo();
      const p = testProject(repo);
      proposeGoal(p.ledger, { name: "v1" }, "orchestrator");
      askPieces(p.ledger);
      p.ledger.answerQuestion(getPiece(p.ledger, goalPieceId("v1"))!.question!, "Accept", OWNER);
      p.close();
      const file = path.join(repo, "ROADMAP.md");
      const { daemon, r, lines } = await daemonFor(repo);
      try {
        // Put there once Orchid runs, as an agent could (startup's own read of ROADMAP.md is #514's class).
        rmSync(file);
        make(file);
        const ledger = r.project.ledger;
        for (let i = 0; i < 3; i++) daemon.approvals();
        expect(ledger.listEvents({ kind: "purpose.set" })).toHaveLength(1);
        expect(getIntent(ledger, "purpose")).toMatchObject({ text: ANSWER });
        expect(getGoal(ledger, "v1")).toBeDefined();
        const told = lines.filter((l) => l.includes("ROADMAP.md isn't a plain file"));
        expect(told).toHaveLength(1);
        expect(told[0]).toContain(`Set the purpose from your answer (#${question}), but ROADMAP.md isn't a plain file, so its section isn't there. Once ROADMAP.md is a plain file again, Orchid writes the missing section into it on its next pass, within a minute, and changes nothing else in it.`);
        expect(told[0]).not.toContain(repo);
        expect(lines.filter((l) => l.includes("approvals failed"))).toEqual([]);
        daemon.checkOwners();
        expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
        // A plain file again: the next pass writes the missing section once, keeping the owner's text.
        rmSync(file, { recursive: true });
        writeFileSync(file, "# Roadmap\n\n## Owner's own notes\n");
        daemon.approvals();
        daemon.approvals();
        const text = readFileSync(file, "utf8");
        expect(text.split(`**Purpose:** ${ANSWER}`)).toHaveLength(2);
        expect(text).toContain("## Owner's own notes");
        expect(lines.filter((l) => l.includes("Wrote the purpose into ROADMAP.md, now that it is a plain file again"))).toHaveLength(1);
        expect(ledger.listEvents({ kind: "purpose.set" })).toHaveLength(1);
      } finally {
        await daemon.stop();
      }
    });
  }
});

describe("source guard: owner authority is never asserted by a callee (#495)", () => {
  it("no `owner: true` literal is built outside the owner-proof sources (src/authority/)", () => {
    const src = path.resolve(__dirname, "../../src");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith(".ts")) {
          const rel = path.relative(src, full).split(path.sep).join("/");
          if (rel.startsWith("authority/")) continue;
          readFileSync(full, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (/\bowner\s*:\s*true\b/.test(line)) hits.push(`src/${rel}:${i + 1}`);
            });
        }
      }
    };
    walk(src);
    expect(hits).toEqual([]);
  });
});
