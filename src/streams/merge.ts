import { execGit } from "../git/daemon-git.js";
import { commitAt, currentBranch, isAncestor, remoteUrl, symbolicTarget, topLevel, trackedClean } from "../git/gate-read.js";
import { isMainPlace } from "../git/admin.js";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { samePlace, tryReal } from "../authority/real-path.js";
import path from "node:path";
import { creditLines, DEFAULT_ATTRIBUTION, VIA_ORCHID } from "../attribution/attribution.js";
import type { OrchidConfig } from "../config.js";
import { effectiveMode } from "../ledger/modes.js";
import { checksState, describeChecks, OPEN_THREADS, type PullRequestInfo, type PullRequests } from "../forge/pulls.js";
import { latestRuns, UnreadableChecks, type CheckRun, type CiSource } from "../github/ci.js";
import type { Ledger, Stream, Task } from "../ledger/ledger.js";
import { openWarnings } from "../ledger/warnings.js";
import { syncMadeKey } from "../ledger/task-ids.js";
import { awaitingMerge, holdsSlot } from "./next.js";
import { isSpikeStream, spikeNeverLands } from "./spike.js";
import { afterRevertLanded, baseOf, gitWorkProbe, remoteOf, tasksInBranch } from "./landed.js";
import { savedPr } from "./work-state.js";
import { wantVerification } from "./verify.js";
import { requestBlindReview } from "./blind-review.js";
import { clearWait, type Wait } from "./pressure.js";
import type { Actor } from "../authority/actor.js";
import { verifiedBase } from "../authority/real-base.js";
import { GIT_OUTPUT, readText } from "../text/lines.js";

/**
 * How a stream lands on main (issue #45, ADRs #46 and #47): only as a PR on the forge, merged
 * by Orchid once the required CI checks on the PR's head are green and the stream's tasks are
 * done. Agents never get gh; `orchid stream pr` and `orchid stream merge` do the forge work.
 */

/** What the landing rules read; prRequired and friends need only the first part. */
type LandingConfig = Partial<Pick<OrchidConfig, "merge" | "github" | "forge" | "release">>;
type Config = LandingConfig & Pick<OrchidConfig, "enforcement" | "gates"> & Partial<Pick<OrchidConfig, "attribution">>;

/** Files that mean the repository runs CI on its forge. */
export const CI_PATHS = [".github/workflows", ".gitlab-ci.yml", ".forgejo/workflows", ".gitea/workflows", ".woodpecker.yml", ".woodpecker"];

/**
 * A git write (fetch, update-ref, a fast-forward): whether it worked. Reads go through
 * src/git/gate-read.ts, where a failure is never an answer (#322).
 */
