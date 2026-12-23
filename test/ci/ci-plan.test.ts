import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { changedPaths, checkNames, globRegExp, planCi, planInput, policyProblem, runPlan, type PlanInput, type Policy } from "../../scripts/ci-plan.js";
import { NOT_READY_LABEL } from "../../src/streams/verify-stage.js";

/**
 * Orchid's own CI by lifecycle state (#339 P4, #260): cheap checks on every push, costly ones on the
 * landing candidate or when the change concerns them. The bug class this guards: a required check
 * passed by being skipped. A deferred job is absent from its matrix, so its check never reports.
 */

const root = path.join(import.meta.dirname, "..", "..");
const policy = JSON.parse(readFileSync(path.join(root, ".github", "ci-plan.json"), "utf8")) as Policy;
const workflow = readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");

const pr = (more: Partial<PlanInput> = {}): PlanInput => ({ event: "pull_request", draft: false, labels: [], changed: ["src/streams/next.ts"], lines: ["+const a = 1;"], ...more });
const notReady = (more: Partial<PlanInput> = {}) => pr({ labels: ["bug", policy.notReadyLabel], ...more });
const costly = Object.entries(policy.platforms).filter(([, p]) => p.costly).map(([os]) => os);
const requiredOn = (os: string) => policy.required.filter((r) => r.startsWith(`${os} `));
/** The PR as `gh api repos/<repo>/pulls/<n>` returns it, cut to what the plan reads. */
const prJson = (draft: boolean, labels: string[]) => JSON.stringify({ number: 467, state: "open", draft, labels: labels.map((name) => ({ id: 1, name })), head: { sha: "9d6e9046" } });

