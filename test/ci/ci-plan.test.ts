import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { changedPaths, checkNames, globRegExp, planCi, planInput, policyProblem, READ_CAP, readChangedFile, runPlan, type PlanInput, type Policy } from "../../scripts/ci-plan.js";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tempDir } from "../helpers.js";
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

  it("a marker anywhere in a changed file counts, not only on the changed line (review of #445)", () => {
    const real = (f: string) => readFileSync(path.join(root, f), "utf8");
    // An edit to DEVICE_NAME's pattern: the changed line names no platform, the file does.
    const device = planCi(policy, notReady({ changed: ["src/authority/paths.ts"], lines: ["-const DEVICE_NAME = /^(con|prn)$/i;", "+const DEVICE_NAME = /^(con|prn|aux)$/i;"], contents: { "src/authority/paths.ts": real("src/authority/paths.ts") } }));
    expect(device.run["windows-latest"]).toMatch(/src\/authority\/paths\.ts names/);
    // The separator a glob splits on.
    const glob = planCi(policy, notReady({ changed: ["src/shell/glob.ts"], lines: ["+  const parts = pattern.split(sep).filter(Boolean);"], contents: { "src/shell/glob.ts": real("src/shell/glob.ts") } }));
    expect(glob.run["windows-latest"]).toMatch(/src\/shell\/glob\.ts names/);
    // A test that runs only on Windows.
    const onlyWin = 'it.runIf(process.platform === "win32")("reads a drive path", () => {\n  expect(read("C:/x")).toBe("x");\n});\n';
    const test = planCi(policy, notReady({ changed: ["test/fs/drive.test.ts"], lines: ['+  expect(read("C:/x")).toBe("x");'], contents: { "test/fs/drive.test.ts": onlyWin } }));
    expect(test.run["windows-latest"]).toContain("win32");
    // A file that names no platform still waits.
    expect(Object.keys(planCi(policy, notReady({ contents: { "src/streams/next.ts": "export const a = 1;\n" } })).deferred).sort()).toEqual([...costly].sort());
  });

  it("a rename out of a platform's folder counts on both sides", () => {
    expect(changedPaths("M\0src/a.ts\0R087\0src/fs/holder.ts\0src/proc/holder.ts\0D\0src/old.ts\0")).toEqual(["src/a.ts", "src/fs/holder.ts", "src/proc/holder.ts", "src/old.ts"]);
    // -z: a name with a tab, a newline or non-ASCII letters is one path, as git wrote it.
    expect(changedPaths("M\0docs/a\tb.md\0A\0src/fs/Grüße\nx.ts\0C75\0src/x.ts\0src/fs/y.ts\0")).toEqual(["docs/a\tb.md", "src/fs/Grüße\nx.ts", "src/x.ts", "src/fs/y.ts"]);
    const files: Record<string, string> = { "changed.txt": "R100\0src/fs/holder.ts\0src/proc/holder.ts\0", "lines.txt": "" };
    const input = planInput({ EVENT_NAME: "pull_request", PR_LABELS: JSON.stringify([policy.notReadyLabel]), CHANGED_FILES: "changed.txt", CHANGED_LINES: "lines.txt" }, (f) => files[f]);
    expect(input.changed).toEqual(["src/fs/holder.ts", "src/proc/holder.ts"]);
    expect(planCi(policy, input).run["windows-latest"]).toContain("src/fs/holder.ts");
  });

  it("the plan job: a diff file that is missing means the change can't be read, so nothing waits", () => {
    const repo = (f: string) => (f === ".github/ci-plan.json" ? JSON.stringify(policy) : undefined);
    const env = { EVENT_NAME: "pull_request", PR_DRAFT: "false", PR_LABELS: JSON.stringify([policy.notReadyLabel]), CHANGED_FILES: "/nowhere/changed.txt", CHANGED_LINES: "/nowhere/lines.txt" };
    const r = runPlan(env, repo);
    expect(r.problem).toBeUndefined();
    const test = JSON.parse(r.outputs.find((o) => o.startsWith("test="))!.slice(5)) as { os: string }[];
    expect([...new Set(test.map((t) => t.os))].sort()).toEqual(Object.keys(policy.platforms).sort());
    // Only the file list missing, the lines read: still nothing waits.
    const linesOnly = runPlan({ ...env, CHANGED_LINES: "l.txt" }, (f) => (f === "l.txt" ? "+const a = 1;\n" : repo(f)));
    expect(JSON.parse(linesOnly.outputs.find((o) => o.startsWith("parts="))!.slice(6))).not.toEqual([]);
    // With both files read and naming nothing, the costly platforms wait, and the summary says why.
    const files: Record<string, string> = { ".github/ci-plan.json": JSON.stringify(policy), "c.txt": "M\0src/streams/next.ts\0", "l.txt": "+const a = 1;\n", "src/streams/next.ts": "export const a = 1;\n" };
    const read = runPlan({ ...env, CHANGED_FILES: "c.txt", CHANGED_LINES: "l.txt" }, (f) => files[f]);
    expect(JSON.parse(read.outputs.find((o) => o.startsWith("parts="))!.slice(6))).toEqual([]);
    expect(read.summary.join("\n")).toMatch(/windows-latest: waits/);
    expect(runPlan({ ...env, CI_PLAN_POLICY: "p.json" }, (f) => (f === "p.json" ? JSON.stringify({ ...policy, required: ["x"] }) : undefined)).problem).toMatch(/never report the required checks x/);
  });

  it("a changed path is read only as a regular file inside the checkout, never through a symlink (review of #445)", () => {
    const base = tempDir();
    const root = path.join(base, "checkout");
    const outside = path.join(base, "outside");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "secret.ts"), 'if (process.platform === "win32") leak();\n');
    writeFileSync(path.join(root, "src", "ok.ts"), 'const sep = process.platform === "win32" ? "\\\\" : "/";\n');
    expect(readChangedFile("src/ok.ts", root)).toContain("win32");
    // A changed path that is itself a symlink to a file outside.
    symlinkSync(path.join(outside, "secret.ts"), path.join(root, "src", "link.ts"));
    expect(readChangedFile("src/link.ts", root)).toBeUndefined();
    // Any symlink is skipped, even one that stays inside the checkout.
    symlinkSync(path.join(root, "src", "ok.ts"), path.join(root, "src", "inner.ts"));
    expect(readChangedFile("src/inner.ts", root)).toBeUndefined();
    // A deleted or renamed path under a folder the PR replaced with a symlink that leads outside.
    symlinkSync(outside, path.join(root, "fs"));
    expect(readChangedFile("fs/secret.ts", root)).toBeUndefined();
    // Outside by name, and not a regular file.
    expect(readChangedFile("../outside/secret.ts", root)).toBeUndefined();
    expect(readChangedFile("src", root)).toBeUndefined();
    expect(readChangedFile("src/missing.ts", root)).toBeUndefined();
  });

  it("more changed text than the plan reads counts as relevant to every platform, and says why", () => {
    const big = "x".repeat(READ_CAP / 4);
    const files: Record<string, string> = { ".github/ci-plan.json": JSON.stringify(policy), "c.txt": ["a", "b", "c", "d", "e"].map((n) => `M\0src/${n}.ts\0`).join(""), "l.txt": "+x\n" };
    const r = runPlan({ EVENT_NAME: "pull_request", PR_LABELS: JSON.stringify([policy.notReadyLabel]), CHANGED_FILES: "c.txt", CHANGED_LINES: "l.txt" }, (f) => files[f], () => big);
    expect(JSON.parse(r.outputs.find((o) => o.startsWith("parts="))!.slice(6))).not.toEqual([]);
    expect(r.summary.join("\n")).toMatch(/windows-latest: runs \(the changed files hold more than 16 MB of text/);
    // Under the cap, the same change waits.
    const small = runPlan({ EVENT_NAME: "pull_request", PR_LABELS: JSON.stringify([policy.notReadyLabel]), CHANGED_FILES: "c.txt", CHANGED_LINES: "l.txt" }, (f) => files[f], () => "x");
    expect(JSON.parse(small.outputs.find((o) => o.startsWith("parts="))!.slice(6))).toEqual([]);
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
    for (const t of sharded) expect(plan.test.filter((x) => x.os === t.os && x.node === t.node).map((x) => x.shard)).toEqual(Array.from({ length: t.shards }, (_, i) => i + 1));
  });

  it("nothing in the planner names an operating system or a job: cost and relevance are the project's file", () => {
    const src = readFileSync(path.join(root, "scripts", "ci-plan.ts"), "utf8").replace(/\/\*\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(src).not.toMatch(/ubuntu|windows|macos|darwin|win32/i);
    // Another project's file, with other platforms, plans the same way.
    const other: Policy = { notReadyLabel: "wip", required: ["linux", "gpu"], everyPlatform: [], platforms: { linux: { costly: false }, gpu: { costly: "GPU runners are rented by the hour." } }, test: [{ os: "linux", node: "1", shards: 1, timeout: 5 }, { os: "gpu", node: "1", shards: 1, timeout: 5 }], probes: [], readme: [] };
    expect(planCi(other, { event: "pull_request", labels: ["wip"], changed: ["a.ts"], lines: [] }).deferred).toEqual({ gpu: "GPU runners are rented by the hour. It runs once the head is a landing candidate." });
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
    for (const out of ["test", "parts", "probes", "readme"]) expect(workflow).toContain(`include: \${{ fromJSON(needs.plan.outputs.${out}) }}`);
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
    expect(job("windows")).toMatch(/^ {4}if: always\(\) && needs\.plan\.result == 'success' && needs\.plan\.outputs\.parts != '\[\]'$/m);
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
