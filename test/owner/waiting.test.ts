import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { waitingRows } from "../../src/dashboard-view.js";
import { Links } from "../../src/discord/links.js";
import { waitingItems, waitingText } from "../../src/discord/waiting.js";
import { ownerWaiting } from "../../src/owner/snapshot.js";
import { LAND_APPROVED_PREFIX, noteBuilt } from "../../src/streams/local-land.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { waitingOnOwner } from "../../src/owner/waiting.js";
import { tempRepo, testProject } from "../helpers.js";
import { FIXTURES, NOW } from "./fixtures.js";

/**
 * "Waiting on you" has one source (#544 slice 2, design §2.4; #317 class 5): Discord's pin and the
 * dashboard's rows are both made from waitingOnOwner, each in its own order (review L1).
 *
 * waiting.golden.json is what both print on these fixture ledgers. The dashboard's rows include
 * the terminal command and its description (#571). The pin lists every
 * entry since #539 (blocked tasks, and merges whose post is still to come), so its header counts
 * what the bot's status, the board and /orchid status count.
 */
const GOLDEN = JSON.parse(readFileSync(path.join(__dirname, "waiting.golden.json"), "utf8")) as Record<string, { pin: string; rows: unknown[] }>;
const links = new Links({ messageUrl: (c, m) => `https://discord.test/${c}/${m}` });

