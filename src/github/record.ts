import { redactSecrets } from "../ledger/redact.js";
import { forgeLinks, projectForge, type ForgeLinks } from "../forge/forge.js";
import { baseOf, remoteOf } from "../streams/merge.js";
import { gitWorkProbe, revertedBy, taskLanding, tasksInBranch, type Landing, type WorkProbe } from "../streams/landed.js";
import { landingProof, recordLanding, verification } from "../streams/work-state.js";
import { CANT_REPRODUCE_LABEL, cantReproduce, closecheckTag, closeQuestion, failsReproduction, regressedBy, reopenForRegression, reproduction, taskChecklist, uncheckedPoints } from "../streams/verify.js";
import { baseHead } from "../streams/landed.js";
import { evidenceLines, isPreMergeFix } from "../streams/blind-review.js";
import type { CiSource } from "./ci.js";
import { isYes } from "../ledger/answers.js";
import { askOwnerOverride, ownerOverride } from "../ledger/override.js";
import { markCreated, usesLocalMilestone } from "./issues.js";
import { createHash } from "node:crypto";
import { LINE_BREAK, readText } from "../text/lines.js";

/** One key per set of unchecked points, so a new verifier report asks again. */
const closeKey = (points: string[]) => createHash("sha256").update(points.join("\n")).digest("hex").slice(0, 10);
import { execRunner, type CliRunner } from "../forge/cli.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { bugHits, listBugs } from "../bugs/bugs.js";
import { gateMode, type OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { roadmapPhase } from "../ledger/plans.js";
import { getGoal } from "../direction/goals.js";
import { rmSync } from "node:fs";
import { scratchDir } from "../git/scratch.js";
import { Ledger as LedgerClass } from "../ledger/ledger.js";
import { EPIC_LABEL, QUEUED_LABEL, WAITING_LABEL, syncIssues, type GitHubAccess, type Issue, type IssueComment, type IssueSource, type Milestone, type PullRequest, type SyncResult } from "./issues.js";
import { roadmapPath } from "../authority/owner-files.js";

/**
 * GitHub as the durable record (Marc: "encourage proper documentation, and not just rely on
 * md documents"). The intake pass (issues.ts) pulls issues in; this pass pushes the ledger
 * out, so bugs, requests, roadmap phases and their progress live on GitHub:
 * - every roadmap task and inbox item gets an issue (labels for lane and severity, the phase
 *   as its milestone); a root-cause bug task's issue is commented on and reopened when the
 *   bug comes back;
 * - a done task closes its issue once its work is on the default branch, with the stream's PR
 *   linked; until then the issue stays open, labelled as waiting to land; a dropped one closes
 *   as not planned;
 * - each phase is a milestone with an "Epic" tracking issue whose sub-issues are its tasks;
 * - an optional Projects board mirrors status, lane, stream and target;
 * - each stream's PR must link the issues of the tasks whose work it carries (the `pr_links` gate).
 * Every step degrades on its own: a failure is reported and the rest carries on.
 */

export { EPIC_LABEL } from "./issues.js";

/** A GitHub Projects (v2) board. */
export interface ProjectBoard {
  /** Add an issue (by GraphQL node id); returns the board item id. Adding twice returns the same item. */
  addItem(issueNodeId: string): Promise<string>;
  /** Set fields by name. Text fields take the value; single-select fields take the option whose name matches. Missing fields are skipped. */
  setFields(itemId: string, values: Record<string, string>): Promise<void>;
}

export interface RecordResult extends SyncResult {
  created: string[];
  /** Done tasks whose issue stays open: no passing run is recorded for them. */
  unverified: string[];
  /** Done tasks whose issue stays open: their work is not on the default branch yet. */
  waiting: { task: string; branch?: string; pr?: number }[];
  /** Landed tasks whose issue stays open: the verifier has not checked these points on the default branch. */
  unchecked: { task: string; points: string[] }[];
  /** Tasks planned again because CI on the default branch failed in their reproducing test. */
  regressed: string[];
  /** Tasks linked to an issue their roadmap section already named. */
  linked: string[];
  closedIssues: string[];
  reopened: number[];
  milestones: string[];
  epics: string[];
  boardItems: number;
  prLinks: { stream: string; pr: number; missing: number[] }[];
  /** Steps that failed, and why. */
  skipped: string[];
}

export interface RecordOptions {
  /** ROADMAP.md's text, for the phase of each roadmap task. */
  roadmap?: string;
  board?: ProjectBoard;
  now?: number;
  /** Git facts for "is this work on main yet". Without it the ledger and the forge decide alone. */
  probe?: WorkProbe;
  /** Web links for issues and PRs. Default: GitHub's, for github.repo. */
  links?: ForgeLinks;
  /** CI on the default branch, to reopen an issue whose reproducing test fails there. */
  ci?: CiSource;
  /** The default branch's head, for that check. */
  baseHead?: string;
}

/** The options a real sync uses: ROADMAP.md's text, and the configured board (if any). */
export function recordOptions(root: string, config: OrchidConfig, board?: ProjectBoard, run?: CliRunner): RecordOptions {
  const file = roadmapPath(root, config);
  const roadmap = existsSync(file) ? readText(file) : undefined;
  const project = config.github?.project;
  // The Projects board is GitHub's; on GitLab and Gitea it is off (projectForge says why).
  const forge = projectForge(root, config, run);
  const onGitHub = (forge?.kind ?? "github") === "github";
  return {
    roadmap,
    board: board ?? (project && onGitHub ? new GhProjectBoard(project.owner, project.number, "gh", run) : undefined),
    probe: gitWorkProbe(root, remoteOf(config), baseOf(config)),
    links: forge?.links,
    ci: forge?.ci(),
    baseHead: baseHead(root, config),
  };
}

const BOARD_STATUS: Record<Task["status"], string> = {
  inbox: "Todo",
  planned: "Todo",
  ready: "Todo",
  running: "In Progress",
  verifying: "In Progress",
  blocked: "Blocked",
  paused: "Blocked",
  done: "Done",
  dropped: "Done",
};

function issueBody(task: Task, evidence: string[] = []): string {
  return [
    task.title,
    "",
    task.roadmap_ref ? `Roadmap: ${task.roadmap_ref}` : "",
    task.parent ? `Follow-up to ${task.parent}.` : "",
    task.plan_path ? `Plan: \`.orchid/plans/${task.id}.md\`` : "",
    `Tracked in Orchid as ${task.id}.`,
    ...evidence,
  ]
    .filter((l, i) => l || i < 2)
    .join("\n")
    .trim();
}

const ACCESS_KEY = "github.access";
const ACCESS_TTL_MS = 24 * 60 * 60 * 1000;

/** Check what the gh login may do, and remember it (kv github.access) for `orchid github doctor` and the sync. */
export async function checkAccess(ledger: Ledger, source: IssueSource, now = Date.now()): Promise<GitHubAccess> {
  const access = await source.access();
  ledger.setSetting(ACCESS_KEY, JSON.stringify({ ...access, at: new Date(now).toISOString() }));
  return access;
}

/** The remembered access, rechecked once a day. Undefined when it cannot be checked. */
async function knownAccess(ledger: Ledger, source: IssueSource, now: number): Promise<GitHubAccess | undefined> {
  try {
    const raw = ledger.getSetting(ACCESS_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as GitHubAccess & { at: string };
      if (now - Date.parse(saved.at) < ACCESS_TTL_MS) return saved;
    }
    return await checkAccess(ledger, source, now);
  } catch {
    return undefined;
  }
}

/** The task's latest passing run from a clean tree (not a diff check): what "tests passed" may claim. */
function lastPassingRun(ledger: Ledger, taskId: string) {
  return ledger
    .listRuns({ task_id: taskId, limit: 500 })
    .filter((x) => x.exit_code === 0 && x.clean === 1 && x.kind !== "check")
    .at(-1);
}

/** One full GitHub pass: pull issues in, then push the ledger out. */
export async function syncGitHub(ledger: Ledger, config: OrchidConfig, source: IssueSource, options: RecordOptions = {}): Promise<RecordResult> {
  const gh = config.github!;
  const label = gh.label ?? "orchid";
  const pulled = await syncIssues(ledger, source, label, config.lanes);
  const links = options.links ?? forgeLinks("github", gh.repo);
  const r: RecordResult = { ...pulled, created: [], linked: [], unverified: [], waiting: [], unchecked: [], regressed: [], closedIssues: [], reopened: [], milestones: [], epics: [], boardItems: 0, prLinks: [], skipped: [] };
  // Degrade, don't fail: without write access only the intake runs, and without the project
  // scope the board is left alone. Each is reported once per pass.
  const access = await knownAccess(ledger, source, options.now ?? Date.now());
  if (access && (!access.canWrite || !access.hasIssues)) {
    r.skipped.push(`writing to GitHub: ${access.problems.join(" ") || "no write access"} (orchid github doctor)`);
    return r;
  }
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      r.skipped.push(`${name}: ${(err as Error).message.split(LINE_BREAK)[0]}`);
    }
  };

  // Milestones, one per release goal the owner set (#97): a roadmap phase or a task's milestone
  // that is not a goal is never made one (the last self-run made epics the owner never chose).
  const milestoneNumbers = new Map<string, number>();
  if (gh.roadmap !== false) {
    await step("milestones", async () => {
      for (const m of await source.listMilestones()) milestoneNumbers.set(m.title, m.number);
      for (const t of ledger.listTasks()) {
        if (t.milestone || !t.roadmap_ref || !options.roadmap || (t.issue && !usesLocalMilestone(ledger, t.issue))) continue;
        const phase = roadmapPhase(options.roadmap, t.roadmap_ref);
        if (phase && getGoal(ledger, phase)) ledger.updateTask(t.id, { milestone: phase });
      }
      const phases = [...new Set(ledger.listTasks().flatMap((t) => (t.milestone && t.status !== "dropped" && getGoal(ledger, t.milestone) ? [t.milestone] : [])))];
      for (const phase of phases) {
        if (milestoneNumbers.has(phase)) continue;
        const m = await source.createMilestone(phase, "Roadmap phase, kept by Orchid.");
        milestoneNumbers.set(phase, m.number);
        r.milestones.push(phase);
      }
    });
  }

  // An issue for every task that should be on record and has none yet.
  await step("issues", async () => {
    for (const t of ledger.listTasks()) {
      if (t.issue || t.status === "dropped") continue;
      // A pre-merge review's finding is a fix inside its stream, not a new issue (#110).
      if (isPreMergeFix(ledger, t.id)) continue;
      // A roadmap that already names its issue ("Task 1: ... (#113)"): link it, don't file a twin.
      const named = /\(#(\d+)[,)]/.exec(`${t.roadmap_ref ?? ""} ${t.title}`) ?? /#(\d+)\b/.exec(t.roadmap_ref ?? "");
      if (named) {
        const existing = await source.get(Number(named[1]));
        if (existing) {
          ledger.updateTask(t.id, { issue: existing.number });
          ledger.setSetting(`github.status:${t.id}`, t.status);
          r.linked.push(t.id);
          continue;
        }
      }
      const onRecord = t.status === "inbox" ? gh.fileInbox !== false : !!t.roadmap_ref || t.status !== "done";
      if (!onRecord) continue;
      const labels = [label, `lane:${t.lane}`, ...(t.severity !== "normal" ? [`severity:${t.severity}`] : []), ...(t.status !== "inbox" ? [QUEUED_LABEL] : []), ...(t.id.startsWith("BUG-") ? ["bug"] : [])];
      const issue = await source.create(redactSecrets(t.title), redactSecrets(issueBody(t, evidenceLines(ledger, t.id))), labels, t.milestone ? milestoneNumbers.get(t.milestone) : undefined);
      ledger.updateTask(t.id, { issue: issue.number });
      markCreated(ledger, issue, t.id);
      // So the pull pass doesn't comment on what is already true.
      ledger.setSetting(`github.status:${t.id}`, t.status);
      r.created.push(t.id);
    }
  });

  // A recurring bug: comment on its issue, and reopen it if it was closed as fixed.
  await step("bugs", async () => {
    for (const bug of listBugs(ledger)) {
      const task = bug.task_id ? ledger.getTask(bug.task_id) : undefined;
      if (!task?.issue) continue;
      const hits = bugHits(ledger, bug.id).filter((h) => !h.flaky);
      const known = Number(ledger.getSetting(`github.bughits:${bug.id}`) ?? "0");
      if (hits.length <= known) continue;
      ledger.setSetting(`github.bughits:${bug.id}`, String(hits.length));
      if (known === 0) continue; // the issue was just filed with these
      const latest = hits.at(-1)!;
      const issue = await source.get(task.issue);
      const where = latest.task_id ? ` in ${latest.task_id}` : latest.stream_id ? ` in stream ${latest.stream_id}` : "";
      await source.comment(task.issue, `Seen again${where} (${hits.length} times in all).${bug.fixed_commit ? ` The fix in ${bug.fixed_commit.slice(0, 10)} did not hold.` : ""}`);
      if (issue?.state === "closed" && !ledger.getSetting(`github.closed:${task.id}`)) {
        // Closed on GitHub, not by Orchid: the bug is back, so the issue is too.
        await source.update(task.issue, { state: "open" });
        r.reopened.push(task.issue);
      }
    }
  });

  // The reproducing test of a closed issue failed in CI on the default branch: the problem is back.
  if (options.ci?.failures && options.baseHead) {
    const ci = options.ci;
    const sha = options.baseHead;
    await step("regressions", async () => {
      const watched = ledger.listTasks().filter((t) => t.issue && t.status === "done" && reproduction(ledger, t.id)?.test && ledger.getSetting(`github.closed:${t.id}`));
      if (!watched.length || ledger.getSetting("github.regressions.sha") === sha) return;
      const failures = await ci.failures!(sha);
      ledger.setSetting("github.regressions.sha", sha);
      for (const t of watched) {
        const hit = failsReproduction(reproduction(ledger, t.id), failures);
        if (!hit) continue;
        reopenForRegression(ledger, t, sha, hit);
        r.regressed.push(t.id);
      }
    });
  }

  // Issues the verifier could not reproduce, filed by someone other than the owner: one label, one comment.
  await step("not reproduced", async () => {
    for (const t of ledger.listTasks()) {
      const cant = cantReproduce(ledger, t.id);
      if (!t.issue || !cant || cant.ownerFiled || ledger.getSetting(`github.cantrepro:${t.id}`)) continue;
      ledger.setSetting(`github.cantrepro:${t.id}`, "1");
      // Left open for the reporter to add detail; the close pass must not close it as not planned.
      ledger.setSetting(`github.closed:${t.id}`, "cant-reproduce");
      await source.addLabels(t.issue, [CANT_REPRODUCE_LABEL]);
      const unknown = cant.author === "unknown" ? " Orchid could not tell who filed this issue, so it is not treated as the owner's." : "";
      await source.comment(t.issue, `Not reproduced, so Orchid is not working on this: ${cant.why}${unknown} Add the steps that show it, and the owner can queue it again.`);
    }
  });

  // A task Orchid closed that is open again (a bug that came back, a reverted task): reopen its issue.
  await step("reopening", async () => {
    for (const t of ledger.listTasks()) {
      if (!t.issue || t.status === "done" || t.status === "dropped") continue;
      // A revert that landed: one comment linking it, whether or not the issue was closed yet.
      const reverted = revertedBy(ledger, t.id);
      const revertNote = reverted && ledger.getSetting(`github.revertnote:${t.id}`) !== String(reverted.pr);
      if (!revertNote && !ledger.getSetting(`github.closed:${t.id}`)) continue;
      ledger.setSetting(`github.closed:${t.id}`, "");
      if (revertNote) ledger.setSetting(`github.revertnote:${t.id}`, String(reverted.pr));
      if (ledger.getSetting(`github.waiting:${t.id}`)) {
        ledger.setSetting(`github.waiting:${t.id}`, "");
        await source.removeLabel(t.issue, WAITING_LABEL);
      }
      const issue = await source.get(t.issue);
      if (issue?.state !== "closed" && !revertNote) continue;
      if (issue?.state === "closed") await source.update(t.issue, { state: "open" });
      const regressed = regressedBy(ledger, t.id);
      const why = regressed ? ` CI on ${baseOf(config)} failed in its reproducing test ${regressed.test ?? ""} on ${regressed.sha.slice(0, 10)}${regressed.url ? ` (${regressed.url})` : ""}.` : "";
      await source.comment(t.issue, revertNote ? `Reopened: the work for ${t.id} was reverted in [PR #${reverted.pr}](${reverted.url}), so it is ${t.status} again in Orchid.` : `Reopened: ${t.id} is ${t.status} again in Orchid.${why}`);
      r.reopened.push(t.issue);
    }
  });

  // Stream PRs, and whether each links its tasks' issues.
  const prs = new Map<string, { number: number; url: string; body: string; merged: boolean }>();
  await step("pull requests", async () => {
    for (const s of ledger.listStreams()) {
      if (!s.branch || s.status === "dropped") continue;
      const pr = await source.findPullRequest(s.branch);
      if (!pr) continue;
      prs.set(s.id, pr);
      ledger.setSetting(`github.pr:${s.id}`, JSON.stringify({ number: pr.number, url: pr.url }));
      // Only the tasks whose work the PR carries: "Closes #n" for a task merely routed here
      // would close its issue when the PR merges, with the work undone.
      const issues = [...new Set(tasksInBranch(ledger, s.id, options.probe).filter((t) => t.issue).map((t) => t.issue!))];
      const missing = issues.filter((n) => !new RegExp(`#${n}\\b`).test(pr.body));
      const key = `github.prlinks:${s.id}`;
      const sig = `${pr.number}:${missing.join(",")}`;
      if (missing.length && ledger.getSetting(key) !== sig) {
        const mode = gateMode(config, "pr_links");
        if (mode !== "off") ledger.logEvent(mode === "block" ? "gate.blocked" : "gate.would_block", { gate: "pr_links", stream: s.id, pr: pr.number, missing }, "github");
        r.prLinks.push({ stream: s.id, pr: pr.number, missing });
      }
      ledger.setSetting(key, sig);
    }
  });

  // Close what is finished: done and on the default branch with the PR linked, dropped as not
  // planned. Done work still on its branch keeps the issue open, labelled as waiting to land.
  const base = baseOf(config);
  const landing = (t: Task): Landing => taskLanding(ledger, t, { probe: options.probe, pr: t.stream_id ? prs.get(t.stream_id) : undefined });
  // What has landed is recorded with its proof, so every surface shows built, landed or verified
  // without asking git itself (work-state.ts).
  await step("landings", async () => {
    for (const t of ledger.listTasks().filter((x) => x.status === "done")) {
      const l = landing(t);
      if (!l.landed) continue;
      const pr = t.stream_id ? prs.get(t.stream_id) : undefined;
      recordLanding(ledger, t.id, { ...(pr?.merged ? { pr: { number: pr.number, url: pr.url } } : {}), ...(l.commit ? { commit: l.commit } : {}) });
    }
  });
  const unfinished = (o: Task) => (o.status !== "done" && o.status !== "dropped") || (o.status === "done" && !landing(o).landed);
  await step("closing", async () => {
    for (const t of ledger.listTasks()) {
      if (!t.issue || (t.status !== "done" && t.status !== "dropped") || ledger.getSetting(`github.closed:${t.id}`)) continue;
      // Only a task with a recorded passing run closes its issue, and the comment names that run.
      // A task marked done without one (imported as done, or forced) leaves the issue open
      // (a large project's setup: 11 issues would have closed with a "tests passed" note nobody earned).
      const evidence = t.status === "done" ? lastPassingRun(ledger, t.id) : undefined;
      if (t.status === "done" && !evidence) {
        r.unverified.push(t.id);
        continue;
      }
      const landed = t.status === "done" ? landing(t) : ({ landed: true } as const);
      if (!landed.landed) {
        r.waiting.push({ task: t.id, branch: landed.branch, pr: landed.pr });
        const sig = `${landed.branch ?? ""}:${landed.pr ?? ""}`;
        if (ledger.getSetting(`github.waiting:${t.id}`) !== sig) {
          ledger.setSetting(`github.waiting:${t.id}`, sig);
          await source.addLabels(t.issue, [WAITING_LABEL]);
          const where = landed.branch ? ` on \`${landed.branch}\`` : "";
          const pr = landed.pr ? ` PR #${landed.pr} carries it.` : "";
          await source.comment(t.issue, `Built${where}, not landed on ${base} yet.${pr} This issue closes when the work is on ${base}.`);
        }
        continue;
      }
      if (ledger.getSetting(`github.waiting:${t.id}`)) {
        ledger.setSetting(`github.waiting:${t.id}`, "");
        await source.removeLabel(t.issue, WAITING_LABEL);
      }
      // An issue several tasks share (Tasks 1 to 3 of #113) closes with the last of them to land.
      const sharing = ledger.listTasks().filter((o) => o.issue === t.issue && o.id !== t.id);
      const open = sharing.filter(unfinished);
      if (open.length) {
        ledger.setSetting(`github.closed:${t.id}`, "shared");
        if (t.status === "done") await source.comment(t.issue, `${t.id} (${t.title}) landed on ${base}; ${open.map((o) => o.id).join(", ")} still open here.`);
        continue;
      }
      const issue = await source.get(t.issue);
      let caveat = "";
      // Landed is not enough: a fresh verifier re-runs the proof on the default branch and checks
      // every point of the issue first. What is left keeps the issue open, said once.
      if (t.status === "done" && gateMode(config, "close_verify") !== "off" && issue?.state === "open") {
        const left = uncheckedPoints(ledger, t, taskChecklist(ledger, t, issue.body));
        // Its check failed often enough that the owner is asked already (verify.ts): that answer settles it.
        const asked = closeQuestion(ledger, t);
        if (asked && !left.length) left.push(...(verification(ledger, t.id)?.points ?? []).filter((p) => !p.ok).map((p) => p.text));
        const mode = gateMode(config, "close_verify");
        // In block mode only the owner's yes closes it; the verifier's report saying a point does
        // not hold is when they are asked, with Orchid's recommendation to keep it open.
        const v = verification(ledger, t.id);
        // With the commit checked: a yes to closing one landing is none to a later one with the same points left.
        const key = closeKey([...left, v?.commit ?? ""]);
        if (left.length && mode === "block" && v && !asked) askOwnerOverride(ledger, closecheckTag(t.id), key, `Close issue #${t.issue} (${t.id}) with ${left.length} point(s) the verifier did not check: ${left.map((p) => `"${p}"`).join(", ")}?`, "reject", "Keep it open until the work does all of it.");
        if (left.length && (mode === "warn" || (asked ? isYes(asked) : ownerOverride(ledger, closecheckTag(t.id), key)))) {
          caveat = ` Closed with ${left.length} point(s) not verified on ${base}${mode === "warn" ? "" : " (the owner said yes)"}: ${left.map((p) => `"${p}"`).join(", ")}.`;
        } else if (left.length) {
          r.unchecked.push({ task: t.id, points: left });
          const sig = left.join("\n");
          if (ledger.getSetting(`github.unchecked:${t.id}`) !== sig) {
            ledger.setSetting(`github.unchecked:${t.id}`, sig);
            const proof = landingProof(ledger, t, links.commit);
            await source.comment(t.issue, `Landed on ${base}${proof ? ` (${proof.label})` : ""}, not verified yet, so this stays open.${v ? ` The verifier checked ${v.commit.slice(0, 10)}.` : ""} Left to check:\n${left.map((p) => `- [ ] ${p}`).join("\n")}`);
          }
          continue;
        }
      }
      ledger.setSetting(`github.closed:${t.id}`, t.status);
      if (!issue || issue.state === "closed") continue;
      if (t.status === "done" && evidence) {
        const pr = t.stream_id ? prs.get(t.stream_id) : undefined;
        const stream = t.stream_id ? ledger.getStream(t.stream_id) : undefined;
        const where = pr ? ` in PR #${pr.number}` : stream?.branch ? ` from branch \`${stream.branch}\`` : "";
        await source.comment(t.issue, `Landed on ${base}${where}. \`${redactSecrets(evidence.command)}\` passed on ${evidence.commit_sha?.slice(0, 10) ?? "an unknown commit"} (orchid run #${evidence.id}, ${evidence.kind}).${caveat}`);
        await source.update(t.issue, { state: "closed", stateReason: "completed" });
      } else {
        await source.update(t.issue, { state: "closed", stateReason: "not_planned" });
      }
      r.closedIssues.push(t.id);
    }
  });

  // Each stream's links (its PR and its tasks' issues), for its forum thread when they change.
  await step("links", async () => {
    for (const s of ledger.listStreams()) {
      if (s.status === "dropped") continue;
      const pr = prs.get(s.id);
      const issues = ledger
        .listTasks()
        .filter((t) => t.stream_id === s.id && t.issue && t.status !== "dropped")
        .map((t) => ({ task: t.id, number: t.issue!, url: links.issue(t.issue!) }));
      if (!pr && !issues.length) continue;
      const sig = JSON.stringify([pr?.number ?? null, issues.map((i) => i.number)]);
      if (ledger.getSetting(`github.links:${s.id}`) === sig) continue;
      ledger.setSetting(`github.links:${s.id}`, sig);
      ledger.logEvent("stream.links", { stream: s.id, pr: pr ? { number: pr.number, url: pr.url } : null, issues }, "github");
    }
  });

  // An epic per milestone, its tasks as sub-issues.
  if (gh.roadmap !== false) {
    await step("epics", async () => {
      const byPhase = new Map<string, Task[]>();
      for (const t of ledger.listTasks()) if (t.milestone && t.issue && t.status !== "dropped" && getGoal(ledger, t.milestone)) byPhase.set(t.milestone, [...(byPhase.get(t.milestone) ?? []), t]);
      for (const [phase, tasks] of byPhase) {
        let epic = Number(ledger.getSetting(`github.epic:${phase}`) ?? "0");
        if (!epic) {
          const issue = await source.create(`Epic: ${phase}`, `Roadmap phase "${phase}". Its tasks are the sub-issues; Orchid keeps them in step.`, [EPIC_LABEL, "epic"], milestoneNumbers.get(phase));
          epic = issue.number;
          markCreated(ledger, issue);
          ledger.setSetting(`github.epic:${phase}`, String(epic));
          r.epics.push(phase);
        }
        for (const t of tasks) {
          if (ledger.getSetting(`github.sub:${t.issue}`) === String(epic)) continue;
          await source.addSubIssue(epic, t.issue!);
          ledger.setSetting(`github.sub:${t.issue}`, String(epic));
        }
        // A task marked done without a passing run, or not on the default branch yet, keeps its
        // epic open, as it keeps its issue open.
        const open = tasks.some((t) => t.status !== "done" || !lastPassingRun(ledger, t.id) || !landing(t).landed);
        const was = ledger.getSetting(`github.epicstate:${phase}`);
        const now = open ? "open" : "closed";
        if (was !== now && (was || !open)) await source.update(epic, { state: now, ...(open ? {} : { stateReason: "completed" as const }) });
        ledger.setSetting(`github.epicstate:${phase}`, now);
      }
    });
  }

  // The Projects board.
  if (options.board && access?.projects === false) {
    r.skipped.push("project board: the gh login has no `project` scope (gh auth refresh -s project)");
  } else if (options.board) {
    const board = options.board;
    await step("project board", async () => {
      for (const t of ledger.listTasks()) {
        if (!t.issue) continue;
        const values = { Status: BOARD_STATUS[t.status], Lane: t.lane, Stream: t.stream_id ?? "", Target: t.milestone ?? "", Priority: String(t.priority) };
        const sig = JSON.stringify(values);
        if (ledger.getSetting(`github.board:${t.id}`) === sig) continue;
        let item = ledger.getSetting(`github.boarditem:${t.id}`);
        if (!item) {
          const issue = await source.get(t.issue);
          if (!issue?.nodeId) continue;
          item = await board.addItem(issue.nodeId);
          ledger.setSetting(`github.boarditem:${t.id}`, item);
        }
        await board.setFields(item, values);
        ledger.setSetting(`github.board:${t.id}`, sig);
        r.boardItems++;
      }
    });
  }
  return r;
}

