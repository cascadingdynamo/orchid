import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { listGoals } from "../../src/direction/goals.js";
import { getPiece, listPieces } from "../../src/direction/plan-pieces.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { git, tempRepo, testProject } from "../helpers.js";

/**
 * #97's Done when: adopt runs with fake answers and shows (1) no goal or task exists before the
 * owner answers, (2) a drafted goal the owner drops never becomes a milestone, and (3) there is no
 * code path that accepts a whole drafted roadmap at once.
 */

const AGENT = { ORCHID_ROLE: "orchestrator" };

async function orchid(cwd: string, argv: string[], gh: FakeIssueSource, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), issues: gh, echoRuns: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** What the ledger holds now, read through a project closed after the test. */
function state(repo: string) {
  const p = testProject(repo);
  const r = { goals: listGoals(p.ledger).map((g) => g.name), tasks: p.ledger.listTasks().map((t) => t.id), open: p.ledger.listQuestions("open"), pieces: listPieces(p.ledger) };
  p.close();
  return r;
}

function existingRepo(): { repo: string; gh: FakeIssueSource } {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "README.md"), "# Widgets\n\nWidgets turns gadgets into widgets.\n");
  writeFileSync(path.join(repo, "TODO.md"), "# TODO\n\n## Plugin system\n\n## Faster builds\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "widgets");
  git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
  const gh = new FakeIssueSource();
  gh.milestones.push({ number: 1, title: "Beta", state: "open" });
  return { repo, gh };
}

const tagOf = (q: { agent_id: string | null }) => q.agent_id ?? "";

