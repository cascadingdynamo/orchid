import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { setGoal } from "../../src/direction/goals.js";
import { applyIntent, askIntent, askIntentOnce, foundInRepo, getIntent, intentTag } from "../../src/direction/intent.js";
import { getPurpose } from "../../src/direction/purpose.js";
import { tempDir, testLedger } from "../helpers.js";

function project() {
  const root = tempDir();
  const ledger = testLedger(path.join(root, "orchid.db"));
  return { root, ledger, roadmap: path.join(root, "ROADMAP.md") };
}

const byTag = (ledger: ReturnType<typeof project>["ledger"], tag: string) => ledger.listQuestions().find((q) => q.agent_id === tag)!;

describe("the owner's intent (#97)", () => {
  it("asks the purpose, the next release and what is out of scope, offering what the repo says as recommendations", () => {
    const { root, ledger } = project();
    writeFileSync(path.join(root, "README.md"), "# Widgets\n\nPurpose: Make widgets anyone can script.\n");
    writeFileSync(path.join(root, "ROADMAP.md"), "# Roadmap\n\n## Parser\n\nParse.\n\n## Export (done)\n\nDone.\n");
    writeFileSync(path.join(root, "TODO.md"), "# TODO\n\n## Faster builds\n");
    const found = foundInRepo(root, { milestones: ["v2"] });
    expect(found.headings).toEqual([
      { file: "ROADMAP.md", heading: "Parser" },
      { file: "TODO.md", heading: "Faster builds" },
    ]);
    const r = askIntent(ledger, "Widgets", found);
    expect(r.asked.map((q) => q.agent_id)).toEqual(["intent:purpose", "intent:release", "intent:out-of-scope"]);
    expect(r.asked.every((q) => q.kind === "text")).toBe(true);
    expect(r.asked[0]).toMatchObject({ recommended: "Make widgets anyone can script.", recommend_why: "README.md already says so; take it if it still holds." });
    expect(r.asked[1]!.text).toContain('Found in the repo: open milestones "v2"; ROADMAP.md sections "Parser"; TODO.md sections "Faster builds".');
    expect(r.asked[1]).toMatchObject({ recommended: "v2", recommend_why: "It is the first open milestone." });
    expect(r.asked[2]).toMatchObject({ recommended: "Nothing yet" });
    // Nothing is set by asking: no purpose, no goal, no task.
    expect(getPurpose(ledger)).toBeUndefined();
    expect(ledger.listTasks()).toEqual([]);
    // Asking again adds nothing.
    expect(askIntent(ledger, "Widgets", found).asked).toEqual([]);
    expect(ledger.listQuestions()).toHaveLength(3);
  });

  it("skips a project that already has release goals, and the purpose question when one is set", () => {
    const { root, ledger } = project();
    setGoal(ledger, "M1", {}, { owner: true, actor: "owner" });
    expect(askIntent(ledger, "X", foundInRepo(root))).toEqual({ asked: [], skipped: "the project already has release goals" });
    const other = project();
    other.ledger.setSetting("purpose", JSON.stringify({ sentence: "Be useful.", test: null, set_by: "owner", set_at: "2026-12-01T00:00:00Z" }));
    expect(askIntent(other.ledger, "X", foundInRepo(other.root)).asked.map((q) => q.agent_id)).toEqual(["intent:release", "intent:out-of-scope"]);
  });

  it("asks a goal-less project with open roadmap sections once, as setup would, and never again (#211)", () => {
    const { root, ledger } = project();
    writeFileSync(path.join(root, "ROADMAP.md"), "# Roadmap\n\n## Parser\n\nParse.\n");
    const r = askIntentOnce(ledger, "Widgets", foundInRepo(root));
    expect(r.asked.map((q) => q.agent_id)).toEqual(["intent:purpose", "intent:release", "intent:out-of-scope"]);
    expect(r.asked[1]!.text).toContain('ROADMAP.md sections "Parser"');
    // Once: even after the owner cancels the questions, the daemon does not ask again.
    for (const q of r.asked) ledger.cancelQuestion(q.id);
    expect(askIntentOnce(ledger, "Widgets", foundInRepo(root))).toMatchObject({ asked: [] });
    expect(ledger.listQuestions()).toHaveLength(3);
  });

  it("does not ask once for a project with goals, one setup already asked, or one with no open roadmap section (#211)", () => {
    const withGoal = project();
    writeFileSync(path.join(withGoal.root, "ROADMAP.md"), "# Roadmap\n\n## Parser\n");
    setGoal(withGoal.ledger, "M1", {}, { owner: true, actor: "owner" });
    expect(askIntentOnce(withGoal.ledger, "X", foundInRepo(withGoal.root)).asked).toEqual([]);

    const asked = project();
    writeFileSync(path.join(asked.root, "ROADMAP.md"), "# Roadmap\n\n## Parser\n");
    for (const q of askIntent(asked.ledger, "X", foundInRepo(asked.root)).asked) asked.ledger.cancelQuestion(q.id);
    expect(askIntentOnce(asked.ledger, "X", foundInRepo(asked.root)).asked).toEqual([]);
    expect(asked.ledger.listQuestions()).toHaveLength(3);

    const done = project();
    writeFileSync(path.join(done.root, "ROADMAP.md"), "# Roadmap\n\n## Parser ✅\n");
    expect(askIntentOnce(done.ledger, "X", foundInRepo(done.root)).asked).toEqual([]);
    // A roadmap that gains an open section later is asked then.
    writeFileSync(path.join(done.root, "ROADMAP.md"), "# Roadmap\n\n## Parser ✅\n\n## Export\n");
    expect(askIntentOnce(done.ledger, "X", foundInRepo(done.root)).asked).toHaveLength(3);
  });

  it("applies only the owner's answers: the purpose is set, the release kept, and out of scope written under the purpose", () => {
    const { root, ledger, roadmap } = project();
    writeFileSync(roadmap, "# Roadmap\n\nSome intro.\n");
    askIntent(ledger, "Widgets", foundInRepo(root));
    expect(applyIntent(ledger, roadmap, "approvals")).toEqual([]);
    // An answer that is not the owner's (written straight into the ledger) is no answer.
    ledger.db.prepare("UPDATE questions SET status = 'answered', answer = 'Ship it all', answered_by = 'worker' WHERE id = ?").run(byTag(ledger, intentTag("release")).id);
    expect(applyIntent(ledger, roadmap, "approvals")).toEqual([]);
    const purpose = byTag(ledger, intentTag("purpose"));
    ledger.answerQuestion(purpose.id, "Make widgets scriptable.", OWNER);
    ledger.answerQuestion(byTag(ledger, intentTag("out-of-scope")).id, "A GUI editor", OWNER);
    const applied = applyIntent(ledger, roadmap, "approvals");
    expect(applied.map((a) => a.kind)).toEqual(["purpose", "out-of-scope"]);
    expect(getPurpose(ledger)).toMatchObject({ sentence: "Make widgets scriptable.", set_by: "approvals" });
    expect(getIntent(ledger, "out-of-scope")).toMatchObject({ text: "A GUI editor" });
    const text = readFileSync(roadmap, "utf8");
    expect(text.indexOf("**Purpose:** Make widgets scriptable.")).toBeLessThan(text.indexOf("**Out of scope:** A GUI editor"));
    expect(text).toContain("Some intro.");
    // Applied once.
    expect(applyIntent(ledger, roadmap, "approvals")).toEqual([]);
  });

  it("writes nothing to ROADMAP.md when nothing is out of scope", () => {
    const { root, ledger, roadmap } = project();
    writeFileSync(roadmap, "# Roadmap\n");
    askIntent(ledger, "Widgets", foundInRepo(root));
    ledger.answerQuestion(byTag(ledger, intentTag("out-of-scope")).id, "Nothing yet", OWNER);
    expect(applyIntent(ledger, roadmap, "approvals").map((a) => a.kind)).toEqual(["out-of-scope"]);
    expect(readFileSync(roadmap, "utf8")).toBe("# Roadmap\n");
  });
});