describe("which checks run on a head", () => {
  it("a landing candidate reports every required check: a push to main, a manual run, a ready PR", () => {
    for (const input of [{ event: "push" }, { event: "workflow_dispatch" }, pr(), pr({ labels: ["bug"] })]) {
      const plan = planCi(policy, input);
      expect(plan.candidate).toBe(true);
      expect(plan.deferred).toEqual({});
      expect(checkNames(plan)).toEqual(expect.arrayContaining(policy.required));
    }
  });

  it("a PR labelled not ready, or a draft, defers each costly platform: its checks are absent, never skipped", () => {
    expect(costly.length).toBeGreaterThan(0);
    for (const input of [notReady(), pr({ draft: true })]) {
      const plan = planCi(policy, input);
      expect(plan.candidate).toBe(false);
      expect(Object.keys(plan.deferred).sort()).toEqual([...costly].sort());
      const names = checkNames(plan);
      for (const os of costly) {
        expect(names.filter((n) => n.includes(os))).toEqual([]);
        expect(plan.test.some((t) => t.os === os) || plan.parts.some((p) => p.os === os) || plan.probes.some((p) => p.os === os) || plan.readme.some((r) => r.os === os)).toBe(false);
      }
      // The cheap platform's required checks still run on every head.
      expect(names).toEqual(expect.arrayContaining(requiredOn("ubuntu-latest")));
      expect(names.filter((n) => policy.required.includes(n)).sort()).toEqual(requiredOn("ubuntu-latest").sort());
    }
  });

  it("a change to CI or the toolchain makes every platform relevant early", () => {
    for (const file of [".github/workflows/ci.yml", ".github/ci-plan.json", "scripts/ci-plan.ts", "package-lock.json", "vitest.config.ts"]) {
      const plan = planCi(policy, notReady({ changed: [file] }));
      expect(plan.deferred, file).toEqual({});
      expect(checkNames(plan)).toEqual(expect.arrayContaining(policy.required));
    }
  });

  it("platform-specific code gets that platform's checks early, and only that platform's", () => {
    const win = planCi(policy, notReady({ changed: ["src/text/lines.ts"] }));
    expect(win.run["windows-latest"]).toContain("src/text/lines.ts");
    expect(Object.keys(win.deferred)).toEqual(["macos-latest"]);
    const mac = planCi(policy, notReady({ lines: ['+  if (process.platform === "darwin") return;'] }));
    expect(mac.run["macos-latest"]).toContain("darwin");
    expect(Object.keys(mac.deferred)).toEqual(["windows-latest"]);
    // A removed line counts as much as an added one.
    expect(planCi(policy, notReady({ lines: ['-  if (process.platform === "win32") x();'] })).run["windows-latest"]).toContain("win32");
  });

  it("platform code is found by its folder or file, not by reading it (review of #445)", () => {
    // An edit to DEVICE_NAME's pattern: the changed line names no platform, the path list does.
    const device = planCi(policy, notReady({ changed: ["src/authority/paths.ts"], lines: ["-const DEVICE_NAME = /^(con|prn)$/i;", "+const DEVICE_NAME = /^(con|prn|aux)$/i;"] }));
    expect(device.run["windows-latest"]).toBe("src/authority/paths.ts is windows-latest-specific");
    // The separator a glob splits on, and how git reports a path.
    for (const file of ["src/shell/glob.ts", "src/git/reported-path.ts"]) expect(planCi(policy, notReady({ changed: [file], lines: ["+  const parts = pattern.split(sep);"] })).run["windows-latest"]).toContain(file);
    // A file outside those folders whose changed lines name no platform waits.
    expect(Object.keys(planCi(policy, notReady({ changed: ["src/streams/next.ts"], lines: ["+const a = 1;"] })).deferred).sort()).toEqual([...costly].sort());
  });

  it("a rename out of a platform's folder counts on both sides", () => {
    expect(changedPaths("M\0src/a.ts\0R087\0src/fs/holder.ts\0src/proc/holder.ts\0D\0src/old.ts\0")).toEqual(["src/a.ts", "src/fs/holder.ts", "src/proc/holder.ts", "src/old.ts"]);
    // -z: a name with a tab, a newline or non-ASCII letters is one path, as git wrote it.
    expect(changedPaths("M\0docs/a\tb.md\0A\0src/fs/Grüße\nx.ts\0C75\0src/x.ts\0src/fs/y.ts\0")).toEqual(["docs/a\tb.md", "src/fs/Grüße\nx.ts", "src/x.ts", "src/fs/y.ts"]);
    const files: Record<string, string> = { "changed.txt": "R100\0src/fs/holder.ts\0src/proc/holder.ts\0", "lines.txt": "", "pr.json": prJson(false, [policy.notReadyLabel]) };
    const input = planInput({ EVENT_NAME: "pull_request", PR_STATE: "pr.json", CHANGED_FILES: "changed.txt", CHANGED_LINES: "lines.txt" }, (f) => files[f]);
    expect(input.changed).toEqual(["src/fs/holder.ts", "src/proc/holder.ts"]);
    expect(planCi(policy, input).run["windows-latest"]).toContain("src/fs/holder.ts");
  });

  it("the plan job: a diff file that is missing means the change can't be read, so nothing waits", () => {
    const repo = (f: string) => (f === ".github/ci-plan.json" ? JSON.stringify(policy) : f === "pr.json" ? prJson(false, [policy.notReadyLabel]) : undefined);
    const env = { EVENT_NAME: "pull_request", PR_STATE: "pr.json", CHANGED_FILES: "/nowhere/changed.txt", CHANGED_LINES: "/nowhere/lines.txt" };
    const r = runPlan(env, repo);
    expect(r.problem).toBeUndefined();
    const test = JSON.parse(r.outputs.find((o) => o.startsWith("test="))!.slice(5)) as { os: string }[];
    expect([...new Set(test.map((t) => t.os))].sort()).toEqual(Object.keys(policy.platforms).sort());
    // Linux runs in parts too, so only the costly platforms' parts tell whether they wait.
    const costlyParts = (outputs: string[]) => (JSON.parse(outputs.find((o) => o.startsWith("parts="))!.slice(6)) as { os: string }[]).filter((p) => costly.includes(p.os));
    // Only the file list missing, the lines read: still nothing waits.
    const linesOnly = runPlan({ ...env, CHANGED_LINES: "l.txt" }, (f) => (f === "l.txt" ? "+const a = 1;\n" : repo(f)));
    expect(costlyParts(linesOnly.outputs)).not.toEqual([]);
    // With both files read and naming nothing, the costly platforms wait, and the summary says why.
    const files: Record<string, string> = { ".github/ci-plan.json": JSON.stringify(policy), "pr.json": prJson(false, [policy.notReadyLabel]), "c.txt": "M\0src/streams/next.ts\0", "l.txt": "+const a = 1;\n" };
    const read = runPlan({ ...env, CHANGED_FILES: "c.txt", CHANGED_LINES: "l.txt" }, (f) => files[f]);
    expect(costlyParts(read.outputs)).toEqual([]);
    expect(read.summary.join("\n")).toMatch(/windows-latest: waits/);
    expect(runPlan({ ...env, CI_PLAN_POLICY: "p.json" }, (f) => (f === "p.json" ? JSON.stringify({ ...policy, required: ["x"] }) : undefined)).problem).toMatch(/never report the required checks x/);
  });

  it("when the change can't be read, every platform counts as relevant: unknown never defers", () => {
    expect(planCi(policy, notReady({ changed: undefined })).deferred).toEqual({});
    expect(planCi(policy, notReady({ lines: undefined })).deferred).toEqual({});
  });

  it("spare capacity runs the costly checks early: CI has nothing else queued or running", () => {
    expect(planCi(policy, notReady({ idle: true })).deferred).toEqual({});
    expect(Object.keys(planCi(policy, notReady({ idle: false })).deferred).sort()).toEqual([...costly].sort());
  });

  it("splits a sharded platform into parts and joins them under the required name", () => {
    const plan = planCi(policy, { event: "push" });
    const sharded = policy.test.filter((t) => t.shards > 1);
    expect(plan.parts).toEqual(sharded.map((t) => ({ os: t.os, node: t.node, shards: t.shards })));
    for (const t of sharded) {
      const parts = plan.test.filter((x) => x.os === t.os && x.node === t.node);
      expect(parts).toEqual(Array.from({ length: t.shards }, (_, i) => ({ ...t, shard: i + 1 })));
    }
  });

  it("nothing in the planner names an operating system or a job: cost and relevance are the project's file", () => {
    const src = readFileSync(path.join(root, "scripts", "ci-plan.ts"), "utf8").replace(/\/\*\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(src).not.toMatch(/ubuntu|windows|macos|darwin|win32/i);
    // Another project's file, with other platforms, plans the same way.
    const other: Policy = { notReadyLabel: "wip", required: ["linux", "gpu"], everyPlatform: [], platforms: { linux: { costly: false }, gpu: { costly: "GPU runners are rented by the hour." } }, test: [{ os: "linux", node: "1", shards: 1, timeout: 5 }, { os: "gpu", node: "1", shards: 1, timeout: 5 }], probes: [], readme: [] };
    expect(planCi(other, { event: "pull_request", draft: false, labels: ["wip"], changed: ["a.ts"], lines: [] }).deferred).toEqual({ gpu: "GPU runners are rented by the hour. It runs once the head is a landing candidate." });
  });
});

/**
 * #476: the plan read the PR's draft state and labels from the event that started the run. A ready
 * run and a push run share one concurrency group, so the survivor could be the push run whose event
 * still said "draft": the head kept the light plan though the PR was ready. The class: a decision
 * taken from a stale event snapshot instead of the current state. The plan now reads the PR as it
 * is when the plan runs (the pulls API, written to a file by the workflow), and a state it can't
 * read counts as a landing candidate: costly, never wrong.
 */
/** The workflow's reads of the event payload beyond the PR's number and head SHA (#476's guard). */
function payloadReads(text: string): string[] {
  const seg = (name: string) => `\\s*(?:\\.\\s*${name}|\\[\\s*['"]${name}['"]\\s*\\])`;
  const allowed = new RegExp(`github\\.event${seg("pull_request")}(?:${seg("number")}|${seg("head")}${seg("sha")})(?![\\w.\\[])`, "g");
  const rest = text.replace(allowed, "");
  return [
    ...(rest.match(/github\.event\s*(?:\.|\[)\s*['"]?(?:pull_request|label)\b[^\n]*/g) ?? []),
    // The whole event, e.g. toJSON(github.event): `\b` keeps github.event_name out.
    ...(rest.match(/github\.event\b(?!\s*[.[])[^\n]*/g) ?? []),
  ];
}

describe("the PR's state is read when the plan runs, not from the event (#476)", () => {
  const changedNothingCostly: Record<string, string | undefined> = { ".github/ci-plan.json": JSON.stringify(policy), "c.txt": "M\0src/streams/next.ts\0", "l.txt": "+const a = 1;\n" };
  const base = { EVENT_NAME: "pull_request", CHANGED_FILES: "c.txt", CHANGED_LINES: "l.txt" };
  const platformsRun = (r: ReturnType<typeof runPlan>) => [...new Set((JSON.parse(r.outputs.find((o) => o.startsWith("test="))!.slice(5)) as { os: string }[]).map((t) => t.os))].sort();
  const every = Object.keys(policy.platforms).sort();
  const light = every.filter((os) => !costly.includes(os));

  it("a PR whose event said draft but which is ready now plans every job", () => {
    // What the stale event of #467's surviving run carried, passed the way the old workflow passed it.
    const stale = { PR_DRAFT: "true", PR_LABELS: JSON.stringify([policy.notReadyLabel]) };
    const files: Record<string, string | undefined> = { ...changedNothingCostly, "pr.json": prJson(false, ["bug"]) };
    const r = runPlan({ ...base, ...stale, PR_STATE: "pr.json" }, (f) => files[f]);
    expect(r.problem).toBeUndefined();
    expect(platformsRun(r)).toEqual(every);
    expect(r.summary.join("\n")).toContain("This head is a landing candidate: every job runs.");
  });

  it("a PR that can't be read plans every job: no file, an empty or broken file, a response of another shape", () => {
    for (const state of [undefined, "", "not json", "{}", JSON.stringify({ message: "Not Found" }), JSON.stringify({ draft: "false", labels: [] }), JSON.stringify({ draft: false, labels: "x" }), JSON.stringify({ draft: false, labels: [{ id: 1 }] })]) {
      const files: Record<string, string | undefined> = { ...changedNothingCostly, "pr.json": state };
      const r = runPlan({ ...base, PR_STATE: "pr.json" }, (f) => files[f]);
      expect(platformsRun(r), String(state)).toEqual(every);
      expect(r.summary.join("\n")).toMatch(/could not be read/);
    }
    // The workflow gave no file at all.
    expect(platformsRun(runPlan(base, (f) => changedNothingCostly[f]))).toEqual(every);
    // Unknown state is a candidate in the planner itself, whichever caller forgets to read it.
    expect(planCi(policy, pr({ draft: undefined })).candidate).toBe(true);
    expect(planCi(policy, pr({ labels: undefined })).candidate).toBe(true);
  });

  it("a PR that is still a draft, or still labelled not ready, keeps the light plan", () => {
    for (const [draft, labels] of [[true, []], [false, [policy.notReadyLabel]], [true, ["bug", policy.notReadyLabel]]] as const) {
      const files: Record<string, string | undefined> = { ...changedNothingCostly, "pr.json": prJson(draft, [...labels]) };
      const r = runPlan({ ...base, PR_STATE: "pr.json" }, (f) => files[f]);
      expect(platformsRun(r)).toEqual(light);
      expect(r.summary.join("\n")).toMatch(/still being worked on/);
    }
  });

  it("guard: nothing in the workflow or the planner takes the PR's draft state or labels from the event", () => {
    // The event's PR fields that change after the event: a run that reads them can act on the past.
    // Every use of the PR payload is banned except the two that can't go stale for the run: its
    // number and the head it is about. Either access form counts: `.x` and `['x']`.
    expect(payloadReads(workflow)).toEqual([]);
    // Positive controls: the matcher catches each way around a name-based ban.
    for (const bypass of [
      "${{ github.event.pull_request.draft }}",
      "${{ github.event['pull_request'].draft }}",
      '${{ github.event["pull_request"]["labels"] }}',
      "${{ github.event [ 'pull_request' ] .labels }}",
      "${{ fromJSON(github.event.pull_request.labels) }}",
      "${{ toJSON(github.event.pull_request) }}",
      "${{ github.event.pull_request }}",
      "${{ github.event.pull_request.number.foo }}",
      "${{ github.event.label.name }}",
      "${{ github.event['label'] }}",
      "${{ toJSON(github.event) }}",
    ])
      expect(payloadReads(bypass), bypass).not.toEqual([]);
    for (const allowed of ["${{ github.event.pull_request.number }}", "${{ github.event['pull_request']['head'][\"sha\"] }}", "${{ github.event_name }}"]) expect(payloadReads(allowed), allowed).toEqual([]);
    const src = readFileSync(path.join(root, "scripts", "ci-plan.ts"), "utf8").replace(/\/\*\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(src).not.toMatch(/PR_DRAFT|PR_LABELS|GITHUB_EVENT_PATH/);
    // The plan job reads the PR from the API, with the permission that takes, into the file the planner reads.
    const plan = workflow.split(/^ {2}(?=[a-z-]+:\n)/m).find((j) => j.startsWith("plan:"))!;
    expect(plan).toMatch(/^ {6}pull-requests: read$/m);
    expect(plan).toContain('gh api "repos/${{ github.repository }}/pulls/$PR_NUMBER" > "$RUNNER_TEMP/pr.json"');
    expect(plan).toContain("PR_STATE: ${{ runner.temp }}/pr.json");
  });
});

/**
 * The terminal journeys (#544 slice 1, #534): they drive the real CLI in a terminal, so they run
 * where they are relevant (#339): a change to an owner-facing terminal path or the harness, every
 * 0.x.0 release PR, a manual run. The costly platforms still wait for the landing candidate.
 */
describe("which heads run the terminal journeys", () => {
  const journeyOs = (input: PlanInput) => planCi(policy, input).journeys.map((r) => r.os).sort();
  const all = (policy.journeys?.run ?? []).map((r) => r.os).sort();

  it("a ready PR touching the terminal's code runs them on every platform; one that doesn't, on none", () => {
    expect(all).toEqual(Object.keys(policy.platforms).sort());
    for (const file of ["src/cli/app.ts", "src/tui/model.ts", "src/owner/waiting.ts", "src/output/sink.ts", "src/update/keeper.ts", "test/journeys/driver.ts", "scripts/journeys/tmux-capture.sh"]) expect(journeyOs(pr({ changed: [file] })), file).toEqual(all);
    for (const file of ["src/streams/next.ts", "docs/guide/sandbox.md", "src/ledger/ledger.ts"]) expect(journeyOs(pr({ changed: [file] })), file).toEqual([]);
    // A push to main has had its PR's journeys already.
    expect(journeyOs({ event: "push", changed: ["src/cli/app.ts"] })).toEqual([]);
  });

  it("a draft touching the terminal runs them on the cheap platform only, until it is a landing candidate", () => {
    const light = Object.entries(policy.platforms).filter(([, p]) => !p.costly).map(([os]) => os).sort();
    expect(journeyOs(pr({ draft: true, changed: ["src/cli/app.ts"] }))).toEqual(light);
  });

  it("each 0.x.0 release PR runs them in full, a patch release only when its change concerns them; a manual run always", () => {
    expect(journeyOs(pr({ headRef: "release/v0.7.0", changed: ["CHANGELOG.md", "package.json"] }))).toEqual(all);
    expect(journeyOs(pr({ headRef: "release/v0.6.1", changed: ["CHANGELOG.md"] }))).toEqual([]);
    expect(journeyOs({ event: "workflow_dispatch" })).toEqual(all);
    // The plan job reads the branch from the run's own context, never the event payload (#476).
    const files: Record<string, string | undefined> = { ".github/ci-plan.json": JSON.stringify(policy), "c.txt": "M\0CHANGELOG.md\0", "l.txt": "+x\n", "pr.json": prJson(false, []) };
    const r = runPlan({ EVENT_NAME: "pull_request", CHANGED_FILES: "c.txt", CHANGED_LINES: "l.txt", PR_STATE: "pr.json", HEAD_REF: "release/v0.7.0" }, (f) => files[f]);
    expect(JSON.parse(r.outputs.find((o) => o.startsWith("journeys="))!.slice(9))).toHaveLength(all.length);
    expect(r.summary.join("\n")).toContain("release/v0.7.0 is a release that runs every journey");
    const plan = workflow.split(/^ {2}(?=[a-z-]+:\n)/m).find((j) => j.startsWith("plan:"))!;
    expect(plan).toContain("HEAD_REF: ${{ github.head_ref }}");
  });

  it("a change that can't be read runs them: unknown never skips", () => {
    expect(journeyOs(pr({ changed: undefined }))).toEqual(all);
  });

  it("the journeys job runs only when planned, and keeps its screens", () => {
    const job = workflow.split(/^ {2}(?=[a-z-]+:\n)/m).find((j) => j.startsWith("journeys:"))!;
    expect(job).toMatch(/^ {4}if: needs\.plan\.outputs\.journeys != '\[\]'$/m);
    expect(job).toContain("npm run test:journeys");
    // Its timeout comes from the plan, where the #412 guard (test/env/time-budget.test.ts) reads it.
    expect(job).toContain("timeout-minutes: ${{ matrix.timeout }}");
    for (const r of policy.journeys?.run ?? []) expect(Number.isInteger(r.timeout), r.os).toBe(true);
    expect(job).toContain("actions/upload-artifact");
  });
});

describe("the policy and the workflow agree", () => {
  it("the repository's policy can plan safely, and a broken one is refused", () => {
    expect(policyProblem(policy)).toBeUndefined();
    const allCostly: Policy = { ...policy, platforms: Object.fromEntries(Object.keys(policy.platforms).map((os) => [os, { costly: "x" }])) };
    expect(policyProblem(allCostly)).toMatch(/no test job is on a platform marked cheap/);
    expect(policyProblem({ ...policy, required: [...policy.required, "freebsd · Node 22"] })).toMatch(/never report the required checks freebsd · Node 22/);
  });

  it("the not-ready label is the one Orchid sets", () => {
    expect(policy.notReadyLabel).toBe(NOT_READY_LABEL);
  });

  it("ci.yml names its jobs as checkNames does, and takes every matrix from the plan", () => {
    expect(workflow).toContain("name: ${{ matrix.os }} · Node ${{ matrix.node }}${{ matrix.shards > 1 && format(' · part {0} of {1}', matrix.shard, matrix.shards) || '' }}");
    expect(workflow).toContain('PREFIX: "${{ matrix.os }} · Node ${{ matrix.node }} · part "');
    expect(workflow).toContain("name: Guarantee probes · ${{ matrix.os }}");
    expect(workflow).toContain("name: README install · ${{ matrix.os }} · Node ${{ matrix.node }}");
    expect(workflow).toContain("name: Terminal journeys · ${{ matrix.os }} · Node ${{ matrix.node }}");
    for (const out of ["test", "parts", "probes", "readme", "journeys"]) expect(workflow).toContain(`include: \${{ fromJSON(needs.plan.outputs.${out}) }}`);
    // No static operating-system list is left to run a costly job behind the plan's back.
    expect(workflow).not.toMatch(/^\s+os: \[/m);
    expect(workflow).not.toMatch(/^\s+- os: /m);
  });

  it("a job that reports a required check never runs and skips: only the empty-matrix guard may hold it back", () => {
    const jobs = workflow.split(/^ {2}(?=[a-z-]+:\n)/m).slice(1);
    const job = (id: string) => jobs.find((j) => j.startsWith(`${id}:`))!;
    // The test job has no condition: when planned, it runs.
    expect(job("test")).not.toMatch(/^ {4}if:/m);
    // The parts check is not started at all when it has no parts (no matrix entry, so no required name).
    expect(job("parts")).toMatch(/^ {4}if: always\(\) && needs\.plan\.result == 'success' && needs\.plan\.outputs\.parts != '\[\]'$/m);
    // No step of either one is skipped by platform or event, beyond what the old workflow did on Linux.
    expect(workflow).toMatch(/types: \[opened, synchronize, reopened, ready_for_review, unlabeled\]/);
    expect(workflow).toContain("git diff --name-status -z -M HEAD^1 HEAD");
  });

  it("globs match as the policy means them", () => {
    expect(globRegExp(".github/**").test(".github/workflows/ci.yml")).toBe(true);
    expect(globRegExp("**/*.ps1").test("a/b/x.ps1")).toBe(true);
    expect(globRegExp("**/*.ps1").test("x.ps1")).toBe(true);
    expect(globRegExp("tsconfig*.json").test("tsconfig.build.json")).toBe(true);
    expect(globRegExp("src/text/**").test("src/textual/a.ts")).toBe(false);
    expect(globRegExp("package.json").test("packageXjson")).toBe(false);
  });
});
