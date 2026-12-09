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
 * Bug class ended: a required check that passes because it was skipped. A deferred job is left
 * out of the matrix, so its check never reports on that head and the merge waits for it; it is
 * never a job that runs and skips (GitHub counts a skipped required check as passed). Nothing
 * here names an operating system or a job: cost and relevance come from the project's file.
 */
import { appendFileSync, readFileSync, statSync } from "node:fs";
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
}

export interface PlanInput {
  event: string;
  /** For a pull request: whether it is a draft, and its labels. */
  draft?: boolean;
  labels?: string[];
  /** The files the change touches, or undefined when they could not be read (then every platform is relevant). */
  changed?: string[];
  /** The added and removed lines of the change, or undefined when they could not be read. */
  lines?: string[];
  /**
   * The whole text of each changed file that exists on the head, by path: a platform's marker
   * anywhere in a changed file makes the change relevant to it (an edit inside a Windows-only
   * branch need not name Windows on the changed line). A file that could not be read is missing.
   */
  contents?: Record<string, string>;
  /** CI has no other run queued or running, so an early costly run takes nothing from anyone. */
  idle?: boolean;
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

/** Whether the head is ready to land: anything but an open PR marked as still being worked on. */
export function isCandidate(policy: Policy, input: PlanInput): boolean {
  if (input.event !== "pull_request") return true;
  return !input.draft && !(input.labels ?? []).includes(policy.notReadyLabel);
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
  for (const marker of p?.markers ?? []) {
    if (input.lines.some((l) => l.includes(marker))) return `a changed line names ${marker}`;
    const inFile = Object.entries(input.contents ?? {}).find(([, text]) => text.includes(marker));
    if (inFile) return `${inFile[0]} names ${marker}`;
  }
  return undefined;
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
  const test = policy.test.filter((t) => on(t.os)).flatMap((t) => Array.from({ length: t.shards }, (_, i) => ({ os: t.os, node: t.node, shard: i + 1, shards: t.shards, timeout: t.timeout })));
  return {
    candidate,
    run,
    deferred,
    test,
    parts: policy.test.filter((t) => on(t.os) && t.shards > 1).map((t) => ({ os: t.os, node: t.node, shards: t.shards })),
    probes: policy.probes.filter((p) => on(p.os)),
    readme: policy.readme.filter((r) => on(r.os)),
  };
}

/** The checks a plan reports, named as ci.yml names its jobs. */
export function checkNames(plan: Plan): string[] {
  return [
    ...plan.test.map((t) => `${t.os} · Node ${t.node}${t.shards > 1 ? ` · part ${t.shard} of ${t.shards}` : ""}`),
    ...plan.parts.map((p) => `${p.os} · Node ${p.node}`),
    ...plan.probes.map((p) => `Guarantee probes · ${p.os}`),
    ...plan.readme.map((r) => `README install · ${r.os} · Node ${r.node}`),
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
 * `git diff --name-status -M` lines as paths: both sides of a rename or copy, so a file moved out
 * of a platform's folder still counts as a change there.
 */
export function changedPaths(nameStatus: string[]): string[] {
  return [...new Set(nameStatus.flatMap((l) => l.split("\t").slice(1)).filter(Boolean))];
}

/** What the plan job reads, from its environment and the checkout; `read` gives a file's text or undefined. */
export function planInput(env: Record<string, string | undefined>, read: (file: string) => string | undefined): PlanInput {
  let labels: string[] = [];
  try {
    labels = JSON.parse(env.PR_LABELS || "[]") as string[];
  } catch {
    labels = [];
  }
  const lines = (file: string | undefined) => (file === undefined ? undefined : read(file)?.split("\n").filter(Boolean));
  const status = lines(env.CHANGED_FILES);
  const changed = status && changedPaths(status);
  const contents: Record<string, string> = {};
  for (const f of changed ?? []) {
    const text = read(f);
    if (text !== undefined) contents[f] = text;
  }
  return { event: env.EVENT_NAME ?? "", draft: env.PR_DRAFT === "true", labels, changed, lines: lines(env.CHANGED_LINES), contents, idle: env.CI_IDLE === "true" };
}

/** A file's text, or undefined when it is missing, not a file, or too large to be source (2 MB). */
function readText(file: string): string | undefined {
  try {
    const st = statSync(file);
    return st.isFile() && st.size <= 2_000_000 ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/** The plan job: inputs from the environment, outputs to GITHUB_OUTPUT, the why to the job summary. */
export function runPlan(env: Record<string, string | undefined>, read: (file: string) => string | undefined = readText): { outputs: string[]; summary: string[]; problem?: string } {
  const policy = JSON.parse(read(env.CI_PLAN_POLICY ?? ".github/ci-plan.json") ?? "null") as Policy;
  const problem = policyProblem(policy);
  if (problem) return { outputs: [], summary: [], problem: `.github/ci-plan.json: ${problem}.` };
  const input = planInput(env, read);
  const plan = planCi(policy, input);
  const outputs = [`test=${JSON.stringify(plan.test)}`, `parts=${JSON.stringify(plan.parts)}`, `probes=${JSON.stringify(plan.probes)}`, `readme=${JSON.stringify(plan.readme)}`];
  const summary = [
    `### Which checks run on this head`,
    plan.candidate ? "This head is a landing candidate: every job runs." : `This head is still being worked on (${input.draft ? "a draft" : `labelled "${policy.notReadyLabel}"`}).`,
    ...Object.entries(plan.run).map(([p, why]) => `- ${p}: runs (${why})`),
    ...Object.entries(plan.deferred).map(([p, why]) => `- ${p}: waits. ${why}`),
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
