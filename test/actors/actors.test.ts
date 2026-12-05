import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ACTORS, actorHeld, actorSwitches, enterIdle, idleAfter, idleConfig, idleState, isIdle, leaveIdle, trace } from "../../src/actors/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { TraceBatch } from "../../src/discord/trace-batch.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

const ledgerFor = () => new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe()).ledger;

describe("actor registry", () => {
  it("lists every autonomous part once, each with a kind and a trace mode", () => {
    const names = ACTORS.map((a) => a.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThanOrEqual(19);
    for (const a of ACTORS) {
      expect(["development", "plumbing"]).toContain(a.kind);
      expect(["activity", "ledger"]).toContain(a.trace);
    }
    // Development is what Idle holds: landing, releases, sweeps and scheduled development jobs.
    expect(ACTORS.filter((a) => a.kind === "development").map((a) => a.name).sort()).toEqual(["autoLand", "healthSweep", "releases", "schedules"]);
  });

  it("checks the actors section of the config: known names, true or false", () => {
    expect(actorSwitches(undefined, "f")).toEqual({});
    expect(actorSwitches({ autoLand: false }, "f")).toEqual({ autoLand: false });
    expect(() => actorSwitches({ autoland: false }, "f")).toThrow(/actors.autoland is not an actor/);
    expect(() => actorSwitches({ autoLand: "no" }, "f")).toThrow(/true or false/);
    expect(() => idleConfig({ after: "v 1" }, "f")).toThrow(/release tag/);
    expect(idleConfig({ after: "v0.1.0" }, "f")).toEqual({ after: "v0.1.0" });
  });

  it("holds an actor that is switched off, and development actors (only) in Idle", () => {
    const ledger = ledgerFor();
    expect(actorHeld(ledger, DEFAULT_CONFIG, "autoLand")).toBeUndefined();
    expect(actorHeld(ledger, { actors: { autoLand: false } }, "autoLand")).toBe("off");
    enterIdle(ledger, "owner");
    expect(actorHeld(ledger, DEFAULT_CONFIG, "autoLand")).toBe("idle");
    expect(actorHeld(ledger, DEFAULT_CONFIG, "githubSync")).toBeUndefined();
    // A scheduled summary is plumbing even though the schedules actor is development.
    expect(actorHeld(ledger, DEFAULT_CONFIG, "schedules", "plumbing")).toBeUndefined();
  });

  it("traces as the actor, never as the owner, and says whose yes it carried out", () => {
    const ledger = ledgerFor();
    const at = "2026-12-05T02:14:00.000Z";
    const line = trace(ledger, "approvals", "Archived docs/old.md to .archive/2026-12-05", { yes: { question: 7, at } });
    expect(line).toBe(`approvals: Archived docs/old.md to .archive/2026-12-05, on your yes to #7 at <t:${Date.parse(at) / 1000}:t>.`);
    const e = ledger.listEvents({ kind: "actor.trace" })[0]!;
    expect(e.actor).toBe("approvals");
    expect(e.payload).toMatchObject({ actor: "approvals", to: "activity", line });
    trace(ledger, "releases", "asked");
    expect(ledger.listEvents({ kind: "actor.trace" }).find((x) => x.actor === "releases")!.payload.to).toBe("ledger");
  });
});

describe("Idle state", () => {
  it("persists in the ledger, logs who turned it on and off, and does nothing twice", () => {
    const repo = tempRepo();
    const a = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    expect(enterIdle(a.ledger, "owner")).toBe(true);
    expect(enterIdle(a.ledger, "owner")).toBe(false);
    a.close();
    // A restart (a new process) still sees it.
    const b = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    expect(isIdle(b.ledger)).toBe(true);
    expect(idleState(b.ledger)!.by).toBe("owner");
    expect(leaveIdle(b.ledger, "owner (Discord)")).toBe(true);
    expect(leaveIdle(b.ledger, "owner (Discord)")).toBe(false);
    expect(b.ledger.listEvents({ kind: "idle.entered" })[0]!.actor).toBe("owner");
    expect(b.ledger.listEvents({ kind: "idle.left" })[0]!.actor).toBe("owner (Discord)");
  });

  it("idle.after turns Idle on once the release tag exists, and only once per tag", () => {
    const ledger = ledgerFor();
    const tags = new Set<string>();
    const exists = (t: string) => tags.has(t);
    expect(idleAfter(ledger, "v0.1.0", exists)).toBeUndefined();
    tags.add("v0.1.0");
    expect(idleAfter(ledger, "v0.1.0", exists)).toBe("v0.1.0");
    expect(idleState(ledger)!.by).toBe("idle.after (v0.1.0)");
    // The owner resumes: the same tag does not send Orchid back to Idle.
    leaveIdle(ledger, "owner");
    expect(idleAfter(ledger, "v0.1.0", exists)).toBeUndefined();
    expect(isIdle(ledger)).toBe(false);
  });
});

describe("TraceBatch", () => {
  it("posts at most once a minute, appending to its own last message while it is the newest", async () => {
    let now = 1_000_000;
    const sent: { id: string; text: string }[] = [];
    const batch = new TraceBatch(
      async (text) => {
        sent.push({ id: `m${sent.length + 1}`, text });
        return { id: `m${sent.length}` };
      },
      async (id, text) => {
        sent.find((m) => m.id === id)!.text = text;
      },
      { now: () => now },
    );
    batch.add("auto-land: merged PR #3.");
    await batch.flush();
    expect(sent).toHaveLength(1);
    batch.add("issue sync: 1 issue(s) filed.");
    batch.add("branch tidy: archived old.");
    await batch.flush();
    expect(sent).toHaveLength(1); // within the minute: waits
    now += 60_000;
    await batch.flush();
    expect(sent).toHaveLength(1); // appended by an edit
    expect(sent[0]!.text.split("\n")).toHaveLength(3);
    // Another post in the channel: the next batch is a new message below it.
    batch.interrupted();
    batch.add("approvals: Skill x added.");
    now += 60_000;
    await batch.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toMatch(/^<t:\d+:t> approvals: Skill x added\.$/);
  });
});

describe("What acts on its own (docs)", () => {
  it("names every actor and its switch in the operations guide and the configuration reference", () => {
    const root = path.resolve(__dirname, "../..");
    const ops = readFileSync(path.join(root, "docs/guide/operations.md"), "utf8");
    const cfg = readFileSync(path.join(root, "docs/guide/configuration.md"), "utf8");
    for (const a of ACTORS) {
      expect(ops, a.name).toContain(`actors.${a.name}`);
      expect(cfg, a.name).toContain(a.name);
    }
  });
});
