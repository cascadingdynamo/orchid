import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gateMode, type OrchidConfig } from "../config.js";
import { checksState, describeChecks, type PullRequestInfo, type PullRequests } from "../forge/pulls.js";
import type { CiSource } from "../github/ci.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { awaitingMerge, holdsSlot } from "./next.js";

/**
 * How a stream lands on main (issue #45, ADRs #46 and #47): only as a PR on the forge, merged
 * by Orchid once the required CI checks on the PR's head are green and the stream's tasks are
 * done. Agents never get gh; `orchid stream pr` and `orchid stream merge` do the forge work.
 */

/** What the landing rules read; prRequired and friends need only the first part. */
type LandingConfig = Partial<Pick<OrchidConfig, "merge" | "github" | "forge" | "release">>;
type Config = LandingConfig & Pick<OrchidConfig, "enforcement" | "gates">;

/** Files that mean the repository runs CI on its forge. */
const CI_PATHS = [".github/workflows", ".gitlab-ci.yml", ".forgejo/workflows", ".gitea/workflows", ".woodpecker.yml", ".woodpecker"];

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return undefined;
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

export const remoteOf = (config: LandingConfig) => config.release?.remote ?? "origin";
export const baseOf = (config: LandingConfig) => config.merge?.base ?? config.release?.branch ?? "main";

/**
 * Whether streams must land through a PR: `merge.requirePr` when set, else on when the
 * repository has a remote, a forge and CI, since only then is there CI a local merge skips.
 */
export function prRequired(root: string, config: LandingConfig): { on: boolean; why: string } {
  const set = config.merge?.requirePr;
  if (typeof set === "boolean") return { on: set, why: `merge.requirePr is ${set}` };
  const remote = remoteOf(config);
  if (!git(root, ["remote", "get-url", remote])) return { on: false, why: `no ${remote} remote` };
  if (!config.github?.repo && !config.forge) return { on: false, why: "no forge (github.repo is not set)" };
  const ci = ciFiles(root);
  if (!ci) return { on: false, why: "no CI files" };
  return { on: true, why: `the ${remote} remote runs CI (${ci})` };
}

export interface PrLinks {
  closes: number[];
  plans: string[];
  decisions: number[];
}

/** The stream's tasks that still count (dropped ones don't). */
export function streamTasks(ledger: Ledger, stream: string): Task[] {
  return ledger.listTasks().filter((t) => t.stream_id === stream && t.status !== "dropped");
}

/**
 * What the stream's PR must link: the issue each task closes, each task's plan, and each
 * decision filed for its tasks (`orchid adr add --task`) or named in its plan as "ADR #n".
 */
