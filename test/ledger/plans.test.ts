import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { checkMove, checkPlan, HIGH_RISK_MEANS, PLAN_TEMPLATE } from "../../src/ledger/gates.js";
import { draftPlanText } from "../../src/ledger/plans.js";
import { mkdirSync } from "node:fs";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { tempDir, testEnv } from "../helpers.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { roadmapGaps, roadmapPhase, roadmapSection } from "../../src/ledger/plans.js";
import { git, tempRepo } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const ROADMAP = `# Sandbox roadmap

## Math

### M1: sum

Add \`src/math/sum.js\` exporting sum(a, b).

- Done when: \`node --test\` passes with a test for sum.

### M2: product

Add product.

## Text
`;

async function repoWith(enforcement: string) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement, maxStreams: 1, lanes: { fix: { min: 0 }, feature: { min: 0 } } }));
  writeFileSync(path.join(repo, "ROADMAP.md"), ROADMAP);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "roadmap");
  await goals(repo);
  return repo;
}

/** The owner makes the roadmap's phases release goals, so roadmap work agents add starts planned. */
async function goals(repo: string) {
  for (const phase of ["Math", "Text"]) await orchid(repo, ["goal", "set", phase]);
}

const ORCH = { ORCHID_ROLE: "orchestrator" };

