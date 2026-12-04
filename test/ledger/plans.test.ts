import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { checkPlan } from "../../src/ledger/gates.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { roadmapSection } from "../../src/ledger/plans.js";
import { git, tempRepo } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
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

function repoWith(enforcement: string) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ enforcement, maxStreams: 1, lanes: { fix: { min: 0 }, feature: { min: 0 } } }));
  writeFileSync(path.join(repo, "ROADMAP.md"), ROADMAP);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "roadmap");
  return repo;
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
    const repo = repoWith("block");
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
    expect(next.out).toContain("task ready M1");

    // Block mode: the draft line must go first.
    expect((await orchid(repo, ["task", "ready", "M1"], ORCH)).err).toMatch(/a check of Orchid's draft/);
    writeFileSync(file, draft.split("\n").slice(1).join("\n"));
    expect((await orchid(repo, ["task", "ready", "M1"], ORCH)).out).toBe("M1: ready");
    expect((await orchid(repo, ["next"], ORCH)).out).toMatch(/^Open a feature stream for M1/);
  });

  it("lets a draft through in warn mode, logged, so roadmap work never stalls on plans", async () => {
    const repo = repoWith("warn");
    await orchid(repo, ["task", "add", "M2", "Add product.js", "--ref", "M2: product"], ORCH);
    expect((await orchid(repo, ["task", "ready", "M2"], ORCH)).out).toBe("M2: ready");
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listEvents({ kind: "gate.would_block" }).length).toBe(1);
    expect(l.listEvents({ kind: "plan.drafted" }).length).toBe(1);
    l.close();
  });

  it("frees a stream's slot once all its tasks are done, before it is merged", async () => {
    const repo = repoWith("off");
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
    expect(list.out).toContain("first  open (done, waiting to merge; holds no slot)");
  });
});