export function formatRecordResult(r: RecordResult): string {
  const parts = [
    `in: ${r.added.length} new, ${r.promoted.length} promoted, ${r.closed.length} closed on GitHub`,
    `out: ${r.created.length} issue(s) filed, ${r.linked.length} linked to existing issues, ${r.closedIssues.length} closed, ${r.reopened.length} reopened, ${r.milestones.length} milestone(s), ${r.epics.length} epic(s), ${r.boardItems} board update(s)`,
  ];
  const lines = [`GitHub ${parts.join("; ")}.`];
  if (r.dropped.length) lines.push(`Dropped ${r.dropped.join(", ")}: their issues are decision records or epics, not work.`);
  for (const p of r.prLinks) lines.push(`PR #${p.pr} (stream ${p.stream}) does not link issue(s) ${p.missing.map((n) => `#${n}`).join(", ")}: add "Closes #n" to its description.`);
  if (r.waiting.length) lines.push(`Left open until the work is on the default branch: ${r.waiting.map((w) => `${w.task}${w.branch ? ` (on ${w.branch}${w.pr ? `, PR #${w.pr}` : ""})` : ""}`).join(", ")}.`);
  if (r.unverified.length) lines.push(`Left open: the issues of ${r.unverified.join(", ")}, marked done with no passing \`orchid run\` recorded. Record one, or close them by hand.`);
  for (const s of r.skipped) lines.push(`Skipped ${s}`);
  return lines.join("\n");
}

/** The Projects board through `gh api graphql`. Fields are looked up by name once. */
export class GhProjectBoard implements ProjectBoard {
  private project?: { id: string; fields: Map<string, { id: string; options?: Map<string, string> }> };

  constructor(
    private readonly owner: string,
    private readonly number: number,
    private readonly gh = "gh",
    private readonly run: CliRunner = execRunner,
  ) {}

  private async graphql<T>(query: string, vars: Record<string, string | number>): Promise<T> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
    const stdout = await this.run(this.gh, args);
    const body = JSON.parse(stdout) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
    return body.data!;
  }

  private async load() {
    if (this.project) return this.project;
    const fields = `fields(first: 50) { nodes { ... on ProjectV2FieldCommon { id name } ... on ProjectV2SingleSelectField { id name options { id name } } } }`;
    type P = { id: string; fields: { nodes: { id: string; name: string; options?: { id: string; name: string }[] }[] } } | null;
    let p: P = null;
    for (const kind of ["user", "organization"]) {
      try {
        const d = await this.graphql<Record<string, { projectV2: P } | null>>(`query($login: String!, $n: Int!) { ${kind}(login: $login) { projectV2(number: $n) { id ${fields} } } }`, { login: this.owner, n: this.number });
        p = d[kind]?.projectV2 ?? null;
        if (p) break;
      } catch {
        // Try the other owner kind.
      }
    }
    if (!p) throw new Error(`No project #${this.number} for ${this.owner}, or no access (gh auth refresh -s project)`);
    this.project = {
      id: p.id,
      fields: new Map(p.fields.nodes.filter((f) => f?.name).map((f) => [f.name.toLowerCase(), { id: f.id, options: f.options ? new Map(f.options.map((o) => [o.name.toLowerCase(), o.id])) : undefined }])),
    };
    return this.project;
  }

  async addItem(issueNodeId: string): Promise<string> {
    const p = await this.load();
    const d = await this.graphql<{ addProjectV2ItemById: { item: { id: string } } }>(
      "mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }",
      { p: p.id, c: issueNodeId },
    );
    return d.addProjectV2ItemById.item.id;
  }

  async setFields(itemId: string, values: Record<string, string>): Promise<void> {
    const p = await this.load();
    for (const [name, value] of Object.entries(values)) {
      const field = p.fields.get(name.toLowerCase());
      if (!field || (!value && !field.options)) continue;
      if (field.options) {
        const option = field.options.get(value.toLowerCase());
        if (!option) continue;
        await this.graphql(
          "mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) { updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { singleSelectOptionId: $o } }) { projectV2Item { id } } }",
          { p: p.id, i: itemId, f: field.id, o: option },
        );
      } else {
        await this.graphql(
          "mutation($p: ID!, $i: ID!, $f: ID!, $t: String!) { updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { text: $t } }) { projectV2Item { id } } }",
          { p: p.id, i: itemId, f: field.id, t: value },
        );
      }
    }
  }
}

/** In-memory board for tests. */
export class FakeProjectBoard implements ProjectBoard {
  readonly items = new Map<string, Record<string, string>>();
  async addItem(issueNodeId: string): Promise<string> {
    const id = `item-${issueNodeId}`;
    if (!this.items.has(id)) this.items.set(id, {});
    return id;
  }
  async setFields(itemId: string, values: Record<string, string>): Promise<void> {
    this.items.set(itemId, { ...this.items.get(itemId), ...values });
  }
}

/**
 * Reads from GitHub, but records every write instead of making it. Issues and milestones it
 * "creates" get numbers from 900000 up, so later steps of the same pass can refer to them.
 */
export class DryRunIssueSource implements IssueSource {
  readonly actions: string[] = [];
  private readonly made = new Map<number, Issue>();
  private nextNumber = 900_000;
  private nextMilestone = 900_000;
  constructor(private readonly real: IssueSource) {}

  list(label: string): Promise<Issue[]> {
    return this.real.list(label);
  }
  async get(number: number): Promise<Issue | undefined> {
    return this.made.get(number) ?? this.real.get(number);
  }
  listMilestones(): Promise<Milestone[]> {
    return this.real.listMilestones();
  }
  findPullRequest(branch: string): Promise<PullRequest | undefined> {
    return this.real.findPullRequest(branch);
  }
  comments(number: number, limit: number): Promise<IssueComment[]> {
    return this.real.comments(number, limit);
  }
  access(): Promise<GitHubAccess> {
    return this.real.access();
  }
  async addLabels(number: number, labels: string[]): Promise<void> {
    this.actions.push(`label #${number}: + ${labels.join(", ")}`);
  }
  async removeLabel(number: number, label: string): Promise<void> {
    this.actions.push(`label #${number}: - ${label}`);
  }
  async comment(number: number, body: string): Promise<void> {
    this.actions.push(`comment on #${number}: ${body.split(LINE_BREAK)[0]!.slice(0, 100)}`);
  }
  async create(title: string, body: string, labels: string[], milestone?: number): Promise<Issue> {
    const number = this.nextNumber++;
    const issue: Issue = { number, nodeId: `dry-${number}`, title, body, state: "open", labels: [...labels], milestone: null };
    this.made.set(number, issue);
    this.actions.push(`create issue "${title}" [${labels.join(", ")}]${milestone ? ` in milestone ${milestone >= 900_000 ? "(new)" : milestone}` : ""}`);
    return issue;
  }
  async update(number: number, patch: { state?: "open" | "closed"; stateReason?: "completed" | "not_planned"; title?: string; body?: string; milestone?: number | null }): Promise<void> {
    this.actions.push(`update #${number >= 900_000 ? "(new)" : number}: ${JSON.stringify(patch)}`);
  }
  async createMilestone(title: string, _description: string): Promise<Milestone> {
    this.actions.push(`create milestone "${title}"`);
    return { number: this.nextMilestone++, title, state: "open", description: _description };
  }
  async addSubIssue(parent: number, child: number): Promise<void> {
    this.actions.push(`sub-issue: ${child >= 900_000 ? "(new)" : `#${child}`} under ${parent >= 900_000 ? "(new epic)" : `#${parent}`}`);
  }
}

/** Records board writes instead of making them. */
export class DryRunBoard implements ProjectBoard {
  constructor(private readonly actions: string[]) {}
  async addItem(issueNodeId: string): Promise<string> {
    this.actions.push(`board: add ${issueNodeId}`);
    return `dry-item-${issueNodeId}`;
  }
  async setFields(itemId: string, values: Record<string, string>): Promise<void> {
    this.actions.push(`board: ${itemId.replace("dry-item-", "")} ${Object.entries(values).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  }
}

/**
 * A full pass against a throwaway copy of the ledger with writes recorded, not made: what
 * `orchid issues sync` would do. The real ledger and GitHub are left as they are.
 */
export async function previewGitHub(ledger: Ledger, config: OrchidConfig, source: IssueSource, options: RecordOptions = {}): Promise<{ result: RecordResult; actions: string[] }> {
  const dir = scratchDir("orchid-dry-");
  const file = path.join(dir, "orchid.db");
  try {
    ledger.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const copy = new LedgerClass(file);
    try {
      const dry = new DryRunIssueSource(source);
      const board = options.board ? new DryRunBoard(dry.actions) : undefined;
      const result = await syncGitHub(copy, config, dry, { ...options, board });
      return { result, actions: dry.actions };
    } finally {
      copy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