describe("draft plans for roadmap tasks", () => {
  it("finds the roadmap section a task refers to", () => {
    expect(roadmapSection(ROADMAP, "M1: sum")).toContain("src/math/sum.js");
    expect(roadmapSection(ROADMAP, "M1")).not.toContain("product");
    expect(roadmapSection(ROADMAP, "Math")).toContain("product");
    expect(roadmapSection(ROADMAP, "Nope")).toBeUndefined();
  });

  it("drafts the plan when a roadmap task is added, and next asks for it to be checked", async () => {
    const repo = await repoWith("block");
    await orchid(repo, ["task", "add", "M1", "Add sum.js", "--ref", "M1: sum"], ORCH);
    const file = path.join(repo, ".orchid", "plans", "M1.md");
    const draft = readFileSync(file, "utf8");
    expect(draft).toMatch(/^<!-- draft:/);
    expect(draft).toContain("Add `src/math/sum.js` exporting sum(a, b).");
    expect(draft).toContain("- Done when: `node --test` passes with a test for sum.");
    expect(draft).toContain("- src/math/sum.js");
    expect(checkPlan(draft).risk).toBe("medium");

    const next = await orchid(repo, ["next"], ORCH);
    expect(next.out).toContain("Plan M1: Add sum.js.");
    expect(next.out).toContain(`Its plan: ${file}`);
    expect(next.out).toContain("Done when");
    expect(next.out).toContain("task ready M1");
    const help = await orchid(repo, ["task", "ready", "--help"]);
    expect(help.out).toMatch(/Done\s+when/);

    // Block mode: the draft line must go first.
    expect((await orchid(repo, ["task", "ready", "M1"], ORCH)).err).toMatch(/a check of Orchid's draft/);
    writeFileSync(file, draft.split("\n").slice(1).join("\n"));
    // The draft has no Redo-better section, which is optional: redo_better is off by default (#140).
    expect((await orchid(repo, ["task", "ready", "M1"], ORCH)).out).toBe("M1: ready");
    expect((await orchid(repo, ["next"], ORCH)).out).toMatch(/^Open a feature stream for M1/);
  });

  it("lets a draft through in warn mode once the agent gives a reason, logged", async () => {
    const repo = await repoWith("warn");
    await orchid(repo, ["task", "add", "M2", "Add product.js", "--ref", "M2: product"], ORCH);
    const held = await orchid(repo, ["task", "ready", "M2"], ORCH);
    expect(held.err).toMatch(/\[plan\].*a check of Orchid's draft.*warn ack W\w{6}/s);
    expect((await orchid(repo, ["task", "ready", "M2", "--reason", "the roadmap section is the plan"], ORCH)).out).toBe("M2: ready");
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listEvents({ kind: "gate.would_block" }).length).toBe(2);
    expect(l.listEvents({ kind: "warning.overridden" }).map((e) => e.payload.reason)).toEqual(["the roadmap section is the plan"]);
    expect(l.listEvents({ kind: "plan.drafted" }).length).toBe(1);
    l.close();
  });

  it("frees a stream's slot once all its tasks are done, before it is merged", async () => {
    const repo = await repoWith("off");
    await orchid(repo, ["task", "add", "A", "First"]);
    await orchid(repo, ["task", "add", "B", "Second"]);
    await orchid(repo, ["stream", "open", "first", "--task", "A"]);
    expect((await orchid(repo, ["next"])).out).toMatch(/^Continue stream first/);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "A", "--status", "running"]);
    expect((await orchid(repo, ["next"])).out).toMatch(/1 of 1 stream slots in use/);
    await orchid(repo, ["agent", "update", "worker-1", "--status", "done"]);
    await orchid(repo, ["task", "done", "A"]);
    expect((await orchid(repo, ["next"])).out).toMatch(/^Open a feature stream for B/);
    const list = await orchid(repo, ["stream", "list"]);
    expect(list.out).toContain("Stream slots: 0 of 1.");
    expect(list.out).toContain("first  open (built, waiting to merge; holds no slot)");
  });

  it("tells the orchestrator to add the roadmap's sections when no task covers them, instead of 'the roadmap may be done'", async () => {
    const repo = await repoWith("warn");
    // A pre-seeded task without a roadmap ref, like round 3's drill task.
    await orchid(repo, ["task", "add", "DR", "Drill", "--status", "done"]);
    let next = await orchid(repo, ["next"], ORCH);
    expect(next.out).toContain("Add the roadmap's tasks first.");
    expect(next.out).toContain("- M1: sum\n- M2: product\n- Text");
    await orchid(repo, ["task", "add", "M1", "Add sum.js", "--ref", "M1: sum", "--status", "done"]);
    await orchid(repo, ["task", "add", "M2", "Add product.js", "--ref", "M2", "--status", "done"]);
    await orchid(repo, ["task", "add", "T", "Text", "--ref", "Text", "--status", "done"]);
    next = await orchid(repo, ["next"], ORCH);
    // Every section has a task and all are done: now it may be.
    expect(next.out).toMatch(/^Nothing to start: Every task is done\. The roadmap may be done\./);
  });

  it("matches headings with backticks and emphasis to references typed either way", () => {
    const plan = "## Stage 1\n\n### Task 9: Kit look page, then `InlineNumber` upgrade\nBody.\n\n### Task 10: `Scrubber` kit part\nMore.\n";
    const refs = ["Task 9: Kit look page, then `InlineNumber` upgrade", "task 10: scrubber kit part"];
    expect(roadmapGaps(plan, refs.map((r) => ({ roadmap_ref: r, title: "x" })))).toEqual([]);
    expect(roadmapSection(plan, refs[0]!)).toBe("Body.");
    expect(roadmapSection(plan, refs[1]!)).toBe("More.");
    expect(roadmapPhase(plan, "Task 9: Kit look page, then `InlineNumber`")).toBe("Stage 1");
  });

  it("counts only the headings roadmapTasks names in a plan-shaped roadmap", () => {
    const plan = "# Plan\n\n## How this plan runs\nprose\n\n## Stage 1\n\n### Task 1: Seam (#113)\nx\n\n### Task 2: Helpers\ny\n\n## Redo-better candidates\nz\n";
    expect(roadmapGaps(plan, [])).toEqual(["How this plan runs", "Task 1: Seam (#113)", "Task 2: Helpers", "Redo-better candidates"]);
    expect(roadmapGaps(plan, [{ roadmap_ref: "Task 1:", title: "Seam" }], "^Task \\d+:")).toEqual(["Task 2: Helpers"]);
  });

  it("keeps Done when and Acceptance criteria with the task that owns them", () => {
    expect(roadmapGaps("## Phase\n### Parser\n#### Done when\n- read files\n### Writer\n#### Acceptance criteria\n- save files", [])).toEqual(["Parser", "Writer"]);
  });

  it("lists the roadmap sections without a task in every orchestrator prompt until they are added", async () => {
    const repo = await repoWith("warn");
    let prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toContain("## Roadmap sections without a task");
    expect(prompt).toContain("- M1: sum\n- M2: product\n- Text");
    await orchid(repo, ["task", "add", "M1", "Add sum.js", "--ref", "M1: sum"], ORCH);
    await orchid(repo, ["task", "add", "M2", "Add product.js", "--ref", "M2"], ORCH);
    await orchid(repo, ["task", "add", "T", "Text", "--ref", "Text"], ORCH);
    prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).not.toContain("## Roadmap sections without a task");
  });

  it("gives an idle stream the ready tasks whose plans name files in its area", async () => {
    const repo = await repoWith("off");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement: "off", maxStreams: 3, lanes: { fix: { min: 0 }, feature: { min: 0 } } }));
    await orchid(repo, ["task", "add", "M1", "Sum", "--status", "done"]);
    // Opened for the area with no task yet: it takes work there (a finished stream would not).
    await orchid(repo, ["stream", "open", "math", "--owns", "src/math/"]);
    await orchid(repo, ["task", "add", "M2", "Product", "--ref", "M2: product"], ORCH);
    const plan = path.join(repo, ".orchid", "plans", "M2.md");
    writeFileSync(plan, "# M2\n\n## Scope\nx\n\n## Done when\n- the requested module exports the function\n\n## Risk\nlow\n\n## Test plan\nnode --test\n\n## Files\n- `src/math/product.js`\n");
    await orchid(repo, ["task", "ready", "M2"], ORCH);
    const next = await orchid(repo, ["next"], ORCH);
    expect(next.out).toContain("M2 is in stream math's area (src/math/), so Orchid moved it there.");
    expect(next.out).toContain("Continue stream math with M2: Product.");
  });

  it("names new streams by folder, and starts a new stream rather than adding work to a finished one", async () => {
    const repo = await repoWith("off");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement: "off", maxStreams: 3, lanes: { fix: { min: 0 }, feature: { min: 0 } } }));
    const plan = (id: string, file: string) =>
      writeFileSync(path.join(repo, ".orchid", "plans", `${id}.md`), `# ${id}\n\n## Scope\nx\n\n## Done when\n- the requested module exports the function\n\n## Risk\nlow\n\n## Test plan\nnode --test\n\n## Files\n- \`${file}\`\n`);
    await orchid(repo, ["task", "add", "M1", "Add sum of an array of numbers", "--ref", "M1"], ORCH);
    plan("M1", "src/math/sum.js");
    await orchid(repo, ["task", "ready", "M1"], ORCH);
    // Round 4: the stream was named from the title ("inbox-check-add"); now from the plan's folder.
    expect((await orchid(repo, ["next"], ORCH)).out).toContain("orchid stream open math");
    await orchid(repo, ["stream", "open", "math", "--task", "M1"]);
    await orchid(repo, ["task", "update", "M1", "--status", "done", "--force"]);
    await orchid(repo, ["task", "add", "M2", "Add multiply", "--ref", "M2"], ORCH);
    plan("M2", "src/math/multiply.js");
    await orchid(repo, ["task", "ready", "M2"], ORCH);
    // math is done and waiting to merge: its PR is what lands next, so M2 gets a stream of its own.
    const next = await orchid(repo, ["next"], ORCH);
    expect(next.out).not.toContain("Continue stream math");
    expect(next.out).toContain("orchid stream open math-2");
  });

  it("adds a merge-main task only to streams with work left, not to finished ones", async () => {
    const repo = await repoWith("off");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement: "off", maxStreams: 3, lanes: { fix: { min: 0 }, feature: { min: 0 } } }));
    for (const [s, t, status] of [["math", "M1", "done"], ["text", "X1", "running"], ["web", "W1", "done"]] as const) {
      await orchid(repo, ["task", "add", t, t, "--status", status]);
      await orchid(repo, ["stream", "open", s, "--task", t]);
    }
    // Both build on web: only the one with work left needs main now (#622: others get it before landing).
    const before = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    for (const s of ["math", "text"]) before.updateStream(s, { depends_on: ["web"] });
    before.close();
    await orchid(repo, ["stream", "update", "web", "--status", "merged"]);
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listTasks().filter((t) => t.id.includes("-sync-")).map((t) => t.id)).toEqual(["text-sync-web"]);
    l.close();
  });

  it("does not ask the same open question twice", async () => {
    const repo = await repoWith("off");
    expect((await orchid(repo, ["question", "ask", "Merge drill and contributing into main?", "--recommend", "approve", "--why", "Test reason."], ORCH)).out).toBe("1");
    const again = await orchid(repo, ["question", "ask", "Merge drill and contributing into main now?", "--recommend", "approve", "--why", "Test reason."], ORCH);
    expect(again.out).toBe("1");
    expect(again.err).toContain("Question #1 already asks this");
    expect((await orchid(repo, ["question", "ask", "Which colour for the board?", "--recommend", "approve", "--why", "Test reason."], ORCH)).out).toBe("2");
  });
});

