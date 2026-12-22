import { redactSecrets } from "../ledger/redact.js";
import { existsSync } from "node:fs";
import { checkWorktreePath } from "../git/check-worktree.js";
import type { Command } from "commander";
import path from "node:path";
import { agentPath, callerOf, ownerAnswered } from "../authority/index.js";
import { ownerRequest } from "../direction/record.js";
import { objectiveOf, requestContext } from "../streams/checklist.js";
import type { Task } from "../ledger/ledger.js";
import { askedAbout, questionRefs, reviewWaitsFor } from "../streams/worker-status.js";
import { maintenanceKeeps } from "../actors/index.js";
import { reachLines } from "../docs/hits.js";
import { loadConfig } from "../config.js";
import { gitState } from "../git/git-state.js";
import { taskWorktree } from "../ledger/gates.js";
import type { Project } from "../ledger/project.js";
import { changedPromiseDocs, parseSelfCheck, recordSelfCheck, selfCheckProblemsAt, selfCheckTemplate, taskDoneWhen, unreadDoneWhen } from "../ledger/selfcheck.js";
import { blindBrief, finishBlindReview, reviewedFiles, pendingBlindReviews, recordFinding, reviewCaller, type FindingInput } from "../streams/blind-review.js";
import { baseOf, landedRef } from "../streams/landed.js";
import { prRequired } from "../streams/merge.js";
import { reviewHolds } from "../streams/task-review.js";
import { commitAt } from "../git/gate-read.js";
import { awaitingVerification, CANT_REPRODUCE_LABEL, checkRecorderProblem, closeQuestion, independenceProblem, recordVerification, ownerFiled, parseVerification, recordCantReproduce, recordReproduction, reproduction, taskChecklist, uncheckedPoints } from "../streams/verify.js";
import { statusLabel } from "../streams/work-state.js";
import type { CliDeps } from "./app.js";
import { readText } from "../text/lines.js";

/**
 * The honesty commands (docs/guide/honesty.md): the done self-check, the verifier's reproduction
 * and check before close, and the blind review of landed streams.
 */

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  refresh: () => void;
  /** Make the command exit non-zero. */
  fail: () => void;
  /** What was piped into the command. */
  stdin: () => Promise<string>;
}

/** Who runs the command (callerOf): a worker is named by its binding, its session record or its worktree, so independence holds. */
const callerHere = (deps: CliDeps, _p?: Project) => callerOf(deps);
/** The label the command's records carry: the caller's id, or "cli" for the owner's own terminal. */
const actorOf = (deps: CliDeps, p?: Project) => {
  const who = callerHere(deps, p);
  return who.kind === "owner" && who.id === "owner" ? "cli" : who.id;
};

