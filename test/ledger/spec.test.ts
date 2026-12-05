import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { acceptanceIds, checkSpec, SPEC_TEMPLATE } from "../../src/ledger/spec.js";
import { git, tempDir, tempRepo } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), jobs, jobPollMs: 10, echoRuns: false });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const BASE = `# F1\n\n## Scope\nCSV export.\n\n## Risk\nlow\n\n## Test plan\nnode --test\n\n## Files\nexport.js\n\n## Redo-better candidates\nNone found.\n`;
const SPEC = `## Problem\nUsers want their data out.\n\n## Extends\nThe JSON exporter in export.js.\n\n## Acceptance criteria\n- AC1: rows export as CSV.\n- AC2: commas are quoted.\n\n## Non-goals\nExcel.\n\n## Assumed reading\n"Export" means CSV, the format asked for.\n\n## Easier next time\nA format registry; not needed yet.\n`;

function repo(gates: Record<string, string> = { spec: "block", acceptance: "block", selfcheck: "off" }) {
  const r = tempRepo();
  writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ enforcement: "block", gates }));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "config");
  return r;
}

function plan(r: string, id: string, text: string) {
  mkdirSync(path.join(r, ".orchid", "plans"), { recursive: true });
  writeFileSync(path.join(r, ".orchid", "plans", `${id}.md`), text);
}

describe("specs", () => {
  it("reads acceptance criteria ids and names missing spec sections", () => {
    expect(acceptanceIds(SPEC)).toEqual(["AC1", "AC2"]);
    expect(checkSpec(BASE + SPEC, "feature").missing).toEqual([]);
    expect(checkSpec(BASE + SPEC, "foundation").missing).toEqual(["Unblocks"]);
    expect(checkSpec(BASE, "feature").missing).toEqual(["Problem", "Extends", "Acceptance criteria", "Non-goals", "Assumed reading", "Easier next time"]);
    expect(checkSpec(BASE + SPEC.replace(/- AC\d: /g, "- "), "feature").missing).toEqual(["Acceptance criteria with ids (- AC1: ...)"]);
  });

  it("holds a feature at ready until its plan has a spec, and drafts one into the plan", async () => {
    const r = repo();
    await orchid(r, ["task", "add", "F1", "CSV export", "--kind", "feature", "--status", "planned"]);
    expect(readFileSync(path.join(r, ".orchid/plans/F1.md"), "utf8")).toContain("## Acceptance criteria\n- AC1:");
    plan(r, "F1", BASE);
    const refused = await orchid(r, ["task", "ready", "F1"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/F1 is a feature, so its plan needs a spec: Problem, Extends/);
    plan(r, "F1", BASE + SPEC);
    expect((await orchid(r, ["task", "ready", "F1"])).out).toBe("F1: ready");
    expect((await orchid(r, ["spec", "template"])).out).toBe(SPEC_TEMPLATE.trimEnd());
  });

  it("asks a normal task for a spec only when it is large or high risk", async () => {
    const r = repo();
    await orchid(r, ["task", "add", "T1", "small", "--status", "planned"]);
    plan(r, "T1", BASE);
    expect((await orchid(r, ["task", "ready", "T1"])).code).toBe(0);
    await orchid(r, ["task", "add", "T2", "large", "--status", "planned"]);
    plan(r, "T2", BASE.replace("export.js", "a.js\nb.js\nc.js\nd.js\ne.js"));
    expect((await orchid(r, ["task", "ready", "T2"])).err).toMatch(/touches 5 or more files/);
  });

  it("needs the owner's approval of a strict task's spec, asked once", async () => {
    const r = repo();
    await orchid(r, ["task", "add", "F1", "CSV export", "--kind", "feature", "--status", "planned"]);
    await orchid(r, ["gates", "set", "all", "strict", "--task", "F1"]);
    plan(r, "F1", BASE + SPEC);
    const first = await orchid(r, ["task", "ready", "F1"]);
    expect(first.err).toMatch(/owner approves its spec first\. Asked the owner \(question #(\d+)\)/);
    const id = Number(/question #(\d+)/.exec(first.err)![1]);
    const l = new Ledger(path.join(r, ".orchid", "orchid.db"));
    l.answerQuestion(id, "yes", OWNER);
    l.close();
    expect((await orchid(r, ["task", "ready", "F1"])).out).toBe("F1: ready");
  });

  it("at done, wants each acceptance criterion in a test the branch changed", async () => {
    const r = repo();
    await orchid(r, ["task", "add", "F1", "CSV export", "--kind", "feature", "--status", "planned"]);
    plan(r, "F1", BASE + SPEC);
    await orchid(r, ["task", "ready", "F1"]);
    git(r, "checkout", "-q", "-b", "feat/csv");
    mkdirSync(path.join(r, "test"), { recursive: true });
    writeFileSync(path.join(r, "export.js"), "module.exports = () => 'a,b';\n");
    writeFileSync(path.join(r, "test/export.test.js"), "// AC1: rows export as CSV\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "feat: csv");
    await orchid(r, ["task", "update", "F1", "--status", "running"]);
    await orchid(r, ["task", "update", "F1", "--status", "verifying"]);
    await orchid(r, ["run", "test", "--task", "F1", "--", "true"]);
    const missing = await orchid(r, ["task", "done", "F1"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/acceptance criteria AC2 have no test/);
    writeFileSync(path.join(r, "test/export.test.js"), "// AC1: rows export as CSV\n// AC2: commas are quoted\n");
    git(r, "commit", "-qam", "test: quoting");
    await orchid(r, ["run", "test", "--task", "F1", "--", "true"]);
    expect((await orchid(r, ["task", "done", "F1"])).out).toBe("F1: built");
  });

  it("sets a task's kind, and a foundation needs Unblocks", async () => {
    const r = repo();
    await orchid(r, ["task", "add", "B1", "Format registry", "--status", "planned"]);
    expect((await orchid(r, ["task", "kind", "B1", "foundation"])).out).toMatch(/B1 is a foundation task/);
    plan(r, "B1", BASE + SPEC);
    expect((await orchid(r, ["task", "ready", "B1"])).err).toMatch(/needs a spec: Unblocks/);
    plan(r, "B1", `${BASE}${SPEC}\n## Unblocks\nF1 and later formats.\n`);
    expect((await orchid(r, ["task", "ready", "B1"])).code).toBe(0);
  });

  it("makes a roadmap task drafted as a foundation one, and shows kinds on the roadmap", async () => {
    const r = repo();
    await orchid(r, ["goal", "set", "Foundations"]);
    await orchid(r, ["task", "add", "B2", "Split huge.ts", "--ref", "Foundation: Split huge.ts", "--milestone", "Foundations"], { ORCHID_ROLE: "orchestrator" });
    expect((await orchid(r, ["task", "show", "B2"])).out).toContain("B2: Split huge.ts");
    const l = new Ledger(path.join(r, ".orchid", "orchid.db"));
    expect(l.getSetting("task.kind:B2")).toBe("foundation");
    l.close();
    expect((await orchid(r, ["roadmap", "render"])).out).toMatch(/> B2 · planned · foundation · Split huge.ts/);
  });
});
