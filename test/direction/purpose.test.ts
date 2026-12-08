import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { findPurpose, getPurpose, statedPurpose, withPurposeSection } from "../../src/direction/purpose.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempRepo } from "../helpers.js";

const AGENT = { ORCHID_ROLE: "orchestrator" };
const SENTENCE = "Make a video editor app anyone can script.";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));

function repoWithRoadmap() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## M3\n\n### Parser\n\nParse it.\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "roadmap");
  return repo;
}

describe("the purpose", () => {
  it("only the owner sets it; an agent's attempt becomes a question with a button and a recommendation", async () => {
    const repo = repoWithRoadmap();
    const asked = await orchid(repo, ["purpose", "set", SENTENCE, "--test", "Does it make scripting easier?"], AGENT);
    expect(asked.out).toMatch(/Only the owner sets the purpose\. Asked them \(question #\d+\)/);
    let l = ledgerOf(repo);
    expect(getPurpose(l)).toBeUndefined();
    const q = l.listQuestions("open")[0]!;
    expect(q).toMatchObject({ kind: "action", action: ["purpose", "set", SENTENCE, "--test", "Does it make scripting easier?"], subject: "purpose" });
    expect(q).toMatchObject({ recommended: "Run" });
    expect(q.recommend_why).toBeTruthy();
    l.close();
    expect(readFileSync(path.join(repo, "ROADMAP.md"), "utf8")).not.toContain("Purpose");

    // The owner (or the button, which runs as the owner) sets it, in the ledger and in ROADMAP.md.
    expect((await orchid(repo, q.action!)).out).toMatch(/^Set the purpose; ROADMAP\.md has it at the top/);
    l = ledgerOf(repo);
    expect(getPurpose(l)).toMatchObject({ sentence: SENTENCE, test: "Does it make scripting easier?", set_by: "owner" });
    expect(l.listEvents({ kind: "purpose.set" }).at(-1)!.actor).toBe("owner");
    l.close();
    const roadmap = readFileSync(path.join(repo, "ROADMAP.md"), "utf8");
    expect(roadmap.split("\n").slice(0, 6).join("\n")).toBe(
      ["# Roadmap", "", "<!-- orchid:purpose (set with orchid purpose set; Orchid keeps this section) -->", `**Purpose:** ${SENTENCE}`, "", "**Test:** Does it make scripting easier?"].join("\n"),
    );
    expect(roadmap).toContain("## M3\n\n### Parser");
    // Changing it replaces the section, never adds a second.
    await orchid(repo, ["purpose", "set", "Make a video editor app for everyone."]);
    const again = readFileSync(path.join(repo, "ROADMAP.md"), "utf8");
    expect(again.match(/orchid:purpose \(/g)).toHaveLength(1);
    expect(again).toContain("**Purpose:** Make a video editor app for everyone.");
    expect(again).not.toContain("**Test:**");
  });

  it("asks every release goal how it serves the purpose, and shows the chain in the roadmap view", async () => {
    const repo = repoWithRoadmap();
    await orchid(repo, ["purpose", "set", SENTENCE]);
    expect((await orchid(repo, ["goal", "set", "M3"])).err).toMatch(/Say how M3 serves the purpose \("Make a video editor app anyone can script"\): --serves-purpose/);
    // Orchid proposes the next goal as a question; the button carries how it serves the purpose.
    await orchid(repo, ["goal", "set", "M4", "--serves-purpose", "exports make scripts useful"], AGENT);
    let l = ledgerOf(repo);
    expect(l.listQuestions("open")[0]).toMatchObject({ action: ["goal", "set", "M4", "--serves-purpose", "exports make scripts useful"] });
    expect(l.listQuestions("open")[0]!.text).toMatch(/It serves the purpose by: exports make scripts useful\. Work that serves it/);
    l.close();
    await orchid(repo, ["goal", "set", "M3", "--serves-purpose", "scripts need a parser"]);
    await orchid(repo, ["task", "add", "P1", "Parser", "--ref", "Parser"], { ORCHID_ROLE: "orchestrator" });
    await orchid(repo, ["task", "add", "P2", "Parser docs", "--ref", "Parser"], AGENT);
    await orchid(repo, ["task", "add", "H1", "Harden the loader"], AGENT);
    l = ledgerOf(repo);
    l.addStream({ id: "parser", status: "merged" });
    l.addStream({ id: "docs" });
    l.updateTask("P1", { status: "done", stream_id: "parser" });
    l.updateTask("P2", { status: "done", stream_id: "docs" });
    l.addTask({ id: "P3", title: "Parser errors", milestone: "M3" });
    l.close();

    const view = (await orchid(repo, ["roadmap"])).out;
    expect(view).toBe(
      [
        `Purpose: ${SENTENCE} (set by owner, ${new Date().toISOString().slice(0, 10)})`,
        "",
        "Release goals:",
        "- M3 · 1 built, 1 landed of 3",
        "  Serves the purpose: scripts need a parser",
        "",
        "Next release, waiting for you to promote: 1",
        "- H1: Harden the loader",
        "",
        "Precision of Orchid-found work: 🎯 100% (1 fixed, 0 dropped)",
      ].join("\n"),
    );
    expect((await orchid(repo, ["goal", "list"])).out.split("\n")[0]).toBe(`Purpose: ${SENTENCE}`);
    // Rendering ROADMAP.md from the ledger keeps the purpose at the top.
    expect((await orchid(repo, ["roadmap", "render"])).out).toContain(`**Purpose:** ${SENTENCE}`);
  });
});

describe("a purpose an existing repo states", () => {
  it("finds a Purpose heading or line in the roadmap, README or docs", () => {
    expect(statedPurpose("# App\n\n## Purpose\n\nA video editor app anyone can script. It runs anywhere.\n\n## Install\n")).toBe("A video editor app anyone can script.");
    expect(statedPurpose("Intro.\n\n**Purpose:** Help my-app users ship faster.\n")).toBe("Help my-app users ship faster.");
    expect(statedPurpose("# App\n\nNo stated aim here.\n")).toBeUndefined();
    const repo = tempRepo();
    mkdirSync(path.join(repo, "docs", "vision"), { recursive: true });
    writeFileSync(path.join(repo, "docs", "vision", "why.md"), "# Why\n\nPurpose: a video editor app anyone can script.\n");
    expect(findPurpose(repo)).toEqual({ sentence: "a video editor app anyone can script.", file: "docs/vision/why.md" });
    expect(withPurposeSection("Body only.\n", { sentence: "X.", test: null, set_by: "owner", set_at: "" }).startsWith("<!-- orchid:purpose")).toBe(true);
  });

  it("orchid adopt offers it as the recommended answer to the purpose question, and never sets it (#97)", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "README.md"), "# my-app\n\nA tool.\n\n## Purpose\n\nMake a video editor app anyone can script.\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "readme");
    const r = await orchid(repo, ["adopt"]);
    expect(r.out).toMatch(/Asked you 3 questions \(#1, #2, #3\): the purpose, what the next release should do, and what is out of scope\./);
    const l = ledgerOf(repo);
    expect(getPurpose(l)).toBeUndefined();
    const q = l.listQuestions("open")[0]!;
    expect(q).toMatchObject({ kind: "text", agent_id: "intent:purpose", recommended: "Make a video editor app anyone can script." });
    expect(q.recommend_why).toBe("README.md already says so; take it if it still holds.");
    l.close();
    // Run again: the same decisions, still three questions.
    await orchid(repo, ["adopt"]);
    const l2 = ledgerOf(repo);
    expect(l2.listQuestions("open")).toHaveLength(3);
    l2.close();
  });
});
