import { isYes, latestOwnerDecision } from "./answers.js";
import type { GateName } from "./gate-names.js";
import { identityGate } from "../identity/identity.js";
import { acceptanceGate, approvalTag, planApproval, planSections, specGate } from "./spec.js";
import { dependencyAnswer, reviewGates } from "./review.js";
import { isDraft } from "./plans.js";
import { dependencyTag } from "./dependency-question.js";
import { plannedDependencies } from "../checks/dependencies.js";
import { doneWhenLines, selfCheckGate, selfcheckTag, unreadPlanDoneWhen } from "./selfcheck.js";
import { ownerOverride } from "./override.js";
import { needsReproduction } from "../streams/verify.js";
import { hasFinding, isSpikeTask } from "../streams/spike.js";
import { streamNotesPath } from "../streams/next.js";
import { effectiveMode, RANK } from "./modes.js";
import { baseOf } from "../streams/landed.js";
import { acknowledge, formatWarning, GATE_FIX, getWarning, raiseWarning, settleWarnings, warningId, type WarningInput } from "./warnings.js";
import { plannedRegressions } from "../maintenance/health.js";
import { ratchetGate } from "../maintenance/ratchet.js";
import { docAreas, touchedWithoutDocs } from "../docs/docs.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findingTestTag, regressionTestCheck } from "../bugs/bugs.js";
import { evidenceCommandGate } from "./evidence-command.js";
import type { Enforcement, OrchidConfig } from "../config.js";
import { readGitState, type GitStateReader } from "../git/git-state.js";
import { sharedReads } from "../git/gate-read.js";
import { UNREADABLE_DEPENDENCY, type Ledger, type Task } from "./ledger.js";
import type { Risk, TaskStatus } from "./schema.js";
import { readText } from "../text/lines.js";

/**
 * Task gates (design doc, "Task states and gates"). A task moves forward only when the
 * ledger holds the evidence for the move, and the model never writes that evidence itself.
 */

export const PLAN_SECTIONS = ["Scope", "Done when", "Risk", "Test plan", "Files"] as const;

export interface PlanCheck {
  ok: boolean;
  missing: string[];
  risk?: Risk;
}

/** Where a task's plan lives: `.orchid/plans/<task>.md` in the main worktree, shared by all worktrees. */
export function planPath(orchidDir: string, taskId: string): string {
  return path.join(orchidDir, "plans", `${taskId}.md`);
}

/** A plan needs a testable outcome, even when its task has no issue or spec. */
export function checkPlan(text: string): PlanCheck {
  const sections = planSections(text);
  const missing: string[] = PLAN_SECTIONS.filter((s) => {
    const body = sections.get(s.toLowerCase()) ?? "";
    return s === "Done when" ? !doneWhenLines(text, "done when").length : !body.trim();
  });
  // The definition of high risk sits in a comment in drafts and the template; only the plan's own words set the tier.
  const riskText = (sections.get("risk") ?? "").replace(/<!--[\s\S]*?-->/g, "").toLowerCase();
  const risk = (["high", "medium", "low"] as const).find((r) => new RegExp(`\\b${r}\\b`).test(riskText));
  if (!missing.includes("Risk") && !risk) missing.push("Risk (say low, medium or high)");
  // Orchid's own draft (see plans.ts) needs reading first; the marker line is the proof.
  if (isDraft(text)) missing.push("a check of Orchid's draft (delete the draft line at the top once you have)");
  return { ok: missing.length === 0, missing, risk };
}

/**
 * What high risk means, proportionately (#286 D4): the plan template, the drafted plan and the
 * gates use this one definition. High risk is strict and waits for the owner's plan approval.
 */
export const HIGH_RISK_MEANS =
  "High risk means it touches security, permissions or sandboxing; spending; publishing; the owner's config or protected files; " +
  "or it can lose data; or it is a consequential architecture change that is hard to reverse, " +
  "or a compatibility break or data migration that is hard to undo for users or their data. " +
  "Ordinary engineering (refactors, internal changes, tests) is not high risk.";

/** The plan's Done when section guide: the template and the draft share it, so the format is one shape (#650). */
export const DONE_WHEN_GUIDE = "<!-- One bullet per thing that must be true when the task is done. Each bullet is required at the done gate, with the test or command that proves it. -->";