describe("roadmap references match issue numbers as whole tokens (#113)", () => {
  const roadmap = [
    "# Plan",
    "## Phase A",
    "### Task 1: Ninety-four (#94)",
    "Body of 94.",
    "### Task 2: Ten (#10)",
    "Body of 10.",
    "## Phase B",
    "### Task 3: Nine (#9)",
    "Body of 9.",
    "### Task 4: One (#1)",
    "Body of 1.",
    "",
  ].join("\n");

  it("resolves #9 and #94, #1 and #10, each to its own section and phase", () => {
    expect(roadmapSection(roadmap, "#9")).toBe("Body of 9.");
    expect(roadmapSection(roadmap, "#94")).toBe("Body of 94.");
    expect(roadmapSection(roadmap, "#1")).toBe("Body of 1.");
    expect(roadmapSection(roadmap, "#10")).toBe("Body of 10.");
    expect(roadmapPhase(roadmap, "#9")).toBe("Phase B");
    expect(roadmapPhase(roadmap, "#94")).toBe("Phase A");
    expect(roadmapPhase(roadmap, "#1")).toBe("Phase B");
    expect(roadmapPhase(roadmap, "#10")).toBe("Phase A");
  });

  it("a task for #9 does not cover #94's section in the gaps", () => {
    const gaps = roadmapGaps(roadmap, [{ roadmap_ref: "#9", title: "x" }, { roadmap_ref: "#1", title: "y" }]);
    expect(gaps).toEqual(["Task 1: Ninety-four (#94)", "Task 2: Ten (#10)"]);
  });
});