export function prLinks(ledger: Ledger, root: string, orchidDir: string, stream: string): PrLinks {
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
    for (const m of readFileSync(file, "utf8").matchAll(/\bADR #(\d+)\b/g)) decisions.add(Number(m[1]));
  }
  const closes = [...new Set(tasks.filter((t) => t.issue).map((t) => t.issue!))];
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
 * anything the owner wrote around it stays.
 */
export function prBody(tasks: Task[], links: PrLinks, existing = ""): string {
  const ours = [
    START,
    ...tasks.map((t) => `- ${t.id}: ${t.title}`),
    "",
    ...links.closes.map((n) => `Closes #${n}`),
    ...links.plans.map((p) => `Plan: ${p}`),
    ...links.decisions.map((n) => `Decision: #${n}`),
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

/** The PR saved on the stream, by number. */
export function savedPr(ledger: Ledger, stream: string): { number: number; url: string } | undefined {
  try {
    const v = JSON.parse(ledger.getSetting(prKey(stream)) ?? "null") as { number?: number; url?: string } | null;
    return v?.number ? { number: v.number, url: v.url ?? "" } : undefined;
  } catch {
    return undefined;
  }
}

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

/** Push the stream's branch (never forced) and open its PR, or update the open one. */
export async function openStreamPr(env: MergeEnv, stream: string): Promise<{ pr: PullRequestInfo; created: boolean }> {
  const { ledger, root, config, pulls } = env;
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  if (!s.branch) throw new Error(`Stream ${stream} has no branch. Set it with orchid stream update ${stream} --branch <branch>.`);
  if (s.status === "merged" || s.status === "dropped") throw new Error(`Stream ${stream} is ${s.status}.`);
  const base = baseOf(config);
  if (s.branch === base) throw new Error(`Stream ${stream} is on ${base} itself; a PR needs a branch of its own.`);
  const remote = remoteOf(config);
  try {
    execFileSync("git", ["-C", root, "push", remote, `refs/heads/${s.branch}:refs/heads/${s.branch}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const text = String((err as { stderr?: string }).stderr || (err as Error).message);
    const why = /non-fast-forward|fetch first|rejected/i.test(text) ? `${remote}/${s.branch} has commits this branch lacks. Merge them into the branch (never force-push), then rerun.` : text.trim().split("\n").slice(-3).join(" ");
    throw new Error(`Could not push ${s.branch} to ${remote}: ${why}`);
  }
  const tasks = streamTasks(ledger, stream);
  const links = prLinks(ledger, root, env.orchidDir, stream);
  const title = prTitle(s, tasks);
  const existing = await currentPr(ledger, pulls, stream);
  if (existing?.merged) throw new Error(`PR #${existing.number} for ${stream} is already merged. Record it with orchid stream merge ${stream}.`);
  let pr: PullRequestInfo;
  let created = false;
  if (existing?.state === "open") {
    await pulls.update(existing.number, { title, body: prBody(tasks, links, existing.body) });
    pr = (await pulls.get(existing.number)) ?? existing;
  } else {
    pr = await pulls.create({ head: s.branch, base, title, body: prBody(tasks, links) });
    created = true;
  }
  ledger.setSetting(prKey(stream), JSON.stringify({ number: pr.number, url: pr.url }));
  ledger.logEvent(created ? "stream.pr_opened" : "stream.pr_updated", { stream, pr: pr.number, url: pr.url });
  return { pr, created };
}

/** The pr_links gate on the real PR body: the refusal, a warning, or nothing. */
export function prLinksVerdict(env: Omit<MergeEnv, "pulls">, stream: string, pr: PullRequestInfo): { block?: string; warn?: string } {
  const missing = missingLinks(pr.body, prLinks(env.ledger, env.root, env.orchidDir, stream));
  const mode = gateMode(env.config, "pr_links");
  if (!missing.length || mode === "off") return {};
  const what = `PR #${pr.number} for ${stream} lacks: ${missing.join("; ")}. Rerun orchid stream pr ${stream} to write them.`;
  env.ledger.logEvent(mode === "block" ? "gate.blocked" : "gate.would_block", { gate: "pr_links", stream, pr: pr.number, missing });
  return mode === "block" ? { block: what } : { warn: what };
}

/**
 * Why CI on `sha` does not let it into `base`, or undefined when it does. Required checks come
 * from the forge's branch protection, else `merge.requiredChecks`; with neither, every check
 * that ran must pass.
 */
export async function ciNotGreen(o: { pulls: PullRequests; ci: CiSource; config: Config }, base: string, sha: string): Promise<string | undefined> {
  const required = (await o.pulls.requiredChecks(base)) ?? o.config.merge?.requiredChecks;
  const state = checksState(await o.ci.checkRuns(sha), required);
  if (state.green) return undefined;
  return `${describeChecks(state)}${required?.length ? "" : "; no required checks are known, so every check must pass"}`;
}

export interface MergeOutcome {
  pr?: PullRequestInfo;
  /** True when the PR is merged on the forge (now, or before). */
  merged: boolean;
  problems: string[];
  warnings: string[];
}

/**
 * Merge the stream's PR through the forge, only when it is open, its head is the branch's
 * head, the stream's tasks are done, its links are there and the required checks passed on
 * that exact commit. Otherwise nothing is merged and `problems` says why.
 */
export async function mergeStreamPr(env: MergeEnv & { ci: CiSource }, stream: string): Promise<MergeOutcome> {
  const { ledger, root, config, pulls } = env;
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  const out: MergeOutcome = { merged: false, problems: [], warnings: [] };
  const pr = await currentPr(ledger, pulls, stream);
  out.pr = pr;
  if (!pr) {
    out.problems.push(`${stream} has no PR. Open it with orchid stream pr ${stream}.`);
    return out;
  }
  if (pr.merged) return { ...out, merged: true };
  if (pr.state !== "open") out.problems.push(`PR #${pr.number} is closed without being merged. Reopen it, or open a new one with orchid stream pr ${stream}.`);
  const unfinished = streamTasks(ledger, stream).filter((t) => t.status !== "done");
  if (unfinished.length) out.problems.push(`Tasks not done: ${unfinished.map((t) => `${t.id} (${t.status})`).join(", ")}.`);
  const local = s.branch ? git(root, ["rev-parse", `refs/heads/${s.branch}`]) : undefined;
  if (!pr.headSha) out.problems.push(`The forge did not say which commit PR #${pr.number} is at.`);
  else if (local && local !== pr.headSha) out.problems.push(`${s.branch} is at ${local.slice(0, 7)} but PR #${pr.number} is at ${pr.headSha.slice(0, 7)}. Push it with orchid stream pr ${stream}, and wait for CI on the new commit.`);
  const links = prLinksVerdict(env, stream, pr);
  if (links.block) out.problems.push(links.block);
  if (links.warn) out.warnings.push(links.warn);
  if (pr.headSha) {
    const notGreen = await ciNotGreen({ pulls, ci: env.ci, config }, pr.base, pr.headSha);
    if (notGreen) out.problems.push(`CI on ${pr.headSha.slice(0, 7)} is not green (${notGreen}).`);
  }
  if (out.problems.length) {
    ledger.logEvent("gate.blocked", { gate: "merge_pr", stream, pr: pr.number, problems: out.problems });
    return out;
  }
  await pulls.merge(pr.number, pr.headSha!);
  ledger.logEvent("stream.pr_merged", { stream, pr: pr.number, sha: pr.headSha });
  return { ...out, merged: true };
}

/** After a merge on the forge: fetch main, and fast-forward the main checkout if it is on main and clean. */
export function syncBase(root: string, config: LandingConfig): string {
  const remote = remoteOf(config);
  const base = baseOf(config);
  if (git(root, ["fetch", "-q", remote, base]) === undefined) return `Could not fetch ${remote}/${base}; pull it before merging main into other streams.`;
  if (git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) !== base || git(root, ["status", "--porcelain", "--untracked-files=no"])) return `Fetched ${remote}/${base}; this checkout is not a clean ${base}, so it was left as it is.`;
  return git(root, ["merge", "-q", "--ff-only", `${remote}/${base}`]) === undefined ? `Fetched ${remote}/${base} but could not fast-forward ${base}.` : `${base} is now at ${remote}/${base}.`;
}

/** A merged stream frees its waiters, and every open stream with work left gets a task to merge main in. */
export function afterMerged(ledger: Ledger, name: string): void {
  for (const other of ledger.listStreams()) {
    if (other.id === name) continue;
    if (other.status === "waiting" && other.depends_on.every((d) => ledger.getStream(d)?.status === "merged")) ledger.updateStream(other.id, { status: "open" });
    // Only streams with work left need main now; a finished one gets it when it merges
    // (round 4: 12 of 23 workers only merged main into finished streams).
    if (other.status === "open" && holdsSlot(ledger, other) && !awaitingMerge(ledger, other)) {
      const id = `${other.id}-sync-${name}`;
      if (!ledger.getTask(id)) ledger.addTask({ id, title: `Merge main into ${other.id} (after ${name} merged)`, status: "ready", lane: other.lane, stream_id: other.id, priority: 1 });
    }
  }
}
