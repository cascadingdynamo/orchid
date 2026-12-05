import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, loadConfig } from "../../src/config.js";
import { applyMerges, checkDecisions, decisionPairs, markDistinct, readDecisions, requestMerge } from "../../src/docs/decisions.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { recall, recallShow } from "../../src/recall/recall.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

function note(repo: string, name: string, fm: Record<string, string>, title: string, body: string) {
  mkdirSync(path.join(repo, "docs/decisions"), { recursive: true });
  const head = Object.entries(fm).map(([k, v]) => `${k}: ${v}`);
  writeFileSync(path.join(repo, "docs/decisions", `${name}.md`), `---\n${head.join("\n")}\n---\n# ${title}\n\n${body}\n`);
}

function repoWithDecisions() {
  const repo = tempRepo();
  note(repo, "2026-12-01-retries", { description: "Failed jobs retry three times with backoff.", topic: "job retries", status: "active" }, "2026-12-01: Job retries", "Failed jobs retry three times, with exponential backoff, then go to the dead letter queue.");
  note(repo, "2026-12-03-retry-limit", { description: "Failed jobs retry five times.", topic: "job retries", status: "active" }, "2026-12-03: Retry limit", "Jobs retry five times before giving up.");
  note(repo, "2026-12-02-colors", { description: "The palette is the brand's blues.", topic: "palette", status: "active" }, "2026-12-02: Colours", "Use the brand blues for every surface.");
  return repo;
}

describe("decisions as data", () => {
  it("always flags two active decisions on one topic, and a marked-distinct pair stops flagging", () => {
    const repo = repoWithDecisions();
    const docs = DEFAULT_CONFIG.docs;
    expect(decisionPairs(readDecisions(repo, docs))).toEqual([expect.objectContaining({ a: "2026-12-01-retries", b: "2026-12-03-retry-limit", why: "same-topic" })]);
    expect(checkDecisions(repo, docs).map((f) => f.message)).toEqual([expect.stringMatching(/both active decisions on "job retries"/)]);
    note(repo, "2026-12-04-no-topic", { description: "x" }, "No topic", "y");
    expect(checkDecisions(repo, docs).some((f) => f.file.endsWith("no-topic.md") && /no `topic:`/.test(f.message))).toBe(true);
    markDistinct(repo, docs, "2026-12-01-retries", "2026-12-03-retry-limit");
    expect(decisionPairs(readDecisions(repo, docs))).toEqual([]);
  });

  it("finds likely duplicates by text alone, with no shared topic", () => {
    const repo = repoWithDecisions();
    note(repo, "2026-12-04-backoff", { description: "Failed jobs retry with exponential backoff.", topic: "backoff", status: "active" }, "2026-12-04: Backoff for failed jobs", "Failed jobs retry with exponential backoff, then the dead letter queue.");
    const similar = decisionPairs(readDecisions(repo, DEFAULT_CONFIG.docs)).filter((x) => x.why === "similar");
    expect(similar.map((x) => [x.a, x.b])).toContainEqual(["2026-12-01-retries", "2026-12-04-backoff"]);
  });

  it("merges with the owner's approval: a new decision supersedes the old ones, which are archived", () => {
    const repo = repoWithDecisions();
    const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    mkdirSync(path.join(repo, ".orchid/decisions/drafts"), { recursive: true });
    writeFileSync(path.join(repo, ".orchid/decisions/drafts/retries.md"), "---\ndescription: Failed jobs retry five times with backoff.\ntopic: job retries\n---\n# Job retries\n\nFive tries, exponential backoff, then the dead letter queue.\n");
    const r = requestMerge(p.ledger, repo, DEFAULT_CONFIG.docs, { draft: ".orchid/decisions/drafts/retries.md", supersedes: ["2026-12-01-retries", "2026-12-03-retry-limit"], by: "worker" });
    expect(applyMerges(p.ledger, repo, DEFAULT_CONFIG.docs)).toEqual([]);
    p.ledger.answerQuestion(r.question, "yes", OWNER);
    const [m] = applyMerges(p.ledger, repo, DEFAULT_CONFIG.docs, new Date("2026-12-05T00:00:00Z"));
    expect(m!.file).toBe("docs/decisions/2026-12-05-job-retries.md");
    expect(readFileSync(path.join(repo, m!.file!), "utf8")).toMatch(/status: active\nsupersedes: 2026-12-01-retries, 2026-12-03-retry-limit/);
    expect(existsSync(path.join(repo, "docs/decisions/2026-12-01-retries.md"))).toBe(false);
    expect(readFileSync(path.join(repo, ".archive/2026-12-05/docs/decisions/2026-12-01-retries.md"), "utf8")).toMatch(/status: superseded\nsuperseded-by: 2026-12-05-job-retries/);
    expect(decisionPairs(readDecisions(repo, DEFAULT_CONFIG.docs))).toEqual([]);
    p.close();
  });

  it("warns an agent adding a decision that repeats one, and needs a reason to go on", async () => {
    const repo = repoWithDecisions();
    const err: string[] = [];
    const cli = (env: NodeJS.ProcessEnv, ...a: string[]) => runCli(a, { cwd: repo, env, out: () => undefined, err: (s) => err.push(s) });
    // The same topic is open already: no reason gets past that, only amending or superseding.
    expect(await cli({ ORCHID_ROLE: "worker" }, "adr", "add", "Retry policy", "--decision", "Failed jobs retry three times with exponential backoff.", "--topic", "job retries", "--reason", "replaces both")).toBe(1);
    expect(err.join("\n")).toMatch(/2026-12-01-retries "Job retries" is already open for topic "job retries"/);
    // Much the same text on another topic: a warning an agent needs a reason to pass.
    err.length = 0;
    expect(await cli({ ORCHID_ROLE: "worker" }, "adr", "add", "Retry policy", "--decision", "Failed jobs retry three times with exponential backoff.", "--topic", "retry policy")).toBe(1);
    expect(err.join("\n")).toMatch(/\[decisions\].*may repeat or contradict:.*2026-12-01-retries \(\d+% similar\)/);
    expect(await cli({ ORCHID_ROLE: "worker" }, "adr", "add", "Retry policy", "--decision", "Failed jobs retry three times with exponential backoff.", "--topic", "retry policy", "--reason", "a policy, not the limit")).toBe(0);
    // Superseding both is allowed, and marks them.
    expect(await cli({ ORCHID_ROLE: "worker" }, "adr", "add", "Job retries v2", "--decision", "Five tries.", "--topic", "job retries", "--supersedes", "2026-12-01-retries", "--supersedes", "2026-12-03-retry-limit")).toBe(0);
    expect(readDecisions(repo, DEFAULT_CONFIG.docs).filter((d) => d.topic === "job retries" && d.status === "active").map((d) => d.title)).toEqual(["Job retries v2"]);
  });
});