export const PLAN_TEMPLATE = `# <task id>: <title>

## Scope
What changes, and what is deliberately left out.

## Done when
${DONE_WHEN_GUIDE}

## Risk
low | medium | high, and why. High-risk plans wait for the owner's approval.
<!-- ${HIGH_RISK_MEANS} -->

## Test plan
Which tests prove it works, run with \`orchid run test --task <id> -- <command>\`.

## Files
The files or folders this task will touch.

## Redo-better candidates
Optional: leave it out when there is nothing worth naming. What in this area should be redone
better, each with its cost, its benefit and a decision (now, later as an \`orchid stream note\`,
or never).
`;

export interface GateContext {
  ledger: Ledger;
  /** The project's `.orchid` folder. */
  orchidDir: string;
  /** The main worktree, used when the task has no worktree of its own. */
  root: string;
  git?: GitStateReader;
  /** For rules that read the config, such as the regression-test rule for bug fixes. */
  config?: OrchidConfig;
}

export interface GateResult {
  ok: boolean;
  reason?: string;
  /** Fields the move sets as a side effect (plan path, risk). */
  patch?: Partial<Pick<Task, "plan_path" | "risk">>;
  /** Which gate refused: promote, plan, approval, order, deps, evidence or regression. Each can have its own enforcement mode. */
  gate?: GateName;
  /** The fix for a warning raised from this result, where the gate's usual one (GATE_FIX) would mislead. */
  fix?: string;
  /**
   * Orchid's own record that settles a finding (selfcheck.ts, #638). checkMove hands it on only when
   * no other gate blocks, and the caller makes it only at the point the move happens: judging and a
   * refused move have no side effects.
   */
  record?: () => void;
}

const ORDER: Partial<Record<TaskStatus, number>> = { inbox: 0, planned: 1, ready: 2, running: 3, verifying: 4, done: 5 };

export { approvalTag };
/** The planned-regression approval question for a task. */
export const regressionTag = (taskId: string) => `regression:${taskId}`;

/** Where the task's code is: its owner's worktree, else its stream's, else the main worktree. */
export function taskWorktree(ctx: GateContext, task: Task): string {
  const owner = task.owner_agent ? ctx.ledger.getAgent(task.owner_agent) : undefined;
  if (owner?.worktree_path && existsSync(owner.worktree_path)) return owner.worktree_path;
  const viaAgent = ctx.ledger.listAgents().find((a) => a.task_id === task.id && a.worktree_path && existsSync(a.worktree_path));
  if (viaAgent?.worktree_path) return viaAgent.worktree_path;
  if (task.stream_id) {
    const row = ctx.ledger.db.prepare("SELECT worktree FROM streams WHERE id = ?").get(task.stream_id) as { worktree: string | null } | undefined;
    if (row?.worktree && existsSync(row.worktree)) return row.worktree;
  }
  return ctx.root;
}

/** Check whether `task` may move to `to`. Backward moves, blocked, paused and dropped are always allowed. */
/** The latest adversarial review recorded for a task (`orchid task review --adversarial`). */
export function adversarialReview(ledger: Ledger, taskId: string): { verdict: string; commit: string | null } | undefined {
  const e = ledger
    .listEvents({ kind: "task.reviewed", task: taskId, limit: 100_000 })
    .filter((x) => x.payload.adversarial)
    .at(-1);
  return e ? { verdict: String(e.payload.verdict), commit: (e.payload.commit as string | null) ?? null } : undefined;
}

export function checkMove(ctx: GateContext, task: Task, to: TaskStatus, options: { promoted?: boolean; strict?: boolean } = {}): GateResult {
  // Every gate asks git for the branch's base and changes: one answer each for the whole judgment (#662).
  return sharedReads(() => judgeMove(ctx, task, to, options));
}