describe("Waiting on you, one source for Discord's pin and the dashboard", () => {
  for (const [name, make] of Object.entries(FIXTURES)) {
    it(`prints the golden pin and rows on the "${name}" ledger`, () => {
      const f = make();
      expect(waitingText(waitingItems(ownerWaiting({ ledger: f.ledger, root: f.root, config: f.config }, NOW), f.ledger, links, "inbox", "orch"), "")).toBe(GOLDEN[name]!.pin);
      expect(JSON.parse(JSON.stringify(waitingRows({ name: f.name, root: f.root, ledger: f.ledger, config: f.config, supervisor: f.supervisor }, NOW)))).toEqual(GOLDEN[name]!.rows);
    });

    it(`lists on both surfaces only what waitingOnOwner returns, on the "${name}" ledger`, () => {
      const f = make();
      const all = waitingOnOwner({ ledger: f.ledger, root: f.root, config: f.config, supervisor: f.supervisor }, NOW).map((e) => e.key);
      const rows = waitingRows({ name: f.name, root: f.root, ledger: f.ledger, config: f.config, supervisor: f.supervisor }, NOW).map((r) => r.key);
      const pin = waitingItems(ownerWaiting({ ledger: f.ledger, root: f.root, config: f.config }, NOW), f.ledger, links, "inbox", "orch").map((i) => i.key);
      expect(rows.every((k) => all.includes(k)), "a dashboard row waitingOnOwner did not return").toBe(true);
      // Every entry but proposed work is a dashboard row; the pin lists the same, less a halt (its alert is the notice).
      expect([...rows].sort()).toEqual(all.filter((k) => !k.startsWith("p:")).sort());
      expect([...pin].sort()).toEqual(all.filter((k) => !k.startsWith("p:") && k !== "halted").sort());
    });
  }

  it("returns entries in collection order, unsorted (review L1)", () => {
    const f = FIXTURES.full!();
    expect(waitingOnOwner({ ledger: f.ledger, root: f.root, config: f.config, supervisor: f.supervisor }, NOW).map((e) => [e.key, e.kind])).toEqual([
      ["halted", "halted"],
      ["q:1", "question"],
      ["q:2", "question"],
      ["q:3", "question"],
      ["q:4", "approval"],
      ["merge:api", "merge"],
      ["merge:web", "merge"],
      ["t:T3", "blocked"],
      ["t:T5", "blocked"],
    ]);
  });

  it("lists proposed work for the terminal, which no other surface shows yet", () => {
    const f = FIXTURES.empty!();
    f.ledger.addTask({ id: "T31", title: "Cache the board", status: "inbox" });
    const entries = waitingOnOwner({ ledger: f.ledger }, NOW);
    expect(entries.map((e) => [e.key, e.kind, e.title])).toEqual([["p:T31", "proposal", "T31 Cache the board"]]);
    expect(waitingRows({ name: f.name, root: f.root, ledger: f.ledger, config: f.config, supervisor: f.supervisor }, NOW)).toEqual([]);
  });

  it("guard: neither surface reads open questions itself", () => {
    const src = path.join(__dirname, "..", "..", "src");
    for (const file of ["discord/waiting.ts", "dashboard-view.ts"]) {
      const code = readFileSync(path.join(src, file), "utf8");
      expect(code, `${file} reads open questions itself; read waitingOnOwner (src/owner/waiting.ts) instead`).not.toMatch(/listQuestions\(\s*["']open["']\s*\)/);
      expect(code, `${file} collects blocked tasks or merges itself`).not.toMatch(/tasksWithStatus\(|awaitingMerge\(/);
    }
  });

  it("guard: lists a finished stream only while merging it is the owner's move (each beside one that is)", () => {
    const root = tempRepo();
    // The ledger orders streams by creation time, then id. Give each a distinct time.
    let now = NOW;
    const ledger = testProject(root, undefined, { now: () => new Date(now++) }).ledger;
    const finished = (id: string, built = true) => {
      ledger.addStream({ id, display_name: id, lane: "feature" });
      ledger.addTask({ id: `${id}-1`, title: "Work", stream_id: id, status: "done" });
      if (built) noteBuilt(ledger, id, "1111111111111111111111111111111111111111", `${id}-1`);
    };
    finished("ready");
    // A spike never lands, so there is nothing to merge.
    finished("spike");
    ledger.setSetting("task.kind:spike-1", "spike");
    // Every task dropped: nothing in it to merge.
    ledger.addStream({ id: "dropped", display_name: "dropped", lane: "feature" });
    ledger.addTask({ id: "dropped-1", title: "Work", stream_id: "dropped", status: "dropped" });
    noteBuilt(ledger, "dropped", "1111111111111111111111111111111111111111", "dropped-1");
    // No commit whose checks passed (finished before v0.6.3 kept one): listed with why it can't merge and the moves that make one.
    finished("unbuilt", false);
    // ✅'d and landing, or held where the stream or Orchid has the next move: nothing for the owner.
    finished("approved");
    ledger.setSetting(`${LAND_APPROVED_PREFIX}approved`, "1111111111111111111111111111111111111111");
    finished("streamheld");
    ledger.setSetting(`${LAND_APPROVED_PREFIX}streamheld`, "1111111111111111111111111111111111111111");
    ledger.setSetting("land.held:streamheld", JSON.stringify({ who: "stream", text: "Tasks not done." }));
    // ✅'d and held on the owner: listed, with why, and the pin links the #alerts post.
    finished("ownerheld");
    ledger.setSetting(`${LAND_APPROVED_PREFIX}ownerheld`, "1111111111111111111111111111111111111111");
    ledger.setSetting("land.held:ownerheld", JSON.stringify({ who: "owner", text: "You are in the middle of a Git rebase. Finish or abort it; Orchid retries the merge on its next landing check while it runs." }));
    // ✅'d and held by the pre-merge review's correction, waiting in the inbox for the owner's decision: the owner's too.
    finished("premerge");
    ledger.setSetting(`${LAND_APPROVED_PREFIX}premerge`, "1111111111111111111111111111111111111111");
    ledger.setSetting("land.held:premerge", JSON.stringify({ who: "owner", text: "stream premerge waits for your decision on T9: a correction the blind review found before merge, waiting in the inbox." }));
    ledger.setSetting("merge-held:ownerheld", "m-alert");
    const entries = ownerWaiting({ ledger, root, config: DEFAULT_CONFIG }, now);
    expect(entries.map((e) => e.key)).toEqual(["merge:ready", "merge:unbuilt", "merge:ownerheld", "merge:premerge"]);
    const pin = waitingItems(entries, ledger, links, "inbox", "orch", "alerts").map((i) => `${i.action} (${i.where})`);
    expect(pin).toEqual([
      "Merge **ready**: waiting for its post (#orchestrator)",
      "**unbuilt** is not merged yet: Orchid has no record of a commit whose checks passed: make a task in it ready again (`orchid task update unbuilt-1 --status ready`) and a worker finishes it, or run its tests on the branch (`orchid run test --task unbuilt-1 -- <test command>` in its worktree). (#orchestrator)",
      "**ownerheld** is not merged yet: You are in the middle of a Git rebase. Finish or abort it; Orchid retries the merge on its next landing check while it runs. ([its alert](<https://discord.test/alerts/m-alert>))",
      "**premerge** is not merged yet: stream premerge waits for your decision on T9: a correction the blind review found before merge, waiting in the inbox. (#alerts)",
    ]);
  });

  it("links a blocked task's own post, never one that moved into a stream", () => {
    const root = tempRepo();
    const ledger = testProject(root).ledger;
    for (const id of ["T1", "T2"]) {
      ledger.addTask({ id, title: "Parser" });
      ledger.updateTask(id, { status: "blocked" });
      ledger.setSetting(`forum:${id}`, `th-${id}`);
    }
    ledger.setSetting("forum:T2:moved", "1");
    const where = waitingItems(ownerWaiting({ ledger, root, config: DEFAULT_CONFIG }, NOW), ledger, links, "inbox", "orch").map((i) => i.where);
    expect(where).toEqual(["[its post](<https://discord.test/th-T1/th-T1>)", "#orchestrator"]);
  });
});
