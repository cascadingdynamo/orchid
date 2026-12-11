/**
 * Which CI jobs run on a head (#339 P4, #260): the plan job of .github/workflows/ci.yml runs this
 * with Node's own TypeScript support, before `npm ci`, so it imports nothing but Node.
 *
 * The rule, in one place: the expensive checks wait until a head is ready to land, and the cheap
 * ones run on every push. A platform the project marks costly in .github/ci-plan.json still runs
 * early when the change is relevant to it (its paths, or a changed line naming it), when CI has
 * nothing else to do, or when the head is a landing candidate. A candidate is every head except an
 * open PR that is a draft or carries the not-ready label (Orchid sets that label while the PR's
 * head is going back for fixes: src/streams/verify-stage.ts). So the final head of every PR, a
 * push to main and a manual run get every job.
 *
 * The PR's draft state and labels are read when the plan runs (the workflow writes the pulls API's
 * answer to a file), never taken from the event that started the run (#476): two runs of one
 * branch share a concurrency group, and the one that survives can carry an event from before the
 * PR was marked ready. A state that can't be read counts as a landing candidate: costly, never wrong.
 *
 * Bug class ended: a required check that passes because it was skipped. A deferred job is left
 * out of the matrix, so its check never reports on that head and the merge waits for it; it is
 * never a job that runs and skips (GitHub counts a skipped required check as passed). Nothing
 * here names an operating system or a job: cost and relevance come from the project's file.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface Policy {
  notReadyLabel: string;
  /** The checks branch protection requires: a candidate head must report each one. */
  required: string[];
  /** Changes that concern every platform (CI itself, the toolchain). */
  everyPlatform: string[];
  platforms: Record<string, { costly: false | string; paths?: string[]; markers?: string[] }>;
  test: { os: string; node: string; shards: number; timeout: number }[];
  probes: { os: string }[];
  readme: { os: string; node: string }[];
  /**
   * The terminal journeys (#544, #534): a suite that drives the real CLI in a terminal. It runs only
   * where it is relevant: a change to one of `paths`, a release branch matching `releaseBranch`
   * (the 0.x.0 releases), or a manual run. Each platform still waits for a landing candidate when
   * the project marks it costly, as the test jobs do.
   */
  journeys?: { paths: string[]; releaseBranch: string; run: { os: string; node: string; timeout: number }[] };
}

export interface PlanInput {
  event: string;
  /**
   * For a pull request: whether it is a draft, and its labels, as they are now. Undefined when they
   * could not be read, and then the head counts as a landing candidate.
   */
  draft?: boolean;
  labels?: string[];
  /** The files the change touches, or undefined when they could not be read (then every platform is relevant). */
  changed?: string[];
  /** The added and removed lines of the change, or undefined when they could not be read. */
  lines?: string[];
  /** CI has no other run queued or running, so an early costly run takes nothing from anyone. */
  idle?: boolean;
  /** The branch a pull request comes from (a release PR's is release/<tag>), if any. */
  headRef?: string;
}

export interface Plan {
  candidate: boolean;
  /** Platforms whose jobs run on this head, with why. */
  run: Record<string, string>;
  /** Costly platforms left for the landing candidate, with why. */
  deferred: Record<string, string>;
  test: { os: string; node: string; shard: number; shards: number; timeout: number }[];
  /** The checks that join a split test run's parts under the name branch protection requires. */
  parts: { os: string; node: string; shards: number }[];
  probes: { os: string }[];
  readme: { os: string; node: string }[];
  /** The terminal journey jobs, when the journeys concern this head. */
  journeys: { os: string; node: string; timeout: number }[];
  /** Why the journeys run on this head, or why they don't. */
  journeysWhy: string;
}

/** A path glob (`**` any folders, `*` within one name) as a regular expression. */
export function globRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const matches = (globs: string[] | undefined, file: string) => (globs ?? []).some((g) => globRegExp(g).test(file));

/** Whether the head is ready to land: anything but an open PR marked as still being worked on. A PR whose state is unknown is a candidate. */
export function isCandidate(policy: Policy, input: PlanInput): boolean {
  if (input.event !== "pull_request") return true;
  if (input.draft === undefined || input.labels === undefined) return true;
  return !input.draft && !input.labels.includes(policy.notReadyLabel);
}