function judgeMove(ctx: GateContext, task: Task, to: TaskStatus, options: { promoted?: boolean; strict?: boolean }): GateResult {
  const from = task.status;
  // A replacement worker can start on an already running task whose prerequisites changed.
  if (from === to && to !== "running") return { ok: true };
  if (to === "blocked" || to === "paused" || to === "dropped" || to === "inbox") return { ok: true };
  const fromRank = ORDER[from];
  const toRank = ORDER[to]!;

  switch (to) {
    case "planned":
      if (from === "inbox" && !options.promoted) {
        return { ok: false, reason: `${task.id} is in the inbox. Only the owner promotes it: \`orchid task promote ${task.id}\` or the Promote button.`, gate: "promote" };
      }
      return { ok: true };
    case "ready": {
      // Coming back from running, verifying, blocked or paused: it already passed this gate.
      if (fromRank !== undefined && fromRank > toRank) return { ok: true };
      if (from !== "inbox" && from !== "planned") return { ok: true };
      if (from === "inbox" && !options.promoted) {
        return { ok: false, reason: `${task.id} is in the inbox. Promote it first: \`orchid task promote ${task.id}\`.`, gate: "promote" };
      }
      const file = planPath(ctx.orchidDir, task.id);
      if (!existsSync(file)) {
        const template = path.join(ctx.orchidDir, "plans", "TEMPLATE.md");
        // The refusal points at the template, so make sure it is there (a wiped .orchid loses it).
        try {
          if (!existsSync(template)) {
            mkdirSync(path.dirname(template), { recursive: true });
            writeFileSync(template, PLAN_TEMPLATE);
          }
        } catch {
          // Read-only checkout: the sections are named in the message anyway.
        }
        return { ok: false, reason: `${task.id} has no plan. Write ${file} with ## Scope, ## Done when, ## Risk, ## Test plan and ## Files (template: ${template}).`, gate: "plan" };
      }
      const text = readText(file);
      const plan = checkPlan(text);
      // A spike is exploration (#136): its plan needs only a Scope that says what it should teach.
      if (isSpikeTask(ctx.ledger, task.id)) {
        const missing = plan.missing.filter((m) => !/^(Done when|Risk|Test plan|Files)\b/.test(m));
        if (missing.length) return { ok: false, reason: `The plan for ${task.id} (a spike) is missing: ${missing.join(", ")}. A spike's plan needs only ## Scope: the question it answers and what it should teach.`, gate: "plan" };
        return { ok: true, patch: { plan_path: file } };
      }
      // A draft's guessed medium risk must not turn its warning into a block.
      const patch = { plan_path: file, risk: isDraft(text) && plan.risk === "medium" ? undefined : plan.risk };
      const unread = unreadPlanDoneWhen(task.id, file, text);
      let problem: GateResult | undefined;
      if (unread || !plan.ok) {
        const hint = plan.missing.includes("Done when") ? ' Add at least one testable bullet under "## Done when".' : "";
        problem = { ok: false, reason: unread ?? `The plan for ${task.id} is missing: ${plan.missing.join(", ")}.${hint}`, patch, gate: "plan" };
        // A missing section in warn mode cannot hide a required approval or a blocking gate below.
        const risk = patch.risk ?? task.risk;
        if (!ctx.config || RANK[effectiveMode(ctx.ledger, ctx.config, "plan", { ...task, risk })] >= RANK.block) return problem;
      }
      if (plan.risk === "high") {
        // Where the spec gate holds the task, its spec is written first, so the one approval the
        // owner gives covers both (#286 D3). Where it only warns, the approval is asked as before.
        const holds = ctx.config && RANK[effectiveMode(ctx.ledger, ctx.config, "spec", { ...task, risk: "high" })] >= RANK.block;
        const spec = holds && !planApproval(ctx.ledger, task.id) ? specGate(ctx.ledger, ctx.config!, task, file, text, plan.risk, docAreas(ctx.root, ctx.config!.docs)) : undefined;
        if (spec && !/approves its spec/.test(spec.reason)) return { ...spec, patch };
        if (!planApproval(ctx.ledger, task.id)) {
          const q = latestOwnerDecision(ctx.ledger, approvalTag(task.id));
          return { ok: false, reason: `${task.id} is high risk and needs the owner's approval of its plan${q?.status === "open" ? ` (question #${q.id} is waiting)` : ""}. ${HIGH_RISK_MEANS}`, patch, gate: "approval" };
        }
      }
      // A planned regression (a refactor that gets worse before it gets better) is approved at planning time.
      if (plannedRegressions(text).length) {
        const q = latestOwnerDecision(ctx.ledger, regressionTag(task.id));
        if (!q || !isYes(q)) {
          return { ok: false, reason: `${task.id}'s plan declares planned regressions, which need the owner's approval${q?.status === "open" ? ` (question #${q.id} is waiting)` : ""}.`, patch, gate: "approval" };
        }
      }
      // A dependency the plan adds is asked about before a worker builds around it (#641).
      const answer = dependencyAnswer(ctx.ledger, task);
      for (const name of plannedDependencies(text)) {
        const said = answer(name);
        if (said.kind === "approved") continue;
        const why =
          said.kind === "forbidden" ? "the owner asked for no dependencies. Take it out of the plan" :
          said.kind === "waiting"
            ? `question #${said.question} is waiting`
            : said.kind === "declined"
              ? `the owner declined it in question #${said.question}: take it out of the plan and do without it`
              : `ask once: \`orchid question ask "Add the dependency ${name}? <version range, licence, maintenance status, what writing it by hand would cost>" --type confirm --about ${dependencyTag(name)} --recommend <approve|reject> --why "<one line>"\``;
        return { ok: false, reason: `${task.id}'s plan adds the dependency ${name}, which the owner hasn't approved (${why}).`, patch, gate: "dependency" };
      }
      // Features, foundations and large tasks carry a spec in the plan.
      if (ctx.config) {
        const spec = specGate(ctx.ledger, ctx.config, task, file, text, plan.risk, docAreas(ctx.root, ctx.config.docs));
        if (spec) return { ...spec, patch };
      }
      // Off by default (#140): checked only where a project turns the gate on, so it never hides the repro check below.
      if (ctx.config && effectiveMode(ctx.ledger, ctx.config, "redo_better", task) !== "off" && !/^#{1,3}\s+redo-better candidates\s*$/im.test(text)) {
        return { ok: false, reason: `The plan for ${task.id} has no "## Redo-better candidates" section. List what in this area should be redone better, with cost, benefit and a decision ("None found" is an answer).`, patch, gate: "redo_better" };
      }
      // An issue's task is worked only once a fresh verifier has reproduced the issue (verify.ts).
      if (needsReproduction(ctx.ledger, task)) {
        return { ok: false, reason: `Issue #${task.issue} is not reproduced yet. Start an orchid:verifier worker (not the implementer) to reproduce it and record the proof: orchid task repro ${task.id} --command "<command or test>" --output "<what is wrong>".`, patch, gate: "repro" };
      }
      return problem ?? { ok: true, patch };
    }
    case "running": {
      let order: GateResult | undefined;
      if (from === "inbox" && !options.promoted) {
        order = { ok: false, reason: `${task.id} is in the inbox. Only the owner promotes it: \`orchid task promote ${task.id}\` or the Promote button.`, gate: "promote" };
      } else if (fromRank !== undefined && fromRank < ORDER.ready!) {
        order = { ok: false, reason: `${task.id} is ${from}. It must be ready (planned, with a plan file) before work starts.`, gate: "order" };
      }
      // As at done, a warning can't hide a block. Show unfinished prerequisites ahead of an order warning.
      if (order && (!ctx.config || RANK[effectiveMode(ctx.ledger, ctx.config, order.gate, task)] >= RANK.block || effectiveMode(ctx.ledger, ctx.config, "deps", task) === "off")) return order;
      if (task.depends_on.includes(UNREADABLE_DEPENDENCY)) {
        return { ok: false, reason: `${task.id}'s depends_on in the ledger can't be read, so it counts as waiting on an unfinished task. Set it again: orchid task update ${task.id} --depends <ids>.`, gate: "deps", fix: `set depends_on again (orchid task update ${task.id} --depends <ids>), then move it.` };
      }
      const waiting = task.depends_on.filter((id) => ctx.ledger.getTask(id)?.status !== "done");
      if (waiting.length) return { ok: false, reason: `${task.id} depends on ${waiting.join(", ")}, not done yet.`, gate: "deps" };
      return order ?? { ok: true };
    }
    case "verifying":
      if (fromRank !== undefined && fromRank < ORDER.running!) {
        return { ok: false, reason: `${task.id} is ${from}; it has to be worked on (running) before it is verified.`, gate: "order" };
      }
      return { ok: true };
    case "done": {
      // A spike's code is thrown away, so no production gate applies; what it taught is its evidence (#136).
      if (isSpikeTask(ctx.ledger, task.id)) {
        if (hasFinding(ctx.ledger, task, task.stream_id ? streamNotesPath(ctx.orchidDir, task.stream_id) : undefined)) return { ok: true };
        const where = task.stream_id ? ` or a line "Finding (${task.id}): ..." in orchid stream note ${task.stream_id}` : "";
        return { ok: false, reason: `${task.id} is a spike: record what it taught first: orchid task done ${task.id} --finding "<what you learned>"${where}.`, gate: "evidence" };
      }
      const cwd = taskWorktree(ctx, task);
      const read = (ctx.git ?? readGitState)(cwd);
      // A tree git can't read is not a clean one (#322 review): a damaged index hides uncommitted changes.
      if (!read.ok) return { ok: false, reason: `Orchid can't tell the state of ${cwd}: ${read.why}. Fix the checkout (\`git status\` shows what git says), then try again.`, gate: "evidence" };
      const state = read.out;
      if (!state.commit) return { ok: false, reason: `Could not read the git head in ${cwd}, so ${task.id} has no evidence.`, gate: "evidence" };
      const run = ctx.ledger.passingRun(task.id, state.commit);
      if (!run) {
        return {
          ok: false,
          reason:
            `${task.id} has no passing run on ${state.commit.slice(0, 10)} (${state.branch ?? "detached"} in ${cwd}) from a clean tree. ` +
            `Commit, then run \`orchid run test --task ${task.id} -- <test command>\`.`,
          gate: "evidence",
        };
      }
      if (state.clean === false) return { ok: false, reason: `${cwd} has uncommitted changes. Commit them and run the tests again.`, gate: "evidence" };
      if (state.clean !== true) return { ok: false, reason: `Orchid can't tell whether ${cwd} has uncommitted changes. Fix the checkout (\`git status\` shows what git says), then try again.`, gate: "evidence" };
      const kinds = ctx.config?.checks?.requiredKinds ?? [];
      const lacking = kinds.filter((k) => !ctx.ledger.passingRun(task.id, state.commit!, k));
      if (lacking.length) {
        const how = lacking.map((k) => (k === "check" ? `orchid check --task ${task.id}` : `orchid run ${k} --task ${task.id} -- <command>`)).join("; ");
        return { ok: false, reason: `${task.id} also needs a passing ${lacking.join(", ")} run on ${state.commit.slice(0, 10)}: ${how}.`, gate: "evidence" };
      }
      if (ctx.config) {
        const missing = regressionTestCheck(ctx.ledger, ctx.config, task, cwd);
        // A finding that can't be tested deterministically passes only on the owner's yes for this exact commit.
        if (missing && !ownerOverride(ctx.ledger, findingTestTag(task.id), state.commit.slice(0, 10))) return { ok: false, reason: missing, gate: "regression" };
      }
      // Strict (high risk, or set for this task): an adversarial review that came back clean on this commit.
      if (options.strict) {
        const review = adversarialReview(ctx.ledger, task.id);
        if (!review || review.verdict !== "clean" || review.commit !== state.commit) {
          return {
            ok: false,
            reason:
              `${task.id} is strict and needs a clean adversarial review of ${state.commit.slice(0, 10)}` +
              (review ? ` (the last one was ${review.verdict} on ${review.commit?.slice(0, 10) ?? "an unknown commit"})` : "") +
              `. Have an orchid:reviewer worker review it adversarially, then \`orchid task review ${task.id} --adversarial --verdict clean\`.`,
            gate: "review",
          };
        }
      }
      // Code health: budgets and ratchets, judged here and at merge only, never per commit.
      // Every gate runs, then each applies its own mode (#141): a warn finding an agent gives a reason
      // for must never hide a later gate that blocks.
      if (ctx.config) {
        const config = ctx.config;
        const findings: GateResult[] = [];
        const add = (r: GateResult | undefined) => {
          if (r) findings.push(r);
        };
        add(ratchetGate(ctx.ledger, config, task, state.commit));
        // The evidence ran the project's test command, not just any command that passed.
        add(evidenceCommandGate(ctx.ledger, config, task, state.commit, cwd));
        // Acceptance criteria in the spec map to tests this branch changed.
        add(acceptanceGate(ctx.ledger, task, task.plan_path ?? planPath(ctx.orchidDir, task.id), cwd, baseOf(config)));
        // Modularity and comment hygiene on what the branch adds.
        add(reviewGates(ctx.ledger, config, task, cwd, state.commit));
        // Docs: code their docs cover changed, and no doc did (warn by default).
        const stale = touchedWithoutDocs(cwd, docAreas(cwd, config.docs), baseOf(config));
        if (stale.length) add({ ok: false, reason: stale.map((f) => f.message).join(" "), gate: "docs" });
        // Visual identity: search notes for new assets and tokens, look tests and screenshots for UI work.
        add(identityGate(ctx.ledger, config, task, cwd, state.commit, Boolean(options.strict)));
        // The worker's self-check (selfcheck.ts).
        if (effectiveMode(ctx.ledger, config, "selfcheck", task) !== "off") {
          const checked = selfCheckGate(ctx.ledger, task, cwd, baseOf(config), { root: ctx.root, config, commit: state.commit });
          // Past an incomplete self-check only on the owner's yes for this exact commit.
          if (checked && !ownerOverride(ctx.ledger, selfcheckTag(task.id), state.commit.slice(0, 10))) add(checked);
        }
        // The first blocking finding refuses; else the first warning (off-mode findings go last).
        const rank = (r: GateResult) => RANK[effectiveMode(ctx.ledger, config, r.gate, task)];
        // Orchid's own record settles its finding once nothing else blocks; it goes back to the caller unmade.
        const own = findings.find((r) => r.record);
        const record = own && !findings.some((r) => r !== own && rank(r) >= RANK.block) ? own.record : undefined;
        if (record) findings.splice(findings.indexOf(own!), 1);
        const first = findings.find((r) => rank(r) >= RANK.block) ?? findings.find((r) => rank(r) === RANK.warn) ?? findings[0];
        if (first) {
          const warned = findings.filter((r) => r !== first && rank(r) === RANK.warn).map((r) => r.gate);
          return warned.length && rank(first) >= RANK.block ? { ...first, reason: `${first.reason} (Also warned: ${warned.join(", ")}.)` } : { ...first, record };
        }
        if (record) return { ok: true, record };
      }
      return { ok: true };
    }
  }
  return { ok: true };
}

export interface GateOutcome extends GateResult {
  /** The move went ahead (allowed, warn mode, off, or forced). */
  applied: boolean;
  warning?: string;
}

/** A gate's reason without commit hashes, so the same problem on a new commit is the same warning. */
const stableSpot = (reason: string) => reason.replace(/\b[0-9a-f]{7,40}\b/g, "<commit>");

/**
 * Apply the enforcement mode to a gate result: off ignores it, warn logs
 * `gate.would_block` and lets the move through, block refuses. `force` (owner only) always passes and is logged.
 * Each try of a move settles the warnings earlier tries of it raised: the gates ran again, so a
 * warning they no longer give is resolved.
 */
export function enforce(
  ledger: Ledger,
  mode: Enforcement,
  task: Task,
  to: TaskStatus,
  result: GateResult,
  options: { force?: boolean; actor?: string; reason?: string; requireReason?: boolean; hookCommand?: string } = {},
): GateOutcome {
  const rule = result.gate ?? "gate";
  const input: WarningInput | undefined = result.ok ? undefined : { rule, task: task.id, message: result.reason ?? "", fix: result.fix ?? GATE_FIX[rule] ?? "see the message.", spot: stableSpot(result.reason ?? ""), move: to };
  settleWarnings(ledger, task.id, (w) => w.move === to, input && mode === "warn" ? [warningId(input)] : [], options.actor ?? "agent");
  if (result.ok || mode === "off" || !input) return { ...result, applied: true };
  const payload = { gate: result.gate ?? null, task: task.id, from: task.status, to, reason: result.reason };
  if (options.force) {
    ledger.logEvent("gate.forced", payload, options.actor);
    return { ...result, applied: true, warning: `Forced past the gate: ${result.reason}` };
  }
  if (mode === "warn") {
    // The warn-mode standard: a specific warning with an id; an agent goes ahead only with a reason.
    const raised = raiseWarning(ledger, input, { hookCommand: options.hookCommand });
    const stored = getWarning(ledger, raised.id);
    if (stored && !stored.reason && options.reason) acknowledge(ledger, raised.id, options.reason, options.actor ?? "agent");
    // Nothing stored: a reason accepted on another task of the stream covers it (raiseWarning's `covered`).
    const known = getWarning(ledger, raised.id) ?? raised.covered;
    if (!known) throw new Error(`Orchid stored no warning ${raised.id} for this move and found no reason that covers it.`);
    if (options.requireReason && !known.reason) {
      ledger.logEvent("gate.would_block", { ...payload, warning: raised.id, held: true }, options.actor);
      const retry = options.actor === "hook" ? "" : ' Or rerun this move with --reason "<reason>".';
      return { ...result, applied: false, warning: formatWarning(known, options.hookCommand) + retry };
    }
    ledger.logEvent("gate.would_block", { ...payload, warning: raised.id }, options.actor);
    return { ...result, applied: true, warning: known.reason ? `Went ahead past warning ${known.id} [${rule}]: "${known.reason}". ${result.reason}` : `Warning (block mode would refuse this): ${formatWarning(known, options.hookCommand)}` };
  }
  ledger.logEvent("gate.blocked", { ...payload, mode }, options.actor);
  return { ...result, applied: false };
}