describe("recall", () => {
  it("returns short entries from the ledger and active decisions only, each with where to read more", () => {
    const repo = repoWithDecisions();
    const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const config = loadConfig(repo);
    p.ledger.addTask({ id: "T7", title: "Dead letter queue for failed jobs", roadmap_ref: "Jobs that keep failing go to a dead letter queue" });
    const q = p.ledger.askQuestion({ text: "Should retries back off exponentially?", kind: "confirm", recommend: "approve", why: "Test reason." });
    p.ledger.answerQuestion(q.id, "yes, cap at five minutes", OWNER);
    const entries = recall(p.ledger, config, repo, p.paths.dir, "job retries backoff");
    expect(entries.map((e) => `${e.source} ${e.ref}`)).toEqual(expect.arrayContaining(["decision docs/decisions/2026-12-01-retries.md"]));
    expect(entries.some((e) => e.source === "decision" && /colors/.test(e.ref))).toBe(false);
    const answer = recall(p.ledger, config, repo, p.paths.dir, "retries back off")[0]!;
    expect(answer).toMatchObject({ source: "answer", ref: `#${q.id}`, more: `orchid recall --show answer:#${q.id}` });
    expect(recallShow(p.ledger, config, repo, p.paths.dir, `answer:#${q.id}`)).toMatch(/answer: yes, cap at five minutes/);
    expect(recall(p.ledger, config, repo, p.paths.dir, "dead letter queue")[0]).toMatchObject({ source: "task", ref: "T7", more: "orchid task show T7" });

    // A superseded decision is not returned.
    writeFileSync(path.join(repo, "docs/decisions/2026-12-02-colors.md"), readFileSync(path.join(repo, "docs/decisions/2026-12-02-colors.md"), "utf8").replace("status: active", "status: superseded"));
    expect(recall(p.ledger, config, repo, p.paths.dir, "palette brand blues")).toEqual([]);
    p.close();
  });
});