/** Why a costly platform's checks are relevant to this change now, or undefined when they can wait. */
export function relevance(policy: Policy, platform: string, input: PlanInput): string | undefined {
  if (!input.changed) return "the changed files could not be read";
  const every = input.changed.find((f) => matches(policy.everyPlatform, f));
  if (every) return `${every} concerns every platform`;
  const p = policy.platforms[platform];
  const file = input.changed.find((f) => matches(p?.paths, f));
  if (file) return `${file} is ${platform}-specific`;
  if (!input.lines) return "the changed lines could not be read";
  for (const marker of p?.markers ?? []) if (input.lines.some((l) => l.includes(marker))) return `a changed line names ${marker}`;
  return undefined;
}

/** Why the terminal journeys concern this head, or undefined when they don't. */
export function journeysRelevance(policy: Policy, input: PlanInput): string | undefined {
  const j = policy.journeys;
  if (!j) return undefined;
  if (input.event === "workflow_dispatch") return "a manual run runs every suite";
  if (input.headRef && new RegExp(j.releaseBranch).test(input.headRef)) return `${input.headRef} is a release that runs every journey`;
  if (input.event !== "pull_request") return undefined;
  if (!input.changed) return "the changed files could not be read";
  const file = input.changed.find((f) => matches(j.paths, f));
  return file ? `${file} is on a journey's path` : undefined;
}

export function planCi(policy: Policy, input: PlanInput): Plan {
  const candidate = isCandidate(policy, input);
  const run: Record<string, string> = {};
  const deferred: Record<string, string> = {};
  for (const [platform, p] of Object.entries(policy.platforms)) {
    if (!p.costly) run[platform] = "cheap: runs on every head";
    else if (candidate) run[platform] = "the head is a landing candidate";
    else {
      const why = relevance(policy, platform, input);
      if (why) run[platform] = why;
      else if (input.idle) run[platform] = "CI has nothing else queued or running";
      else deferred[platform] = `${p.costly} It runs once the head is a landing candidate.`;
    }
  }
  // A platform the file does not describe is never deferred: only the project's own say defers.
  const on = (os: string) => !(os in deferred);
  const journeysWhy = journeysRelevance(policy, input);
  const test = policy.test.filter((t) => on(t.os)).flatMap((t) => Array.from({ length: t.shards }, (_, i) => ({ os: t.os, node: t.node, shard: i + 1, shards: t.shards, timeout: t.timeout })));
  return {
    candidate,
    run,
    deferred,
    test,
    parts: policy.test.filter((t) => on(t.os) && t.shards > 1).map((t) => ({ os: t.os, node: t.node, shards: t.shards })),
    probes: policy.probes.filter((p) => on(p.os)),
    readme: policy.readme.filter((r) => on(r.os)),
    journeys: journeysWhy ? (policy.journeys?.run ?? []).filter((r) => on(r.os)) : [],
    journeysWhy: journeysWhy ?? "no change on a journey's path, and not a release",
  };
}

/** The checks a plan reports, named as ci.yml names its jobs. */
export function checkNames(plan: Plan): string[] {
  return [
    ...plan.test.map((t) => `${t.os} · Node ${t.node}${t.shards > 1 ? ` · part ${t.shard} of ${t.shards}` : ""}`),
    ...plan.parts.map((p) => `${p.os} · Node ${p.node}`),
    ...plan.probes.map((p) => `Guarantee probes · ${p.os}`),
    ...plan.readme.map((r) => `README install · ${r.os} · Node ${r.node}`),
    ...plan.journeys.map((r) => `Terminal journeys · ${r.os} · Node ${r.node}`),
  ];
}

/** Why a policy can't plan safely, or undefined: every head must run some test job. */
export function policyProblem(policy: Policy): string | undefined {
  const cheap = policy.test.filter((t) => policy.platforms[t.os]?.costly === false);
  if (!cheap.length) return "no test job is on a platform marked cheap, so a deferred head would run no test at all";
  const known = new Set(checkNames(planCi(policy, { event: "push" })));
  const missing = policy.required.filter((r) => !known.has(r));
  if (missing.length) return `a landing candidate would never report the required checks ${missing.join(", ")}`;
  return undefined;
}

/**
 * `git diff --name-status -z -M` output as paths: NUL-separated, so a name with a tab, a newline or
 * non-ASCII letters parses as it is. Both sides of a rename or copy count, so a file moved out of a
 * platform's folder still counts as a change there.
 */