describe("adopt plans from the owner's intent (#97 Done when)", () => {
  it("(1) adopt and apply create no goal or task; the owner is asked first, and their answers alone add none", async () => {
    const { repo, gh } = existingRepo();
    expect((await orchid(repo, ["adopt"], gh)).code).toBe(0);
    expect((await orchid(repo, ["adopt", "--apply"], gh)).code).toBe(0);
    let s = state(repo);
    expect(s.goals).toEqual([]);
    expect(s.tasks).toEqual([]);
    expect(s.open.map(tagOf)).toEqual(["intent:purpose", "intent:release", "intent:out-of-scope"]);
    // What the repo has is input, never a goal: the milestone and TODO sections are in the question.
    expect(s.open[1]!.text).toContain('Found in the repo: open milestones "Beta"; TODO.md sections "Plugin system", "Faster builds".');
    expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).not.toMatch(/^##/m);

    // The orchestrator's prompt and next add no task before the answers.
    expect((await orchid(repo, ["prompt"], gh)).out).toContain("Wait for the owner's answers");
    await orchid(repo, ["plan", "apply"], gh);
    expect(state(repo).goals).toEqual([]);

    // The owner answers (fake answers through the CLI, as the owner).
    for (const [id, answer] of [[1, "Turn gadgets into widgets anyone can script."], [2, "Beta: a faster build and a plugin system"], [3, "A GUI editor"]] as const) {
      expect((await orchid(repo, ["question", "answer", String(id), answer], gh)).code).toBe(0);
    }
    expect((await orchid(repo, ["plan", "apply"], gh)).out.split("\n")).toHaveLength(3);
    s = state(repo);
    expect(s.goals).toEqual([]);
    expect(s.tasks).toEqual([]);
    expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).toMatch(/\*\*Purpose:\*\* Turn gadgets into widgets anyone can script\.[\s\S]*\*\*Out of scope:\*\* A GUI editor/);
  });

  it("(2) a goal the owner drops never becomes a milestone, nor do its tasks become work; one they accept does", async () => {
    const { repo, gh } = existingRepo();
    await orchid(repo, ["adopt"], gh);
    await orchid(repo, ["adopt", "--apply"], gh);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "acme/widgets" } }));
    for (const id of [1, 2, 3]) await orchid(repo, ["question", "answer", String(id), id === 1 ? "Widgets anyone can script." : id === 2 ? "Faster builds and plugins" : "Nothing yet"], gh);
    await orchid(repo, ["plan", "apply"], gh);

    // The orchestrator drafts the plan from the answers.
    const serves = ["--serves-purpose", "scripts need quick feedback"];
    expect((await orchid(repo, ["plan", "propose-goal", "Faster builds", ...serves], gh, AGENT)).code).toBe(0);
    expect((await orchid(repo, ["plan", "propose-goal", "Plugins", ...serves], gh, AGENT)).code).toBe(0);
    await orchid(repo, ["plan", "propose-task", "B1", "Cache dependencies", "--goal", "Faster builds"], gh, AGENT);
    await orchid(repo, ["plan", "propose-task", "P1", "Plugin loader", "--goal", "Plugins"], gh, AGENT);
    // Drafts asked but unanswered: still nothing.
    expect(state(repo)).toMatchObject({ goals: [], tasks: [] });

    const asked = state(repo).pieces;
    await orchid(repo, ["question", "answer", String(asked.find((p) => p.name === "Faster builds")!.question), "Accept"], gh);
    await orchid(repo, ["question", "answer", String(asked.find((p) => p.name === "Plugins")!.question), "Drop"], gh);
    await orchid(repo, ["plan", "apply"], gh);
    const b1 = state(repo).pieces.find((p) => p.task === "B1")!;
    await orchid(repo, ["question", "answer", String(b1.question), "Accept"], gh);
    await orchid(repo, ["plan", "apply"], gh);

    const s = state(repo);
    expect(s.goals).toEqual(["Faster builds"]);
    expect(s.tasks).toEqual(["B1"]);
    expect(s.pieces.find((p) => p.task === "P1")!.status).toBe("dropped");
    expect(s.open.map(tagOf)).toEqual([]);

    await orchid(repo, ["issues", "sync"], gh);
    const titles = gh.milestones.map((m) => m.title);
    expect(titles).toContain("Faster builds");
    expect(titles).not.toContain("Plugins");
    expect([...gh.issues.values()].map((i) => i.title)).not.toContain("Epic: Plugins");
  });

  it("(3) no code path accepts a whole drafted roadmap at once", async () => {
    // a) Adopt drafts no phase to copy, so --apply has nothing to accept wholesale.
    const { repo, gh } = existingRepo();
    await orchid(repo, ["adopt"], gh);
    expect(readFileSync(path.join(repo, ".orchid", "adopt", "ROADMAP.md"), "utf8")).not.toMatch(/^##/m);

    // b) Each piece question names one piece; answering it settles that piece and no other.
    await orchid(repo, ["plan", "propose-goal", "A"], gh, AGENT);
    await orchid(repo, ["plan", "propose-goal", "B"], gh, AGENT);
    const before = state(repo).pieces;
    expect(before.map((p) => p.question)).toHaveLength(new Set(before.map((p) => p.question)).size);
    await orchid(repo, ["question", "answer", String(before[0]!.question), "Accept"], gh);
    await orchid(repo, ["plan", "apply"], gh);
    const p = testProject(repo);
    expect(getPiece(p.ledger, "goal/a")!.status).toBe("accepted");
    expect(getPiece(p.ledger, "goal/b")!.status).toBe("asked");
    p.close();

    // c) The only places that set a goal are the owner's own `orchid goal set` and accepting one
    // piece; no command or answer reads "accept all".
    const src = path.join(__dirname, "..", "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const n of readdirSync(dir)) {
        const full = path.join(dir, n);
        if (statSync(full).isDirectory()) walk(full);
        else if (n.endsWith(".ts")) files.push(full);
      }
    };
    walk(src);
    const rel = (f: string) => path.relative(src, f).split(path.sep).join("/");
    const setsGoal = files.filter((f) => /\bsetGoal\(/.test(readFileSync(f, "utf8"))).map(rel).sort();
    expect(setsGoal).toEqual(["cli/direction.ts", "direction/goals.ts", "direction/plan-pieces.ts"]);
    const pieces = readFileSync(path.join(src, "direction", "plan-pieces.ts"), "utf8");
    expect(pieces.match(/\bsetGoal\(/g)).toHaveLength(1); // in accept(), one piece at a time
    expect(files.filter((f) => /accept[ -]?all/i.test(readFileSync(f, "utf8"))).map(rel)).toEqual([]);
  });
});
