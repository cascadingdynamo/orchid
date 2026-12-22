import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import type { SupervisorLike } from "../../src/dashboard-view.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { SETTING_MERGE_POST, SETTING_REMINDED } from "../../src/discord/waiting.js";
import { noteBuilt } from "../../src/streams/local-land.js";
import { tempRepo, testProject } from "../helpers.js";

/**
 * Fixture ledgers for "Waiting on you" (#544 slice 2, design §2.4): the same ledger read by the
 * Discord pin and the dashboard, with every kind each lists and every rule that decides a row.
 * Times are fixed, so what each surface prints can be compared byte for byte.
 */

export const NOW = Date.parse("2026-12-07T12:00:00Z");

export interface Fixture {
  name: string;
  ledger: Ledger;
  root: string;
  config: OrchidConfig;
  supervisor?: SupervisorLike;
}

const sup = (state = "running", haltReason?: string): SupervisorLike => ({ state, haltReason, status: () => ({ context: null, limit: null }) });

/** Pin every row's times, so minutes and Discord's relative stamps never depend on the clock. */
function fixTimes(ledger: Ledger): void {
  const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
  const qs = ledger.db.prepare("SELECT id FROM questions ORDER BY id").all() as { id: number }[];
  qs.forEach((q, i) => ledger.db.prepare("UPDATE questions SET created_at = ? WHERE id = ?").run(at(90 - i * 10), q.id));
  const ts = ledger.db.prepare("SELECT id FROM tasks ORDER BY id").all() as { id: string }[];
  ts.forEach((t, i) => ledger.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(at(200 - i * 7), t.id));
  const ss = ledger.db.prepare("SELECT id FROM streams ORDER BY id").all() as { id: string }[];
  ss.forEach((s, i) => ledger.db.prepare("UPDATE streams SET updated_at = ?1, created_at = ?1 WHERE id = ?2").run(at(45 - i * 5), s.id));
}

/** Every kind and rule: questions of each kind, a reminded one, a task's own question, merges with and without a post, blocked tasks in and out of a stream, a halt. */
function full(): Fixture {
  const root = tempRepo();
  const ledger = testProject(root).ledger;
  ledger.addStream({ id: "web", display_name: "Web", lane: "feature" });
  ledger.addStream({ id: "api", display_name: "API", lane: "fix" });
  ledger.addStream({ id: "docs", display_name: "Docs", lane: "docs" });
  ledger.addTask({ id: "W1", title: "Page", stream_id: "web", status: "done" });
  ledger.addTask({ id: "A1", title: "Endpoint", stream_id: "api", status: "done" });
  // Each finished where its checks passed, so there is a commit for the owner to merge.
  noteBuilt(ledger, "web", "1111111111111111111111111111111111111111", "W1");
  noteBuilt(ledger, "api", "2222222222222222222222222222222222222222", "A1");
  ledger.addTask({ id: "T3", title: "Tag check fails on macOS", severity: "critical", stream_id: "docs" });
  ledger.updateTask("T3", { status: "blocked" });
  ledger.addTask({ id: "T4", title: "Parser", status: "blocked" });
  // Asked while T5 was proposed (a promote is refused for a task past the inbox), then blocked.
  ledger.addTask({ id: "T5", title: "Lexer", status: "inbox" });
  ledger.askQuestion({ text: "Tag v0.1.0 now?\nMore detail.", recommend: "approve", why: "CI is green." });
  ledger.askQuestion({ text: "T4 failed 3 times. What next?", agent_id: "heal:T4", subject: "heal:T4", options: ["Re-plan the task", "Drop it"], recommend: "Re-plan the task", why: "Test reason." });
  const text = ledger.askQuestion({ text: "Which name should the new command have? It is a longer question than the pin shows on one line, so it is cut.", kind: "text", unblocks: "the CLI help", recommend: "orchid run", why: "Short." });
  ledger.askQuestion({ text: "Run the archive now?", kind: "action", run: "task promote T5", recommend: "run", why: "Nothing else waits." });
  ledger.updateTask("T5", { status: "blocked" });
  ledger.setSetting(SETTING_REMINDED(text.id), "1");
  // Web's post is one to react ✅ to; API has none yet. Docs has a thread, where its blocked task is discussed.
  ledger.setSetting(SETTING_MERGE_POST("web"), "m-web");
  ledger.setSetting("react:m-web", JSON.stringify({ action: "merge", stream: "web", sha: "abc1234", emoji: "✅" }));
  ledger.setSetting("forum:stream:docs", "th-docs");
  fixTimes(ledger);
  return { name: "full", ledger, root, config: DEFAULT_CONFIG, supervisor: sup("halted", "Claude Code has no sandbox here.\nFix it.") };
}

/** The same ledger where Orchid lands streams itself: no merge rows on the dashboard. */
function landsItself(): Fixture {
  const f = full();
  return { ...f, name: "landsItself", config: { ...DEFAULT_CONFIG, merge: { ...DEFAULT_CONFIG.merge, requirePr: true } }, supervisor: sup() };
}

/** Nothing waits. */
function empty(): Fixture {
  const root = tempRepo();
  return { name: "empty", ledger: testProject(root).ledger, root, config: DEFAULT_CONFIG, supervisor: sup() };
}

export const FIXTURES: Record<string, () => Fixture> = { full, landsItself, empty };