describe("what high risk means (#286 D4)", () => {
  const flat = (t: string) => t.replace(/\s+/g, " ");
  it("names the boundaries and, proportionately, only the changes that are hard to undo, and says ordinary engineering is not high risk", () => {
    for (const area of [
      "security, permissions or sandboxing",
      "spending",
      "publishing",
      "the owner's config or protected files",
      "it can lose data",
      "a consequential architecture change that is hard to reverse",
      "a compatibility break or data migration that is hard to undo for users or their data",
    ])
      expect(HIGH_RISK_MEANS).toContain(area);
    // Not every compatibility change or migration: only one that can't easily be undone.
    expect(HIGH_RISK_MEANS).not.toMatch(/a compatibility break or a data migration\./);
    expect(HIGH_RISK_MEANS).toContain("Ordinary engineering (refactors, internal changes, tests) is not high risk.");
  });

  it("the plan template, a drafted plan, the plan skill and the gate's refusal use the one definition", () => {
    expect(PLAN_TEMPLATE).toContain(HIGH_RISK_MEANS);
    const draft = draftPlanText({ id: "T1", title: "x" } as never);
    expect(draft).toContain(HIGH_RISK_MEANS);
    // The definition is a comment: it never makes a plan read as high risk.
    expect(checkPlan(draft).risk).toBe("medium");
    const skill = readFileSync(path.join(__dirname, "../../plugin/skills/orchid-plan/SKILL.md"), "utf8");
    expect(flat(skill)).toContain(HIGH_RISK_MEANS);
    const root = tempDir();
    const orchidDir = path.join(root, ".orchid");
    mkdirSync(path.join(orchidDir, "plans"), { recursive: true });
    writeFileSync(path.join(orchidDir, "plans", "T1.md"), "# T1\n\n## Scope\nx\n\n## Done when\n- the requested module exports the function\n\n## Risk\nhigh: it changes the sandbox.\n\n## Test plan\nnpm test\n\n## Files\nsrc/x.ts\n");
    const ledger = new Ledger(path.join(root, "orchid.db"));
    try {
      ledger.addTask({ id: "T1", title: "x", status: "planned" });
      const r = checkMove({ ledger, orchidDir, root, config: DEFAULT_CONFIG }, ledger.getTask("T1")!, "ready");
      expect(r).toMatchObject({ ok: false, gate: "approval" });
      expect(r.reason).toContain(HIGH_RISK_MEANS);
    } finally {
      ledger.close();
    }
  });
});
