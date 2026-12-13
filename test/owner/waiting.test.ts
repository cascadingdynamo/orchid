import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { waitingRows } from "../../src/dashboard-view.js";
import { Links } from "../../src/discord/links.js";
import { waitingItems, waitingText } from "../../src/discord/waiting.js";
import { ownerWaiting } from "../../src/owner/snapshot.js";
import { waitingOnOwner } from "../../src/owner/waiting.js";
import { FIXTURES, NOW } from "./fixtures.js";

/**
 * "Waiting on you" has one source (#544 slice 2, design §2.4; #317 class 5): Discord's pin and the
 * dashboard's rows are both made from waitingOnOwner, each in its own order (review L1).
 *
 * waiting.golden.json is what both print on these fixture ledgers. The rows are what the dashboard
 * printed before they shared the source (main at 908f9d75), byte for byte. The pin lists every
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
});