export function changedPaths(nameStatusZ: string): string[] {
  const t = nameStatusZ.split("\0");
  const out: string[] = [];
  for (let i = 0; i < t.length; ) {
    const status = t[i++];
    if (!status) continue;
    const sides = /^[RC]/.test(status) ? 2 : 1;
    out.push(...t.slice(i, i + sides).filter(Boolean));
    i += sides;
  }
  return [...new Set(out)];
}

/**
 * A pull request's draft state and label names from the pulls API's JSON (`gh api
 * repos/<repo>/pulls/<n>`), or undefined when the text is missing or not that shape.
 */
export function prState(json: string | undefined): { draft: boolean; labels: string[] } | undefined {
  if (!json) return undefined;
  let pr: unknown;
  try {
    pr = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof pr !== "object" || pr === null) return undefined;
  const { draft, labels } = pr as { draft?: unknown; labels?: unknown };
  if (typeof draft !== "boolean" || !Array.isArray(labels)) return undefined;
  const names = labels.map((l: unknown) => (typeof l === "object" && l !== null ? (l as { name?: unknown }).name : undefined));
  if (!names.every((n): n is string => typeof n === "string")) return undefined;
  return { draft, labels: names };
}

/** What the plan job reads: `read` gives one of its own files (the policy, the PR, the diff in the runner's temp folder). */
export function planInput(env: Record<string, string | undefined>, read: (file: string) => string | undefined): PlanInput {
  const pr = env.EVENT_NAME === "pull_request" && env.PR_STATE !== undefined ? prState(read(env.PR_STATE)) : undefined;
  const raw = env.CHANGED_FILES === undefined ? undefined : read(env.CHANGED_FILES);
  const linesText = env.CHANGED_LINES === undefined ? undefined : read(env.CHANGED_LINES);
  return { event: env.EVENT_NAME ?? "", draft: pr?.draft, labels: pr?.labels, changed: raw === undefined ? undefined : changedPaths(raw), lines: linesText?.split("\n").filter(Boolean), idle: env.CI_IDLE === "true", ...(env.HEAD_REF ? { headRef: env.HEAD_REF } : {}) };
}

function readOwn(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The plan job: inputs from the environment, outputs to GITHUB_OUTPUT, the why to the job summary. */
export function runPlan(env: Record<string, string | undefined>, read: (file: string) => string | undefined = readOwn): { outputs: string[]; summary: string[]; problem?: string } {
  const policy = JSON.parse(read(env.CI_PLAN_POLICY ?? ".github/ci-plan.json") ?? "null") as Policy;
  const problem = policyProblem(policy);
  if (problem) return { outputs: [], summary: [], problem: `.github/ci-plan.json: ${problem}.` };
  const input = planInput(env, read);
  const plan = planCi(policy, input);
  const outputs = [`test=${JSON.stringify(plan.test)}`, `parts=${JSON.stringify(plan.parts)}`, `probes=${JSON.stringify(plan.probes)}`, `readme=${JSON.stringify(plan.readme)}`, `journeys=${JSON.stringify(plan.journeys)}`];
  const summary = [
    `### Which checks run on this head`,
    plan.candidate
      ? input.event === "pull_request" && (input.draft === undefined || input.labels === undefined)
        ? "The PR's draft state and labels could not be read, so this head counts as a landing candidate: every job runs."
        : "This head is a landing candidate: every job runs."
      : `This head is still being worked on (${input.draft ? "a draft" : `labelled "${policy.notReadyLabel}"`}).`,
    ...Object.entries(plan.run).map(([p, why]) => `- ${p}: runs (${why})`),
    ...Object.entries(plan.deferred).map(([p, why]) => `- ${p}: waits. ${why}`),
    `- Terminal journeys: ${plan.journeys.length ? `run on ${plan.journeys.map((r) => r.os).join(", ")}` : "not run"} (${plan.journeysWhy})`,
  ];
  return { outputs, summary };
}

function main(): void {
  const r = runPlan(process.env);
  if (r.problem) {
    console.log(`::error::${r.problem}`);
    process.exit(1);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, r.outputs.join("\n") + "\n");
  console.log(r.summary.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, r.summary.join("\n") + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