function gitDo(cwd: string, args: string[]): boolean {
  try {
    execGit(["-C", cwd, ...args], { cwd: cwd, stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/** The first CI file or folder (with a workflow in it) the repository has. */
export function ciFiles(root: string): string | undefined {
  for (const rel of CI_PATHS) {
    const file = path.join(root, rel);
    if (!existsSync(file)) continue;
    if (!statSync(file).isDirectory() || readdirSync(file).some((f) => /\.ya?ml$/.test(f))) return rel;
  }
  return undefined;
}

export { baseOf, remoteOf };

/**
 * Whether streams must land through a PR: `merge.requirePr` when set, else on when the
 * repository has a remote, a forge and CI, since only then is there CI a local merge skips.
 */
/** `unsure`: git could not be read, so the answer is the safe guess, not git's (never keep it). */
export function prRequired(root: string, config: Omit<LandingConfig, "release"> & Parameters<typeof remoteOf>[0]): { on: boolean; why: string; unsure?: true } {
  const set = config.merge?.requirePr;
  if (typeof set === "boolean") return { on: set, why: `merge.requirePr is ${set}` };
  const remote = remoteOf(config);
  const url = remoteUrl(root, remote);
  // A remote git can't read is not "no remote": that would land work without the CI a PR runs (#322).
  if (!url.ok) return { on: true, why: `${url.why}, so Orchid can't tell whether it runs CI`, unsure: true };
  if (!url.out) return { on: false, why: `no ${remote} remote` };
  if (!config.github?.repo && !config.forge) return { on: false, why: "no forge (github.repo is not set)" };
  const ci = ciFiles(root);
  if (!ci) return { on: false, why: "no CI files" };
  return { on: true, why: `the ${remote} remote runs CI (${ci})` };
}

/**
 * Whether finished work lands on local main, on the owner's yes (src/streams/local-land.ts): never
 * in a project that names a forge, unless the owner set `merge.requirePr` to false. prRequired
 * alone can't say: it looks for CI files in the checkout, and the owner's branch may have none.
 */
export function landsLocally(root: string, config: Parameters<typeof prRequired>[1]): boolean {
  return !prRequired(root, config).on && (config.merge?.requirePr === false || !(config.github?.repo || config.forge));
}

export interface PrLinks {
  closes: number[];
  plans: string[];
  decisions: number[];
}

/** The stream's tasks that still count (dropped ones don't). */
export function streamTasks(ledger: Ledger, stream: string): Task[] {
  return ledger.streamTasks(stream).filter((t) => t.status !== "dropped");
}

/**
 * What the stream's PR must link: the issue of each task whose work is on the branch (done or
 * being verified; a task only routed here would be closed undone), each task's plan, and each
 * decision filed for its tasks (`orchid adr add --task`) or named in its plan as "ADR #n".
 */
export function prLinks(ledger: Ledger, root: string, orchidDir: string, stream: string, config: LandingConfig = {}): PrLinks {
  const tasks = streamTasks(ledger, stream);
  const ids = new Set(tasks.map((t) => t.id));
  const decisions = new Set<number>();
  for (const e of ledger.listEvents({ kind: "adr.filed", limit: 100_000 })) {
    const issue = Number(e.payload.issue);
    if (Number.isInteger(issue) && issue > 0 && ids.has(String(e.payload.task))) decisions.add(issue);
  }
  const plans: string[] = [];
  for (const t of tasks) {
    const file = path.join(orchidDir, "plans", `${t.id}.md`);
    if (!existsSync(file)) continue;
    plans.push(path.relative(root, file).split(path.sep).join("/"));
    for (const m of readText(file).matchAll(/\bADR #(\d+)\b/g)) decisions.add(Number(m[1]));
  }
  const carried = tasksInBranch(ledger, stream, gitWorkProbe(root, remoteOf(config), baseOf(config)));
  const closes = [...new Set(carried.filter((t) => t.issue).map((t) => t.issue!))];
  return { closes: closes.sort((a, b) => a - b), plans, decisions: [...decisions].sort((a, b) => a - b) };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The link lines a PR body lacks, as they should be written. Empty when it has them all. */
export function missingLinks(body: string, links: PrLinks): string[] {
  return [
    ...links.closes.filter((n) => !new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+#${n}\\b`, "i").test(body)).map((n) => `Closes #${n}`),
    ...links.plans.filter((p) => !new RegExp(`^\\s*[-*]?\\s*Plan:\\s*\`?${escape(p)}`, "im").test(body)).map((p) => `Plan: ${p}`),
    ...links.decisions.filter((n) => !new RegExp(`Decision:\\s*#${n}\\b`, "i").test(body)).map((n) => `Decision: #${n}`),
  ];
}

const START = "<!-- orchid:links -->";
const END = "<!-- /orchid:links -->";

/**
 * The PR body: Orchid's part sits between markers and is rewritten on every `orchid stream pr`;
 * anything the owner wrote around it stays. `via` adds the "via Orchid" line (attribution.orchid)
 * inside the markers, so turning the switch off takes it out on the next update.
 */
export function prBody(tasks: Task[], links: PrLinks, existing = "", via = false): string {
  const ours = [
    START,
    ...tasks.map((t) => `- ${t.id}: ${t.title}`),
    "",
    ...links.closes.map((n) => `Closes #${n}`),
    ...links.plans.map((p) => `Plan: ${p}`),
    ...links.decisions.map((n) => `Decision: #${n}`),
    ...(via ? ["", VIA_ORCHID] : []),
    END,
  ].join("\n");
  const at = existing.indexOf(START);
  const end = existing.indexOf(END);
  if (at >= 0 && end > at) return existing.slice(0, at) + ours + existing.slice(end + END.length);
  return existing.trim() ? `${existing.trimEnd()}\n\n${ours}` : ours;
}

export function prTitle(stream: { id: string; display_name: string }, tasks: Task[]): string {
  const title = tasks.length === 1 ? `${tasks[0]!.title} (${tasks[0]!.id})` : `${stream.display_name || stream.id}: ${tasks.map((t) => t.title).join("; ") || "stream"}`;
  return title.length > 120 ? `${title.slice(0, 117)}...` : title;
}

const prKey = (stream: string) => `github.pr:${stream}`;

export { savedPr };

/** The stream's PR: the one saved on it, else the newest from its branch. */
export async function currentPr(ledger: Ledger, pulls: PullRequests, stream: string): Promise<PullRequestInfo | undefined> {
  const s = ledger.getStream(stream);
  const saved = savedPr(ledger, stream);
  const pr = saved ? await pulls.get(saved.number) : undefined;
  if (pr && (!s?.branch || pr.head === s.branch)) return pr;
  return s?.branch ? pulls.find(s.branch) : undefined;
}

export interface MergeEnv {
  ledger: Ledger;
  root: string;
  orchidDir: string;
  config: Config;
  pulls: PullRequests;
}

/**
 * Push the stream's branch (never forced) and open its PR, or update the open one. `warnings`
 * names credit lines left in the body that a switched-off attribution forbids.
 */
export async function openStreamPr(env: MergeEnv, stream: string): Promise<{ pr: PullRequestInfo; created: boolean; warnings: string[] }> {
  const { ledger, root, config, pulls } = env;
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  if (!s.branch) throw new Error(`Stream ${stream} has no branch. Set it with orchid stream update ${stream} --branch <branch>.`);
  if (s.status === "merged" || s.status === "dropped") throw new Error(`Stream ${stream} is ${s.status}.`);
  // Before the push: a spike's code never leaves this machine for main.
  const spike = spikeNeverLands(ledger, stream);
  if (spike) throw new Error(spike);
  const base = baseOf(config);
  if (s.branch === base) throw new Error(`Stream ${stream} is on ${base} itself; a PR needs a branch of its own.`);
  const remote = remoteOf(config);
  try {
    execGit(["-C", root, "push", remote, `refs/heads/${s.branch}:refs/heads/${s.branch}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const text = String((err as { stderr?: string }).stderr || (err as Error).message);
    const why = /non-fast-forward|fetch first|rejected/i.test(text) ? `${remote}/${s.branch} has commits this branch lacks. Merge them into the branch (never force-push), then rerun.` : text.trim().split(GIT_OUTPUT).slice(-3).join(" ");
    throw new Error(`Could not push ${s.branch} to ${remote}: ${why}`);
  }
  const tasks = streamTasks(ledger, stream);
  const links = prLinks(ledger, root, env.orchidDir, stream, config);
  const title = prTitle(s, tasks);
  const existing = await currentPr(ledger, pulls, stream);
  if (existing && existing.base !== base && existing.state === "open") throw new Error(`PR #${existing.number} for ${stream} goes into ${existing.base}, not ${base}. Change its base to ${base} on the forge, or close it, then rerun.`);
  // A merged PR that already holds the branch's head is done; an older one (later commits, or a
  // reused branch name) leaves work off main, so it gets a new PR.
  if (existing?.merged && !landedProblem(root, config, s.branch, existing)) throw new Error(`PR #${existing.number} for ${stream} is already merged with this branch's head. Record it with orchid stream merge ${stream}.`);
  let pr: PullRequestInfo;
  let created = false;
  const attribution = config.attribution ?? DEFAULT_ATTRIBUTION;
  const body = prBody(tasks, links, existing?.state === "open" ? existing.body : "", attribution.orchid);
  if (existing?.state === "open") {
    await pulls.update(existing.number, { title, body });
    pr = (await pulls.get(existing.number)) ?? existing;
  } else {
    pr = await pulls.create({ head: s.branch, base, title, body });
    created = true;
  }
  ledger.setSetting(prKey(stream), JSON.stringify({ number: pr.number, url: pr.url }));
  ledger.logEvent(created ? "stream.pr_opened" : "stream.pr_updated", { stream, pr: pr.number, url: pr.url });
  const credits = creditLines(body, attribution);
  if (credits.length) ledger.logEvent("gate.would_block", { gate: "attribution", stream, pr: pr.number, lines: credits.map((c) => c.text) });
  const warnings = credits.map((c) => `PR #${pr.number} body line ${c.line} ("${c.text.slice(0, 80)}") is a ${c.switch === "claude" ? "Claude Code" : "Orchid"} credit line, and attribution.${c.switch} is off. Edit it out of the PR description.`);
  return { pr, created, warnings };
}

/**
 * Why a PR does not put the stream's branch on main: it goes into another branch, it isn't
 * merged, or the branch has moved past what was merged (later commits, or an old PR from a
 * reused branch name). Undefined when the branch's head is on main.
 */
export function landedProblem(root: string, config: LandingConfig, branch: string, pr: PullRequestInfo, real?: string): string | undefined {
  const base = baseOf(config);
  if (pr.base !== base) return `PR #${pr.number} goes into ${pr.base}, not ${base}`;
  if (!pr.merged) return `PR #${pr.number} is not merged`;
  const at = commitAt(root, `refs/heads/${branch}`);
  if (!at.ok) return `${branch} can't be read (${at.why})`;
  const head = at.out;
  if (!head) return `${branch} does not exist in this checkout`;
  if (head === pr.headSha) return undefined;
  // With the base's real head from the forge (src/authority/real-base.ts), that decides.
  if (real) {
    const on = isAncestor(root, head, real);
    if (!on.ok) return `PR #${pr.number} merged ${pr.headSha?.slice(0, 7) ?? "an unknown commit"}, but ${branch} is at ${head.slice(0, 7)}, and Orchid can't tell whether that is on the forge's ${base}: ${on.why}`;
    return on.out ? undefined : `PR #${pr.number} merged ${pr.headSha?.slice(0, 7) ?? "an unknown commit"}, but ${branch} is at ${head.slice(0, 7)}, which is not on the forge's ${base} (${real.slice(0, 7)})`;
  }
  const remote = remoteOf(config);
  const fetched = gitDo(root, ["fetch", "-q", remote, base]);
  const on = isAncestor(root, head, `refs/remotes/${remote}/${base}`);
  if (on.ok && on.out) return undefined;
  if (!on.ok && fetched) return `PR #${pr.number} merged ${pr.headSha?.slice(0, 7) ?? "an unknown commit"}, but ${branch} is at ${head.slice(0, 7)}, and Orchid can't tell whether that is on ${remote}/${base}: ${on.why}`;
  if (!fetched) return `PR #${pr.number} merged ${pr.headSha?.slice(0, 7) ?? "an unknown commit"}, but ${branch} is at ${head.slice(0, 7)}, and fetching ${remote}/${base} to check whether it is on ${base} failed`;
  return `PR #${pr.number} merged ${pr.headSha?.slice(0, 7) ?? "an unknown commit"}, but ${branch} is at ${head.slice(0, 7)}, which is not on ${remote}/${base}`;
}

/**
 * Why `branch` is not on the default branch, or undefined when it is: its head is an ancestor of
 * the remote's default branch (fetched first) or, without a remote, the local one. Recording a
 * stream as merged by hand needs this even from the owner: the ledger must not say merged while
 * the work sits on a branch (a squash-merged PR goes through landedProblem instead).
 */
export function branchOffBase(root: string, config: LandingConfig, branch: string): string | undefined {
  const base = baseOf(config);
  const at = commitAt(root, `refs/heads/${branch}`);
  if (!at.ok) return `${branch} can't be read (${at.why})`;
  const head = at.out;
  if (!head) return `${branch} does not exist in this checkout`;
  const remote = remoteOf(config);
  gitDo(root, ["fetch", "-q", remote, base]);
  for (const ref of [`refs/remotes/${remote}/${base}`, `refs/heads/${base}`]) {
    const there = commitAt(root, ref);
    if (!there.ok) return `${ref} can't be read (${there.why})`;
    if (!there.out) continue;
    const on = isAncestor(root, head, there.out);
    if (!on.ok) return `Orchid can't tell whether ${branch} (${head.slice(0, 7)}) is on ${base}: ${on.why}`;
    return on.out ? undefined : `${branch} is at ${head.slice(0, 7)}, which is not on ${base}`;
  }
  return `there is no ${base} branch here to check against`;
}

/**
 * The pr_links gate on the real PR body: the refusal, a warning, or nothing. It blocks in block
 * or strict mode for the project, the stream or any of its tasks; `force` (the owner) lets a
 * block through as a warning and logs it as forced.
 */
export function prLinksVerdict(env: Omit<MergeEnv, "pulls">, stream: string, pr: PullRequestInfo, force = false): { block?: string; warn?: string } {
  const missing = missingLinks(pr.body, prLinks(env.ledger, env.root, env.orchidDir, stream, env.config));
  const modes = [effectiveMode(env.ledger, env.config, "pr_links", undefined, stream), ...streamTasks(env.ledger, stream).map((t) => effectiveMode(env.ledger, env.config, "pr_links", t, stream))];
  if (!missing.length || modes.every((m) => m === "off")) return {};
  const blocks = modes.some((m) => m === "block" || m === "strict");
  const what = `PR #${pr.number} for ${stream} lacks: ${missing.join("; ")}. Rerun orchid stream pr ${stream} to write them.`;
  env.ledger.logEvent(blocks ? (force ? "gate.forced" : "gate.blocked") : "gate.would_block", { gate: "pr_links", stream, pr: pr.number, missing });
  return blocks && !force ? { block: what } : { warn: what };
}

/**
 * Why CI on `sha` does not let it into `base`, or undefined when it does. Required checks come
 * from the forge's branch protection, else `merge.requiredChecks`. With neither it refuses:
 * "every check that ran passed" can be true before slower workflows have even queued.
 */
export async function ciNotGreen(o: { pulls: PullRequests; ci: CiSource; config: Config }, base: string, sha: string): Promise<string | undefined> {
  return (await ciWait(o, base, sha))?.text;
}

/**
 * The CI rule in one place: why CI on `sha` does not let it into `base`, with the kind of wait
 * (#319): failed, running, or waiting for a runner (queued or not reported yet), which only shows.
 */
export async function ciWait(o: { pulls: PullRequests; ci: CiSource; config: Config }, base: string, sha: string): Promise<CiWait | undefined> {
  const required = (await o.pulls.requiredChecks(base)) ?? o.config.merge?.requiredChecks;
  if (!required?.length) return { kind: "setup", text: `no required checks are known: the forge's branch protection for ${base} could not be read and merge.requiredChecks is not set. Set merge.requiredChecks in orchid.config.json to the CI checks that must pass`, noRunner: [], neverStarted: [] };
  let runs: CheckRun[];
  try {
    runs = await latestRuns(o.ci, sha);
  } catch (err) {
    // Not every result could be read: never green, and the reason says why (#446).
    if (err instanceof UnreadableChecks) return { kind: "setup", text: err.message, noRunner: [], neverStarted: [] };
    throw err;
  }
  const state = checksState(runs, required);
  if (state.green) return undefined;
  // A skipped required check is the project's CI to fix, like a failed one: no runner will ever report it.
  // A required check no runner took is a wait for a runner, never a failure (#260). It is handed
  // on for a rerun only when it is all that stands in the way: no required check failed, skipped,
  // still running or queued, so a rerun can't run anything else again or land on a run still going.
  const alone = !state.failed.length && !state.skipped.length && !state.pending.length && !state.queued.length;
  // The exact jobs to rerun, from the run that decides each check: its own, or a joined check's parts no runner took (#527).
  const noRunner = alone ? state.noRunnerJobs : [];
  return { kind: state.failed.length || state.skipped.length ? "ci-failed" : state.pending.length ? "ci-running" : "ci-queued", text: describeChecks(state), noRunner, neverStarted: state.noRunner };
}

/** CI's wait, with the runs of required checks no runner took (#260) when nothing else holds CI, for the land pass to rerun once. */
export interface CiWait extends Wait {
  noRunner: CheckRun[];
  /** Every required check no runner took, ungated: for wording only (#461), never for a rerun. */
  neverStarted: string[];
}

/**
 * What `runRelease` needs where streams land through PRs (ADR #47): a CI gate on the forge for
 * the commit it cuts from, `landsThroughPr` so it never pushes a commit to the branch, and the
 * forge's PRs to land its version commit through one (issue #55).
 * `forge` is called only when the gate runs. `orchid release` and milestone releases share it.
 */
export function releaseGates(root: string, config: Config, forge: () => { pulls: PullRequests; ci: CiSource }): { ci?: (sha: string) => Promise<string | undefined>; landsThroughPr: boolean; pulls?: () => PullRequests; forgeConfig?: Pick<Config, "github" | "forge"> } {
  // Without PRs, a project that names a forge still checks main against it before a direct push (#89).
  if (!prRequired(root, config).on) return config.github?.repo || config.forge ? { landsThroughPr: false, pulls: () => forge().pulls, forgeConfig: { github: config.github, forge: config.forge } } : { landsThroughPr: false };
  return { landsThroughPr: true, ci: (sha) => ciNotGreen({ ...forge(), config }, baseOf(config), sha), pulls: () => forge().pulls, forgeConfig: { github: config.github, forge: config.forge } };
}

export interface MergeOutcome {
  pr?: PullRequestInfo;
  /** True when the PR is merged on the forge (now, or before). */
  merged: boolean;
  problems: string[];
  /** The same reasons as `problems`, each with its kind (#319): what integration pressure reads. */
  waits: Wait[];
  warnings: string[];
  /** CI's own wait among `waits`, when CI on the head is not green, and the runs no runner took (#260). */
  ci?: { wait: Wait; noRunner: CheckRun[]; neverStarted: string[] };
}

/**
 * Merge the stream's PR through the forge, only when it is open, its head is the branch's
 * head, the stream's tasks are done, its links are there, its review is clean (no open review
 * warning on its tasks, nobody asking for changes on the forge) and the required checks passed
 * on that exact commit. Otherwise nothing is merged and `problems` says why. `beforeMerge` runs
 * once all of that holds and may still hold the merge (the owner's yes on high-risk work); it gets
 * the base's head as the forge says it is (`baseSha`), never a local ref an agent could move.
 */
export async function mergeStreamPr(env: MergeEnv & { ci: CiSource }, stream: string, beforeMerge?: (pr: PullRequestInfo & { headSha: string; baseSha: string }) => Wait | undefined): Promise<MergeOutcome> {
  const { ledger, root, config, pulls } = env;
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  const out: MergeOutcome = { merged: false, problems: [], waits: [], warnings: [] };
  // Every reason is written once, with its kind: the text and the structured wait never part (#319).
  const hold = (kind: Wait["kind"], text: string) => {
    out.waits.push({ kind, text });
    out.problems.push(text);
  };
  const spike = spikeNeverLands(ledger, stream);
  if (spike) {
    hold("setup", spike);
    return out;
  }
  const pr = await currentPr(ledger, pulls, stream);
  out.pr = pr;
  if (!pr) {
    hold("setup", `${stream} has no PR. Open it with orchid stream pr ${stream}.`);
    return out;
  }
  // Where main really is, from the forge, and the main repository not past it (#89): nothing is
  // merged or recorded as landed while main here holds work that is not on the forge's main.
  const real = await verifiedBase(root, config, pulls, ledger);
  if ("problem" in real) {
    hold("setup", real.problem);
    ledger.logEvent("gate.blocked", { gate: "merge_pr", stream, pr: pr.number, problems: out.problems });
    return out;
  }
  if (pr.merged) {
    const problem = s.branch ? landedProblem(root, config, s.branch, pr, real.sha) : "the stream has no branch";
    if (!problem) return { ...out, merged: true };
    hold("setup", `${problem}. Open a new PR for it with orchid stream pr ${stream}.`);
    return out;
  }
  if (pr.base !== baseOf(config)) hold("setup", `PR #${pr.number} goes into ${pr.base}, not ${baseOf(config)}. Change its base on the forge.`);
  if (pr.state !== "open") hold("setup", `PR #${pr.number} is closed without being merged. Reopen it, or open a new one with orchid stream pr ${stream}.`);
  const unfinished = streamTasks(ledger, stream).filter((t) => t.status !== "done");
  if (unfinished.length) hold("tasks", `Tasks not done: ${unfinished.map((t) => `${t.id} (${t.status})`).join(", ")}.`);
  const localRead = s.branch ? commitAt(root, `refs/heads/${s.branch}`) : undefined;
  // A branch git can't read is a problem, not a branch that matches the PR (#322).
  if (localRead && !localRead.ok) hold("setup", `${s.branch} can't be read (${localRead.why}). ${localRead.fix}`);
  const local = localRead?.ok ? localRead.out : undefined;
  if (!pr.headSha) hold("setup", `The forge did not say which commit PR #${pr.number} is at.`);
  else if (local && local !== pr.headSha) hold("stale-head", `${s.branch} is at ${local.slice(0, 7)} but PR #${pr.number} is at ${pr.headSha.slice(0, 7)}. Push it with orchid stream pr ${stream}, and wait for CI on the new commit.`);
  const warned = streamTasks(ledger, stream).flatMap((t) => openWarnings(ledger, t.id).map((w) => `${t.id} (${w.rule})`));
  if (warned.length) hold("findings", `Review warnings with no fix or reason yet: ${warned.join(", ")}.`);
  const changes = pr.state === "open" ? await pulls.changesRequested(pr.number) : [];
  const reviewers = changes.filter((c) => c !== OPEN_THREADS);
  // Every request holds the merge. Only one from a reviewer with write access is work Orchid may
  // start by itself (a finish task, src/streams/finish.ts); anyone else's waits for the owner (#428 review).
  const trusted = new Set(reviewers.length && pulls.trustedChangesRequested ? await pulls.trustedChangesRequested(pr.number) : []);
  const inside = reviewers.filter((r) => trusted.has(r));
  const outside = reviewers.filter((r) => !trusted.has(r));
  if (inside.length) hold("changes", `Changes requested on PR #${pr.number} by ${inside.join(", ")}.`);
  if (outside.length) hold("changes-held", `Changes requested on PR #${pr.number} by ${outside.join(", ")}, who can't write to the repository (or the forge can't tell): the owner decides whether they are work.`);
  if (changes.includes(OPEN_THREADS)) hold("changes-held", `PR #${pr.number} has open review threads the project requires resolved.`);
  const links = prLinksVerdict(env, stream, pr);
  if (links.block) hold("setup", links.block);
  if (links.warn) out.warnings.push(links.warn);
  if (pr.headSha) {
    const notGreen = await ciWait({ pulls, ci: env.ci, config }, pr.base, pr.headSha);
    if (notGreen) {
      hold(notGreen.kind, `CI on ${pr.headSha.slice(0, 7)} is not green (${notGreen.text}).`);
      out.ci = { wait: out.waits.at(-1)!, noRunner: notGreen.noRunner, neverStarted: notGreen.neverStarted };
    }
  }
  const held = out.problems.length ? undefined : beforeMerge?.({ ...pr, headSha: pr.headSha!, baseSha: real.sha });
  if (held) hold(held.kind, held.text);
  if (out.problems.length) {
    ledger.logEvent("gate.blocked", { gate: "merge_pr", stream, pr: pr.number, problems: out.problems });
    return out;
  }
  // Where the base was just before (the forge's head, verified above): with a fast-forward merge
  // there is no merge commit, and a revert (orchid stream revert) needs this to know which commits
  // the stream brought.
  const before = real.sha;
  await pulls.merge(pr.number, pr.headSha!);
  ledger.logEvent("stream.pr_merged", { stream, pr: pr.number, sha: pr.headSha, base: pr.base, before });
  return { ...out, merged: true };
}

/**
 * Why this caller may not merge a stream, or undefined. Merging waits for the owner, and the
 * orchestrator runs it from the main checkout. Who calls comes from the one authority function
 * (callerOf: the socket's binding or the session record, never ORCHID_ROLE alone, #318); the place
 * counts too, and the pre-tool-use hook refuses it for subagents as well.
 */
export function mergeCallerProblem(root: string, who: Actor, jobHeld: boolean, cwd: string): string | undefined {
  if (who.kind === "worker") return "workers do not merge streams";
  if (jobHeld) return "a merge is not a job: run it directly, not inside orchid run";
  const read = topLevel(cwd);
  // Outside any checkout it runs from no other checkout; any other failure can't be told apart from one (#322).
  if (!read.ok && read.kind !== "no-repo") return `Orchid can't tell which checkout it runs from: ${read.why}`;
  const raw = read.ok ? read.out : undefined;
  const top = raw ? (tryReal(raw) ?? raw) : raw;
  if (top && !samePlace(top, root) && !isMainPlace(top, root)) return `it runs from ${top}, not the main checkout ${root}`;
  return undefined;
}

/**
 * After a merge on the forge: bring the main checkout to the forge's head of main (#89), verified
 * first (src/authority/real-base.ts), never to whatever refs/remotes/<remote>/<base> says. The
 * tracking ref moves forward to that head; local main fast-forwards to it if the checkout is on main
 * and clean. When main here is past the forge's, nothing moves and the reason comes back.
 */
export async function syncBase(root: string, config: LandingConfig, pulls: PullRequests, ledger?: Ledger): Promise<string> {
  const remote = remoteOf(config);
  const base = baseOf(config);
  const real = await verifiedBase(root, config, pulls, ledger);
  if ("problem" in real) return `${base} was not synced: ${real.problem}`;
  // A fetch's work, from the verified head: the tracking ref was checked to be on it, so this only
  // moves it forward (and only if it is still where it was checked).
  const tracking = `refs/remotes/${remote}/${base}`;
  // A symbolic ref would carry the write to whatever it points at (main under a checkout, say):
  // Orchid writes neither through one, and says so.
  const targets: [string, string][] = [];
  for (const r of [tracking, `refs/heads/${base}`]) {
    const t = symbolicTarget(root, r);
    if (!t.ok) return `${base} was not synced: ${t.why}. ${t.fix}`;
    if (t.out) targets.push([r, t.out]);
  }
  const symbolic = targets.map(([r]) => r);
  if (symbolic.length) return `${base} was not synced: ${symbolic.join(" and ")} ${symbolic.length > 1 ? "are symbolic refs" : "is a symbolic ref"} (to ${targets.map(([, t]) => t).join(", ")}). Make ${symbolic.length > 1 ? "them plain refs" : "it a plain ref"} again; Orchid doesn't change ${symbolic.length > 1 ? "them" : "it"} itself.`;
  const wasRead = commitAt(root, tracking);
  if (!wasRead.ok) return `${base} was not synced: ${wasRead.why}. ${wasRead.fix}`;
  const was = wasRead.out ?? "";
  if (was !== real.sha) gitDo(root, ["update-ref", "--no-deref", "-m", "orchid: the forge's head", tracking, real.sha, was]);
  // The orchestrator's place is its session's cwd and agent-writable: Orchid neither remakes it
  // mid-session nor runs git in it. It is made afresh before each session; the orchestrator can
  // fetch the base into it itself.
  const on = currentBranch(root);
  const clean = trackedClean(root);
  if (!on.ok || !clean.ok || on.out !== `refs/heads/${base}` || !clean.out) return `Fetched ${remote}/${base}; this checkout is not a clean ${base}${!on.ok || !clean.ok ? ` as far as git can tell (${(!on.ok ? on : clean.ok ? undefined : clean)?.why})` : ""}, so it was left as it is.`;
  return gitDo(root, ["merge", "-q", "--ff-only", real.sha]) ? `${base} is now at ${remote}/${base}.` : `Fetched ${remote}/${base} but could not fast-forward ${base}.`;
}

/** The task that merges main into `stream` (`<stream>-sync-<merged stream>`, src/ledger/task-ids.ts), queued unless it exists. */
function queueSync(ledger: Ledger, stream: Stream, after: string): string | undefined {
  const id = `${stream.id}-sync-${after}`;
  if (ledger.getTask(id)) return undefined;
  ledger.addTask({ id, title: `Merge main into ${stream.id} (after ${after} merged) and run its checks again`, status: "ready", lane: stream.lane, stream_id: stream.id, priority: 1 });
  ledger.setSetting(syncMadeKey(id), "{}");
  return id;
}

/**
 * Before a stream lands (#622): main must be in the commit its checks passed on, or the merge puts
 * on main a result no check ran on (a rename on main, a new call to the old name on the branch). When
 * main has moved on, by a stream's merge or anyone's commit, a task is queued for a worker to merge
 * main in and run the checks again (`<stream>-sync-<12 hex of main>`, one per main it is behind),
 * and the landing waits. Undefined when `head` holds `main`; else why it waits.
 */
export function mainFirst(ledger: Ledger, root: string, stream: string, head: string, main: string): { text: string; queued?: string } | undefined {
  const holds = isAncestor(root, main, head);
  if (!holds.ok) return { text: `Orchid can't tell whether ${head.slice(0, 7)} holds ${main.slice(0, 7)}: ${holds.why}. ${holds.fix}` };
  if (holds.out) return undefined;
  const s = ledger.getStream(stream);
  const id = `${stream}-sync-${main.slice(0, 12)}`;
  if (s && !ledger.getTask(id)) {
    ledger.addTask({ id, title: `Merge main (${main.slice(0, 7)}) into ${stream} and run its checks again`, status: "ready", lane: s.lane, stream_id: stream, priority: 1 });
    ledger.setSetting(syncMadeKey(id), JSON.stringify({ main, head }));
  }
  // Done, yet main is still not in: someone has to look (a worker that did not merge it).
  if (ledger.getTask(id)?.status === "done") return { text: `Main has moved on since its checks ran, and ${id} finished without merging it in, so main has to be merged in and its checks run again before it lands.` };
  return { text: `Main has moved on since its checks ran. A worker merges main in and runs them again (${id}); then it lands.`, queued: id };
}

/** A merged stream frees its waiters, and an open stream with work left that depends on it gets a task to merge main in. Others get main when they land (mainFirst). */
export function afterMerged(ledger: Ledger, name: string, root?: string): void {
  // A merged stream waits on nothing: its PR leaves integration pressure (#319).
  clearWait(ledger, name);
  // A revert that landed undoes its stream's work: those tasks are planned again.
  afterRevertLanded(ledger, name);
  // Every landed stream gets a blind adversarial review (blind-review.ts); the diff is pinned now,
  // before cleanup can delete the branch.
  requestBlindReview(ledger, name, root);
  wantVerification(ledger, name);
  for (const other of ledger.listStreams()) {
    if (other.id === name) continue;
    if (other.status === "waiting" && other.depends_on.every((d) => ledger.getStream(d)?.status === "merged")) ledger.updateStream(other.id, { status: "open" });
    // Only a stream that builds on what landed needs it now (#622); every other one gets main
    // before it lands, where its checks run on the merged result (mainFirst).
    // A spike stream never lands, so main is never merged into it, and normal work never joins it (#136).
    if (other.status === "open" && other.depends_on.includes(name) && holdsSlot(ledger, other) && !awaitingMerge(ledger, other) && !isSpikeStream(ledger, other)) queueSync(ledger, other, name);
  }
}