/** Work for fresh agents that `orchid next` mentions beside its answer: verifiers and blind reviewers. */
export function freshAgentWork(p: Project, cmd: string): string[] {
  const out: string[] = [];
  const toVerify = awaitingVerification(p.ledger);
  if (toVerify.length) {
    out.push(`Also: ${toVerify.length} landed task(s) wait for a verifier (an issue closes only after): ${toVerify.slice(0, 3).map((t) => (t.issue ? `${t.id} (issue #${t.issue})` : t.id)).join(", ")}. Register it with \`${cmd} agent register --role worker --kind reviewer --verify <id>\` (Orchid makes its worktree on the default branch) and start an orchid:verifier worker there with \`${cmd} task checklist <id>\`; it records \`${cmd} task verify <id> --file -\`, the report on stdin.`);
  }
  const held = reviewHolds(p.ledger, p.paths.root, loadConfig(p.paths.root));
  for (const { stream, hold } of held.filter((h) => h.hold.next === "redo").slice(0, 3)) {
    out.push(`Also: ${hold.task} of stream ${stream} has to be called done again before Orchid asks the owner to merge: ${hold.reason}. Send it back with \`${cmd} task update ${hold.task} --status ready\`, then have a worker check the branch as it is, add nothing to it and run \`${cmd} task done ${hold.task}\`. It needs a review after that, and this command says so then.`);
  }
  for (const { hold } of held) if (hold.next === "answer") out.push(`Also: ${hold.why}. Start no other reviewer for it until then.`);
  for (const { stream, hold } of held) if (hold.next === "end") out.push(`Also: stream ${stream} is built, and ${hold.why}. This command then says what the review still needs.`);
  const unreviewed = held.filter((h) => h.hold.next === "review");
  if (unreviewed.length) {
    out.push(`Also: ${unreviewed.length} finished stream(s) wait for a task review before Orchid asks the owner to merge: ${unreviewed.slice(0, 3).map((h) => `${h.stream} (${h.hold.why})`).join(", ")}. If the work needs changes, send the task back first (\`${cmd} task update <id> --status ready\`). Then register a reviewer with \`${cmd} agent register --role worker --kind reviewer --task <id>\`, or for one review of several finished tasks of a stream with \`--stream <stream>\` in place of \`--task\`, and start a fresh orchid:reviewer worker; it records \`${cmd} task review <id> --verdict clean|issues\` for each.`);
  }
  const reviews = pendingBlindReviews(p.ledger).map((r) => ({ ...r, waits: reviewWaitsFor(p.ledger, r).map((q) => q.id) }));
  for (const r of reviews) if (r.waits.length) out.push(`The blind review of ${r.stream} waits for the owner's answer to ${questionRefs(r.waits)}: its reviewer asked and ended. Start no other reviewer for it until they answer.`);
  const pending = reviews.filter((r) => !r.waits.length);
  const spawn = `Register it with \`${cmd} agent register --role worker --kind reviewer --review <stream>\` (Orchid makes its worktree at the commit under review) and start a fresh orchid:blind-reviewer worker there with only the output of \`${cmd} review brief <stream>\`, nothing else.`;
  const pre = pending.filter((r) => r.when === "before-merge");
  if (pre.length) out.push(`Also: ${pre.length} stream PR(s) touch critical areas and wait for a blind review before they can merge: ${pre.slice(0, 3).map((r) => r.stream).join(", ")}. ${spawn}`);
  const blind = pending.filter((r) => r.when !== "before-merge");
  if (blind.length) out.push(`Also: ${blind.length} landed stream(s) wait for a blind review: ${blind.slice(0, 3).map((r) => r.stream).join(", ")}. ${spawn}`);
  return out;
}

export function registerHonestyCommands(program: Command, task: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const taskOf = (p: Project, id: string) => {
    const t = p.ledger.getTask(id);
    if (!t) throw new Error(`No task with id ${id}`);
    return t;
  };
  /** The text a --file names; `-` is what was piped in. */
  const fileText = async (p: Project, file: string) => (file === "-" ? ctx.stdin() : readText(agentPath(deps.env, p.paths.root, deps.cwd, file)));

  task
    .command("selfcheck <id>")
    .description("Record the done self-check: each Done when line and acceptance criterion with the test that proves it, the likely ways the change fails, in proportion to it, with their tests, and each changed doc's promises with theirs.")
    .option("--file <path>", "the self-check, as markdown (see --template); - reads it from stdin, so nothing is left in the worktree")
    .option("--template", "print a self-check to fill in, with the task's completion criteria and changed docs")
    .action(async (id: string, opts: { file?: string; template?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const t = taskOf(p, id);
      const cwd = taskWorktree({ ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root }, t);
      // The same reading as the done gate: a diff git can't list is "can't tell", never "no docs" (#308).
      const changed = changedPromiseDocs(cwd, baseOf(config));
      const doneWhen = taskDoneWhen(p.ledger, t);
      if (opts.template || !opts.file) return deps.out(selfCheckTemplate(doneWhen, changed.docs));
      const check = { ...parseSelfCheck(await fileText(p, opts.file)), commit: gitState(cwd).commit ?? undefined };
      recordSelfCheck(p.ledger, id, check, actorOf(deps));
      const problems = selfCheckProblemsAt(check, doneWhen, changed);
      const note = unreadDoneWhen(p.ledger, t);
      if (note) deps.err(note);
      ctx.refresh();
      deps.out(problems.length ? `${id}: self-check recorded, still incomplete: ${problems.join("; ")}.` : `${id}: self-check recorded, complete.`);
      if (problems.length) ctx.fail();
    });

  task
    .command("repro <id>")
    .description("The verifier's proof that an issue's problem exists (needed before the task is ready), or that it could not reproduce it. A bug or security fix with no issue takes a proof too: in Maintenance its fix starts only once reproduced.")
    .option("--command <command>", "the command or test that shows the problem")
    .option("--output <text>", "what it printed that is wrong")
    .option("--test <name>", "the reproducing test (file or name); it stays in the suite, and CI on main failing in it reopens the issue")
    .option("--cant <why>", "could not reproduce it: why")
    .action((id: string, opts: { command?: string; output?: string; test?: string; cant?: string }) => {
      const p = ctx.open();
      const t = taskOf(p, id);
      // A bug or security fix with no issue still needs its proof in Maintenance (#415), so it can record one.
      if (!t.issue && !maintenanceKeeps(t)) throw new Error(`${id} did not come from an issue and is not a bug or security fix; there is nothing to reproduce.`);
      const actor = actorOf(deps, p);
      if (opts.cant) {
        // The same rule as a reproduction (#433): only you or the checking agent Orchid registered for it.
        const problem = checkRecorderProblem(p.ledger, t, callerHere(deps, p), "reproduce");
        if (problem) throw new Error(problem);
        if (!t.issue) throw new Error(`${id} did not come from an issue, so there is nobody to tell. Leave it unreproduced: in Maintenance its fix does not start.`);
        const r = recordCantReproduce(p.ledger, t, opts.cant, actor, ownerFiled(p.ledger, t.issue), callerHere(deps, p));
        ctx.refresh();
        return deps.out(r.dropped ? `${id}: not reproduced, so not worked. Issue #${t.issue} gets the ${CANT_REPRODUCE_LABEL} label on the next sync.` : `${id}: not reproduced. The owner filed issue #${t.issue}, so it is blocked and they are asked (question #${r.question}).`);
      }
      if (!opts.command || !opts.output) throw new Error("Give --command and --output (what is wrong), or --cant <why>.");
      recordReproduction(p.ledger, t, { command: opts.command, output: opts.output, test: opts.test, actor }, callerHere(deps, p));
      ctx.refresh();
      deps.out(`${id}: ${t.issue ? `issue #${t.issue}` : "the problem"} reproduced with \`${redactSecrets(opts.command)}\`${opts.test ? `; ${opts.test} stays in the suite` : ""}.`);
    });

  task
    .command("checklist <id>")
    .description("List the issue points, the plan's completion criteria and the proof a verifier re-runs after landing.")
    .action((id: string) => {
      const p = ctx.open();
      const t = taskOf(p, id);
      const r = reproduction(p.ledger, t.id);
      const left = uncheckedPoints(p.ledger, t, taskChecklist(p.ledger, t));
      // The owner's request is the authority, and their answers about the task amend it (#620).
      const request = t.issue ? undefined : ownerRequest(p.ledger, t.id);
      const decided = p.ledger.listQuestions("answered").filter((q) => ownerAnswered(q) && askedAbout(p.ledger, q) === t.id);
      deps.out(
        [
          `${id}: ${t.title}${t.issue ? ` (issue #${t.issue})` : ""}, ${statusLabel(p.ledger, t)}.`,
          ...(request ? requestNote(p, t, request) : []),
          ...decided.map((q) => `The owner decided in question #${q.id} ("${q.text}"): "${q.answer ?? ""}". That answer changes the request where they differ.`),
          r ? `Proof to re-run on the default branch: ${redactSecrets(r.command)}${r.test ? ` (test ${r.test})` : ""}; it showed: ${redactSecrets(r.output)}` : "No reproduction recorded: re-run the task's tests on the default branch.",
          "## Proof",
          "- <the command you re-ran on the default branch> => <what it printed>",
          "## Checklist",
          ...taskChecklist(p.ledger, t).map((pt) => `- [${left.includes(pt) ? " " : "x"}] ${pt} => <evidence; leave the box empty if it does not hold>`),
        ].join("\n"),
      );
    });

  task
    .command("verify <id>")
    .description("Record the verifier's check of landed work on the default branch: the proof it re-ran and each checklist point. The issue closes only when every point is checked.")
    .requiredOption("--file <path>", "the report, in the shape orchid task checklist prints; - reads it from stdin")
    .option("--commit <sha>", "the default-branch commit checked (default: the default branch's head here)")
    .action(async (id: string, opts: { file: string; commit?: string }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const t = taskOf(p, id);
      // The same rule as the reproduction (#433): only you or the verifier Orchid registered for it, never one who worked on it.
      const problem = checkRecorderProblem(p.ledger, t, callerHere(deps, p), "verify");
      if (problem) throw new Error(problem);
      const report = parseVerification(await fileText(p, opts.file));
      if (!report.proof) throw new Error("The report has no ## Proof line: say what you re-ran on the default branch and what it printed.");
      const head = commitAt(p.paths.root, landedRef(p.paths.root, config, prRequired(p.paths.root, config).on));
      const commit = opts.commit ?? (head.ok ? head.out : undefined);
      if (!commit) throw new Error("Could not read the default branch's head here; pass --commit <sha>.");
      recordVerification(p.ledger, t, { commit, proof: report.proof, points: report.points, actor: actorOf(deps, p) }, callerHere(deps, p));
      const left = uncheckedPoints(p.ledger, t, taskChecklist(p.ledger, t));
      ctx.refresh();
      deps.out(left.length ? `${id}: report recorded, checked on ${commit.slice(0, 10)} (exit 1 means a point is left. Rerun only with a corrected report); ${left.length} point(s) left${t.issue ? ", so the issue stays open" : ""}: ${left.map((x) => `"${x}"`).join(", ")}.${p.ledger.getTask(id)!.status === "planned" ? " It is planned again, and the orchestrator has it fixed." : closeQuestion(p.ledger, p.ledger.getTask(id)!)?.status === "open" ? " Its check failed too often to try again unasked: the owner is asked whether to close it anyway." : ""}` : `${id}: every point checked on ${commit.slice(0, 10)}.`);
      if (left.length) ctx.fail();
    });

  const review = program.command("review").description("The blind adversarial review of each landed stream, and before merge of a PR touching a critical area: the brief a fresh reviewer gets, its findings, and its end.");
  review
    .command("brief <stream>")
    .description("What the blind reviewer sees: the goal and the diff, never the author's notes or plans.")
    .action((stream: string) => {
      const p = ctx.open();
      const dir = checkWorktreePath(p.paths.root, `review-${stream}`);
      const config = loadConfig(p.paths.root);
      const files = reviewedFiles(p.ledger, stream, p.paths.root);
      // A diff git can't list is said, not shown as one that reaches no doc area.
      const around = files.ok ? reachLines(p.paths.root, config.docs, files.out, "review") : [`Orchid could not list the files this diff changes (${files.why}), so the doc areas it reaches are not shown. ${files.fix}`];
      deps.out(blindBrief(p.ledger, stream, config.hookCommand, existsSync(dir) ? dir : undefined, around));
    });
  review
    .command("finding <stream>")
    .description("A finding the reviewer reproduced, with its evidence. A correction (request, plan, security) is fixed: before merge in the stream, after landing as planned work. An improvement or anything outside the request waits in the inbox for the owner.")
    .requiredOption("--title <text>", "the problem in a few words")
    .requiredOption("--scenario <text>", "what a user does and what goes wrong")
    .requiredOption("--evidence <text>", "the command that shows it, and its output")
    .requiredOption("--relevance <kind>", "request (the owner's request is not met), plan (the accepted plan is broken), security (a security defect): a correction; improvement or outside (not asked for): the owner decides")
    .requiredOption("--impact <text>", "its practical impact, one line")
    .requiredOption("--cause <text>", "its root cause, one line: findings naming the same one become one task")
    .action((stream: string, opts: FindingInput) => {
      const p = ctx.open();
      const by = reviewCaller(p.ledger, stream, callerHere(deps, p), deps.cwd);
      const t = recordFinding(p.ledger, stream, opts, actorOf(deps, p), by, { root: p.paths.root, config: loadConfig(p.paths.root) });
      ctx.refresh();
      const where = t.status === "inbox" ? "in the inbox for the owner; it does not hold the work" : t.stream_id ? `a fix for stream ${t.stream_id}` : "planned work, finishing what was asked";
      deps.out(`${t.id}: ${t.title} (${where}, with its evidence).`);
    });
  review
    .command("done <stream>")
    .description("End the blind review of a stream (before merge, a pass when it has no findings).")
    .option("--flagged <note>", "something you noticed but did not report as a finding (repeatable); recorded to measure reviews", (v: string, all: string[] = []) => [...all, v])
    .action((stream: string, opts: { flagged?: string[] }) => {
      const p = ctx.open();
      const by = reviewCaller(p.ledger, stream, callerHere(deps, p), deps.cwd);
      const r = finishBlindReview(p.ledger, stream, actorOf(deps, p), opts.flagged, by);
      ctx.refresh();
      const what = r.when === "before-merge" ? `Blind review of ${stream} before merge` : `Blind review of ${stream}`;
      deps.out(r.findings.length ? `${what}: ${r.findings.length} finding(s), ${r.findings.join(", ")}.` : `${what}: nothing it could break${r.when === "before-merge" ? "; its PR may merge" : ""}.`);
    });
}

/** What the verifier is told about the owner's request (#620): the whole of it on the objective's root, the exclusions on every other task. */
function requestNote(p: Project, t: Task, request: { ref: string; text: string }): string[] {
  const root = objectiveOf(p.ledger, t)?.root;
  if (root && root.id !== t.id) return [`This task serves the owner's request (${request.ref}) with others: check its own plan, and that it adds nothing the request excludes. The whole request is checked on ${root.id} once all its tasks have landed.`];
  const context = requestContext(request.text);
  return [
    `The owner's request (${request.ref}) is the checklist, each line a point, checked on main now that all its tasks have landed: an explicit requirement left out, or something it excludes added, fails its point, whatever the plan says.`,
    ...(context.length ? [`Context about how to work, not checked: ${context.map((c) => `"${c}"`).join(" ")}`] : []),
  ];
}
