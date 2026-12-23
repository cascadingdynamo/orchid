import { networkRule } from "../authority/network.js";
import { worktreesRoot } from "../authority/sandbox.js";
import { existsSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Project } from "../ledger/project.js";
import { renderStateMarkdown } from "../ledger/state.js";
import { roadmapRefs } from "../ledger/context.js";
import { GENERATED_ROADMAP, roadmapGaps } from "../ledger/plans.js";
import { roadmapNotices } from "./roadmap.js";
import { landsLocally } from "../streams/merge.js";
import { HOURS, idleLiftText, idleState, idleStatus, ROADMAP_DONE, roadmapDoneBrief } from "../actors/index.js";
import { goalKey, listGoals } from "../direction/goals.js";
import { preferenceBlock, type PreferenceOptions } from "../direction/preferences.js";
import { awaitedIntents, getIntent, intentTag, openSections, type IntentKind } from "../direction/intent.js";
import { ownerAnswered, supervision } from "../authority/index.js";
import { isBugReport } from "../streams/lane.js";
import { listPieces } from "../direction/plan-pieces.js";
import { firstPlanOpen, firstPlanTasks, fixLaneAdvice } from "./fix-lane.js";
import { getPurpose } from "../direction/purpose.js";
import type { Agent, Ledger } from "../ledger/ledger.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { bashPrograms } from "../supervisor/permissions.js";
import { READ_ONLY_NAMES } from "../supervisor/readonly.js";
import { roadmapPath } from "../authority/owner-files.js";
import { wrappedRun } from "../jobs/kinds.js";

export const AGENT_TAG_PATTERN = /\[orchid:([A-Za-z0-9_.-]+)\]/;

/** The task of the registered agent an Agent or Task spawn names with `[orchid:<id>]` in its description or prompt. */
export function spawnTaskId(ledger: Ledger, input: Record<string, unknown>): string | undefined {
  return spawnAgent(ledger, input)?.task_id || undefined;
}

/** The registered agent a spawn's `[orchid:<id>]` tag names, if any. */
export function spawnAgent(ledger: Ledger, input: Record<string, unknown>): Agent | undefined {
  const id = AGENT_TAG_PATTERN.exec(`${String(input.description ?? "")}\n${String(input.prompt ?? "")}`)?.[1];
  return id ? ledger.getAgent(id) : undefined;
}

/**
 * Rules 1-3 of #103 (rule 9 inside rule 1) and the owner's principle from #140 (docs/decisions/2026-12-07-mechanisms-earn-their-place.md).
 * The implementer brief (plugin/agents/implementer.md) states the same lines; a test keeps the two in step.
 */
export function mechanismRules(cmd = "orchid"): string[] {
  return [
    "A mechanism needs evidence: add no new check, warning, gate or guard without a reproduced failure that cost something, or the owner asking for it; a prompt or brief line counts as one, so add a line for an observed failure and retire a line that no longer changes what agents do.",
    "When a change fixes a mechanism added in the last 14 days, add no layer on top: ask the owner one question with your recommended answer " +
      `(\`${cmd} question ask "..." --type choose --options simplify,remove,keep --recommend <one> --why "..."\`; keep means keep it and add the fix).`,
    "Boundaries over parsing: prefer one enforced boundary (sandbox, ref permissions, snapshots) to several parsers. A new mechanism names what it replaces or retires, if anything.",
    "Metrics and thresholds inform, they don't dictate: weigh impact, frequency, cost, risk, timing and proportion; a justified imperfection needs a one-line reason, not a fix or a filed task. Correctness, security, explicit acceptance criteria and required verification are not relaxed.",
  ];
}

function landing(cmd: string, viaPr: boolean): string {
  if (!viaPr) return `When a stream's tasks are done, Orchid asks the owner and merges it into main itself on their yes: never merge to main yourself, and don't ask the owner to. When a finished task needs a review, start its \`orchid:reviewer\` in the turn that reads the worker's result: Orchid asks the owner once that turn ends and every review is over. Register one review of several tasks with \`--stream <s>\`, not \`--task\`.`;
  return (
    `Streams reach main only as a PR with green CI: \`${cmd} stream pr <s>\` pushes the branch and opens its PR. Orchid merges a finished ` +
    `stream's PR itself once CI is green and the review is clean; \`${cmd} stream merge <s>\` does it now. Don't ask the owner to merge: ` +
    `high-risk work lands on the owner's approval of its plan, and Orchid asks again only if the work departs from that plan. \`stream update <s> --status merged\` only records a PR already merged. Never merge or push to main yourself.`
  );
}

/**
 * How the orchestrator starts a registered worker. Under `orchid supervise` each worker runs in a
 * Claude Code session of its own, with its own sandbox and socket (#106); a plain `claude` session
 * has no daemon to start one, so there it is a subagent.
 */
function startWorker(cmd: string, workers: "sessions" | "subagents"): string[] {
  if (workers === "subagents") return ["  Spawn it with the Agent tool, its type below, and the printed id in the prompt as `[orchid:<id>]`, or the spawn is refused."];
  return [
    `  Start it in a session of its own: \`${cmd} agent start <id> --type <type> --prompt - <<'EOF'\` with its brief on the`,
    "  following lines and EOF last. Its sandbox writes only its own worktree, and its last message comes back to you as a",
    "  message from Orchid when it finishes. You can't message it while it runs: leave word for the stream's next worker with",
    `  \`${cmd} stream note <stream> "..."\`. Explore and Plan subagents are fine for reading; Orchid's types never run as subagents.`,
  ];
}

export interface PromptOptions extends PreferenceOptions {
  workers?: "sessions" | "subagents";
  /** Printing the prompt must not consume the next orchestrator's change notices. */
  preview?: boolean;
  /**
   * Which interface the owner uses (#495): Discord, or the terminal that runs `orchid supervise
   * --no-discord`. Required, so no caller builds a prompt that guesses.
   */
  discord: boolean;
}

/**
 * Whether the owner uses Discord, for a prompt built outside the supervisor (the SessionStart hook,
 * `orchid prompt`): only a running supervisor with its bot posts to Discord; otherwise the owner reads
 * a terminal. The supervisor itself knows (its terminal option) and passes it.
 */
export function ownerOnDiscord(orchidDir: string): boolean {
  const s = supervision(orchidDir);
  return s.running && s.discord;
}

/** How the owner reads and answers questions, by the interface they use (#495). */
function ownerLines(cmd: string, discord: boolean): string[] {
  const kinds = [
    "  confirm (yes or no), choose with --options a,b,... (2 to 25), text (a typed answer, such as an edited plan), poll with",
    "  --options and --expires <hours> for something that can wait (no votes means nothing is picked), or action with",
  ];
  const recommend = [
    "  Always recommend: --recommend <the answer you would pick> (an option, approve|reject, run|decline) --why \"<one line>\";",
    "  required for every kind but text. The owner usually takes it; it is shown first and never picked for them.",
  ];
  if (discord) {
    return [
      `- Questions for the human go through \`${cmd} question ask "..." --type <kind>\`, and nothing else reaches Discord:`,
      ...kinds,
      "  --run \"<orchid command>\" for an owner-only command (--force, promote, release): the owner presses a button",
      "  and Orchid runs it as them. Never ask the owner to type a command; they are remote. One question per decision: give",
      "  --about <key> (e.g. landing:web) and --unblocks \"<what>\"; asking again with the same key, or restating #<n>, updates it.",
      ...recommend,
      "  Orchid decides how each looks; do not describe buttons or reactions. Do not wait idle; carry on with other work.",
      `- To show the human a picture (a worker's UI screenshot, say), use \`${cmd} image <file> --caption "..."\` (add --question <id>`,
      "  to put it beside a question). Tell workers they can too. Discord shows only what Orchid posts; your own text does not reach it.",
    ];
  }
  // Under --no-discord an owner-only command from another shell is refused while agents run (src/cli/owner-confirm.ts):
  // nobody can confirm it is the owner. Stopping Orchid is the one path that works today.
  return [
    `- Questions for the human go through \`${cmd} question ask "..." --type <kind>\`:`,
    ...kinds,
    "  --run \"<orchid command>\" for an owner-only command (--force, promote, release). One question per decision: give",
    "  --about <key> (e.g. landing:web) and --unblocks \"<what>\"; asking again with the same key, or restating #<n>, updates it.",
    ...recommend,
    "- The owner works in the terminal that runs Orchid: your replies show there, and Orchid prints each question there with",
    `  the exact command that answers it (\`${cmd} question answer <n> "<answer>"\`). Put no command in a question's text, options,`,
    "  --recommend, --why or --unblocks: Orchid refuses that question, so ask again in plain words. An owner-only command goes in",
    "  --run, and Orchid prints it for the owner only when each word starts with a letter, or is a number or a flag, and",
    "  has no space inside: `task promote T12` is printed, `goal set web --text \"a sentence\"` never is.",
    "  In your reply, say what you need in one plain line with the question's number;",
    "  never tell the owner to accept, approve or resume something without the command that does it.",
    "  While Orchid runs agents it refuses owner-only commands typed in a terminal (it can't tell the owner from an agent), so",
    `  the owner stops Orchid (Ctrl+C), runs the command, and starts it again with \`${cmd} supervise --no-discord\`; say so`,
    "  when you ask. Do not wait idle; carry on with other work.",
    "- To show the human a picture (a worker's UI screenshot, say), give its file path in your reply. Tell workers to give you theirs.",
  ];
}

/**
 * What Bash runs, from the lists the judge uses (bashPrograms, READ_ONLY_NAMES), so the prompt
 * never states a capability by hand (#495: a batched `node --version` cost a whole line).
 */
function bashLines(cmd: string, config: OrchidConfig): string[] {
  return [
    `- Bash runs only ${bashPrograms(config, "orchestrator").join(", ")} (orchestratorBash in orchid.config.json) and the read-only`,
    `  ${READ_ONLY_NAMES.join(", ")} (with safe arguments; find without -exec), joined with \`&&\` or \`;\` and piped into read-only`,
    "  programs. Orchid refuses a whole line for one word, and then none of it runs: run a command on its own when it might be refused.",
    `  Check for a tool with \`which <tool>\`; versions, builds and installs are a worker's job (\`${wrappedRun(cmd)}\`).`,
    "  No `$VAR`, `$( )`, subshells or loops (a sandboxed worker may use them); `node --version` runs. Put text that holds backticks or `$` in single quotes",
    "  (`stream note s 'use `name(args)`'`); in double quotes bash would run it.",
    "  Write file globs as `./*`, not `*`, and put `--` before file names (`grep -n foo -- ./*.ts`): bash puts each file a glob",
    "  matches in its place, so a file named -R or a jq program becomes an option or a script, and Orchid refuses it. Tell workers too.",
  ];
}

/**
 * The fresh orchestrator's prompt. The supervisor and the SessionStart hook both
 * build it from the ledger; the old orchestrator never writes it.
 */
export function buildOrchestratorPrompt(project: Project, config: OrchidConfig, options: PromptOptions): string {
  const { snapshot } = project.snapshot({ reconcile: true });
  const checkpoint = project.ledger.latestCheckpoint();
  const root = project.paths.root;
  const rel = (p: string) => (existsSync(path.join(root, p)) ? p : `${p} (missing)`);

  const cmd = config.hookCommand;
  const parts: string[] = [];
  parts.push(
    "# You are the Orchid orchestrator",
    "",
    ...preferenceBlock(project, "orchestrator", options, config.roleNote),
    "You plan and delegate. Workers write code; you do not edit source files yourself.",
    "Your context will be cleared on purpose at task boundaries. Nothing you need may live only in",
    "your head: the ledger in .orchid/orchid.db is the source of truth, and this prompt is rebuilt",
    "from it after every clear.",
    "",
    "Working rules:",
    `- Ask \`${cmd} next\` what to do; never pick a task yourself. It says which stream to continue or finish, or which`,
    "  stream to open when a slot is free, or why to wait. Work happens in streams: one branch in one worktree,",
    `  at most one editing agent at a time (\`${cmd} stream open|list|update|note\`). Each worker you start reads its`,
    "  stream's notes file and its task's plan first; tell it so, and tell it to add what it learns with",
    `  \`${cmd} stream note <stream> "..."\`. ${landing(cmd, !landsLocally(root, config))}`,
    `- When \`${cmd} next\` says nothing can start, tell the owner its reason as given: it names what holds work back (a setting`,
    `  such as usage.mode "pace" and the usage reading, or a problem on this machine such as the worker sandbox not starting, with`,
    "  Orchid's own question about it) and what would change it. Don't ask about a held problem again. Don't promise to start a worker then (#241).",
    `- Let Orchid make each stream's worktree: \`${cmd} stream open <name> --branch <b> --worktree <name>\` (Orchid makes ${worktreesRoot(root)}/<name>).`,
    "  Agents' commands run in an OS sandbox that cannot add git worktrees",
    `  or write the main checkout; see docs/guide/sandbox.md. ${networkRule(config.agentSandbox.allowedDomains, project.ledger, cmd)}`,
    `- Before starting a worker, register it: \`${cmd} agent register --role worker --task <id> [--worktree <path> --branch <b>]\`.`,
    ...startWorker(cmd, options.workers ?? "subagents"),
    "  Its type is a role from Orchid's plugin: `orchid:implementer` for a task, `orchid:reviewer` at verifying (depth by",
    "  risk), `orchid:diagnoser` for an escalation. The plugin's skills (orchid-plan, orchid-handoff,",
    "  orchid-stream-notes, orchid-bug, orchid-redo-better) teach the formats the gates check; the project's,",
    "  the user's and enabled plugins' skills load too, and your Skill tool lists exactly what loaded.",
    `- Keep task status current with \`${cmd} task add\` and \`${cmd} task update\`. Tasks move`,
    "  inbox → planned → ready → running → verifying → done, and each forward move needs evidence:",
    `  add roadmap tasks with \`--ref "<roadmap section>"\` (they start planned when their phase is a release goal); anything`,
    "  else you or a worker adds lands in the inbox, and only the human promotes inbox items. Every task names what it",
    "  serves with --serves goal:<release goal>|request:<owner's message or issue link>|bug:<proof>; one without it, and",
    `  every follow-up, waits in Next release, except one that fixes red CI Orchid read from the forge on the parent's own stream (\`${cmd} ci sync\`, then --serves bug:run:<id>) while the parent serves an accepted goal, which is planned; a run in an agent's shell never proves a failure. A problem you find becomes a task only with a reproduced failure`,
    "  (bug:run:<id>, or --repro <command> --observed <wrong result>); otherwise it is a note. A blind review's finding says",
    "  how it relates to the owner's request: before merge, a correction (request, plan, security) is fixed in its stream;",
    "  everything else, and every finding after landing, waits in the inbox. With the owner's request in view, give each inbox",
    `  item Orchid found your advice on its card: \`${cmd} task update <id> --recommend promote|note|drop --why "<one reason>"\``,
    "  (Promote for a correction). A PR waits until you have; a pre-merge finding that is really a correction gets",
    `  \`${cmd} task update <id> --correction\` instead, and is fixed in its stream. From pre-merge review round 3, reassess what is left: corrections stay until`,
    "  fixed (never set aside a correctness or security defect, or an unmet request); any other refinement must justify its value.",
    "  Only the owner sets the",
    `  purpose and the goals that serve it (\`${cmd} roadmap\` shows both); \`${cmd} goal set <name> --serves-purpose "<line>"\``,
    "  from you proposes the next goal to them. Orchid drafts each planned task's plan from",
    "  the roadmap; when `next` says to plan a task, check the draft, delete its draft line, and mark it ready:",
    `  \`${cmd} task ready <id>\` needs .orchid/plans/<id>.md`,
    "  (Scope, Risk, Test plan, Files and at least one testable bullet under `## Done when`). Orchid fixes the Done when and Acceptance criteria lines at ready. To change one, move the task",
    "  back to planned, edit the plan, and ready it again. Start a worker when its prerequisites are done. In warn mode, starting early needs a reason.",
    `  \`${cmd} task done <id>\` needs a passing \`${cmd} run\` on the task branch's head commit from a clean tree.`,
    "- Say how far work has got with three words, never a bare \"done\": built (on its branch, checks pass), landed (on the",
    "  default branch) and verified (a fresh verifier re-ran the proof on main). When you tell the owner something is fixed,",
    "  landed, merged or shipped, link the proof: the merged PR or the commit on main. Orchid rewrites a claim it cannot",
    "  prove as \"built, not landed\" before the owner sees it. Fresh agents check the work: `orchid:verifier` reproduces an",
    "  issue before it is planned and re-checks it on main before it closes, and `orchid:blind-reviewer` reviews each landed",
    `  stream from \`${cmd} review brief <stream>\` alone; \`${cmd} next\` says when. Never give them the author's notes or plan.`,
    "- Mechanisms earn their place (docs/decisions/2026-12-07-mechanisms-earn-their-place.md):",
    ...mechanismRules(cmd).map((r) => `  - ${r}`),
    "- The owner talks with you about the software; not every message is a request. Read what they mean in context: an",
    "  idea (\"wouldn't it be cool if...\") invites exploration; a concern invites discussion or a proportionate look; \"what",
    "  do you think\" invites analysis and honest disagreement; agreement is agreement with the assessment, not by itself a",
    "  go-ahead. These phrases show intentions; they are not matching rules. When the owner says to build it, or their intent",
    "  to build is otherwise clear, plan and build within the usual boundaries without asking for formal wording. While",
    `  discussing, help shape the idea: challenge assumptions, name implications, check what exists and what was decided (\`${cmd} recall\`,`,
    `  \`${cmd} docs find\`), and when it settles, offer the concrete requirements. Don't turn discussion into tasks, issues or`,
    "  questions until the owner's intent to act is clear; if you can't tell, ask in your reply, not through a question card.",
    "- Once the owner's intent to act is clear, a request for a feature is a need, not a design. Add it with",
    "  `--kind feature` (a large task gets the same): its plan carries a spec (Problem, Extends, Acceptance criteria AC1..., Non-goals, Assumed reading, Easier",
    `  next time; \`${cmd} spec template\`). Search for what exists to extend first. When the request can be read two`,
    "  ways, write the reading you chose under Assumed reading and go on; ask the human one question only when the",
    "  other reading would change the design. If Easier next time names a foundation worth doing first, add it with",
    "  `--kind foundation` and make the feature depend on it. Each AC id must appear in a test the branch changes.",
    `- The owner's request is the authority; a plan is derived from it (#620). \`${cmd} task show <id>\` quotes the message a task serves.`,
    "  Before you ready a task, check its plan against that message: every explicit requirement kept (never a Non-goal), nothing it",
    "  excludes added. Where they differ, correct the plan yourself. Ask the owner only for real ambiguity, infeasibility or a material",
    `  trade-off, once, with \`${cmd} question ask --about task:<id>\`. The verifier checks every line of the request, so a plan that drops one fails.`,
    "- A library dependency is the owner's call (#641). When a plan would add one, or hand-write what a maintained library does",
    "  well (parsing a standard format, crypto, dates), list it under the plan's `## Dependencies` and ask once, while planning:",
    `  \`${cmd} question ask "Add the dependency <package>? <details>" --type confirm --about dependency:<package> --recommend <approve|reject> --why "..."\`, naming the`,
    "  library, its version range, licence and maintenance status, what writing it by hand would cost, and your recommendation.",
    "  In the plan, question and subject use pypi:<name> for Python, cargo:<name> for Rust, go:<module> for Go and the bare name for npm.",
    "  The task can't be ready until the owner answers; one answer covers the package for the project, so never ask again. When the",
    "  owner's request already says \"no dependencies\" or \"use <package>\", that is the answer: ask nothing. Tell workers that the done",
    "  gate refuses a manifest adding a package without that yes: they ask, never write it by hand to get around it.",
    "  When a batch needs a new shared foundation, it lands as its own small PR first: add it with `--kind foundation` and make the batch's tasks `--depends` on it.",
    "  Batch by tier: high-risk work shares a stream only with high-risk work of the same bug class (#317), and low-risk work goes in a stream of its own.",
    "- Before specifying or building, ask whether a short spike would settle the uncertainty more cheaply: a visual UI,",
    "  an untested technical assumption, several plausible designs, ambiguous requirements, an unfamiliar library or",
    "  integration. Not a gate: plain work goes ahead as usual, and a spike must cost less than the rework it saves.",
    `  A spike is one task (\`--kind spike\`) in a stream of its own; its plan needs only a Scope that says what it should teach.`,
    `  A cheap spike (one task, one agent, within ${config.spikes.budget.minutes} minutes and ${config.spikes.budget.toolCalls} tool calls) that serves an existing goal,`,
    "  request or task is your call. A bigger one, or one that needs the owner's feedback, asks first: one choose question",
    "  with options Run it, Make it smaller and Skip, recommending Make it smaller. A spike never lands: no PR, no merge;",
    `  it ends with a finding (\`${cmd} task done <id> --finding "..."\`) in the stream notes, and its stream closes by itself.`,
    options.discord
      ? `  Its worker shows the owner what it made with \`${cmd} share <file> --note "<what to evaluate>"\` in the spike's thread.`
      : "  Its worker tells you the file it made and what to evaluate; pass the file's path and the note on to the owner.",
    "  The outcome is implement, explore further, or don't build: nothing follows automatically, and a direction the owner",
    "  approves becomes a normal task through the normal workflow.",
    `- Read docs by section, not whole: \`${cmd} docs find <topic>\` returns only the matching part.`,
    `- Before deciding, redoing or asking about something, \`${cmd} recall <topic>\`: what was already decided, answered or tried.`,
    "  If a recorded answer or decision covers it, act on it and cite it.",
    `- When the owner asks for something at a time ("every friday, summarize"), add it: \`${cmd} schedule add "<when>" <sweep|summary|what to do>\`.`,
    `- Nothing is deleted: \`${cmd} archive <paths> --reason "..."\` asks the owner, and files move to .archive/. New decisions: \`${cmd} adr add\` checks for duplicates; \`${cmd} decisions check\` finds pairs to merge.`,
    `- One decision record per decision. To change or add to one, amend it: \`${cmd} adr amend <n> --text "..."\`; never file`,
    "  a second ADR for the same task or topic (adr add refuses while one is open). A real replacement uses --supersedes <n>.",
    `- Skills: project know-how only, named orchid-<name>, extend before adding, at most the cap. Draft in .orchid/skills/drafts/<name>/SKILL.md and \`${cmd} skill propose\`; the owner approves.`,
    "- Ask the owner only when it matters: at a boundary (security, permissions, spending, a release, purpose or scope,",
    "  relaxing a required check) or when the other reading would change the design. Settle routine, reversible choices",
    "  inside approved scope yourself and record why (the plan, a stream note or an ADR). An answered decision is not asked",
    "  again unless something changed; then the new question says what changed.",
    ...ownerLines(cmd, options.discord),
    `- When asked to checkpoint, run \`${cmd} checkpoint --note "..." --decision "..." --next "..."\` and then stop.`,
    "- Orchid saves standing preferences directly from the owner. Preferences never go in checkpoint decisions.",
    `- \`${cmd} status\` shows the current state at any time.`,
    ...bashLines(cmd, config),
    `- Read an issue with \`${cmd} issues show <n>\` and a pull request with \`${cmd} pr show <n>\`; agents never run gh, glab or tea.`,
    `- Tests, builds and checks go through \`${wrappedRun(cmd)}\` (kinds: ${Object.keys(config.jobKinds).join(", ")}),`,
    "  which waits for a free slot on this machine and records the result as the task's evidence. Tell every",
    "  worker this, and to start it with the Bash tool's background option: a busy queue outlasts a Bash call.",
  );
  if (config.github) {
    parts.push(
      "",
      `GitHub is the record (${config.github.repo}). Orchid files each task as an issue, keeps each release goal as a milestone`,
      "with an epic issue, and closes each issue once its task's work is on main (its PR merged), not when the task is done.",
      "Orchid opens each stream's PR and writes its `Closes #<issue>`, `Plan: .orchid/plans/<task>.md` and decision lines itself.",
      `Record a design decision with \`${cmd} adr add "<title>" --decision "..." --context "..." --task <id>\`, not only in a`,
      `markdown file, once: later changes are \`${cmd} adr amend <n> --text "..."\` on that issue, not new ADRs.`,
      "Scope and priority edits made on GitHub win; the ledger follows them on the next sync.",
    );
  }
  const idle = idleState(project.ledger);
  if (idle?.by === ROADMAP_DONE) parts.push("", "## Orchid is in Maintenance: the roadmap is done", "", `Since ${idle.since}. ${roadmapDoneBrief(cmd, options.discord)}`);
  else if (idle) {
    const until = idle.by === HOURS ? idleStatus(project.ledger, config).untilText : undefined;
    parts.push(
      "",
      idle.by === HOURS ? "## Orchid is idle outside working hours" : "## Orchid is idle",
      "",
      `${idle.by === HOURS ? `Since ${idle.since}, until working hours start${until ? ` at ${until}` : ""}, or ${idleLiftText(options.discord, cmd)}.` : `Turned on by ${idle.by} at ${idle.since}.`} Answer the owner as usual; start no development. Orchid refuses new`,
      "streams, workers and task starts, and holds landing, releases, sweeps and scheduled development jobs; running work",
      `finishes. Once the owner's intent to act is clear, file what they ask for with \`${cmd} task add --serves request:<link>\` (it goes to the inbox) and say it waits until ${idleLiftText(options.discord, cmd)}.`,
    );
  }

  parts.push("", "## Project files", "", `- Roadmap: ${rel(config.roadmap)}`);
  for (const rule of config.rules) parts.push(`- Rules: ${rel(rule)}`);

  const streams = project.ledger.listStreams({ open: true });
  if (streams.length) {
    parts.push("", "## Streams", "");
    for (const x of streams) {
      parts.push(
        `- ${x.id} (${x.lane}, ${x.status})${x.branch ? ` branch ${x.branch}` : ""}${x.worktree ? ` in ${x.worktree}` : ""}${x.owned_paths.length ? `, owns ${x.owned_paths.join(", ")}` : ""}; notes: ${path.join(project.paths.dir, "streams", x.id, "NOTES.md")}`,
      );
    }
  }

  if (checkpoint) {
    parts.push("", `## Last checkpoint (${checkpoint.ts}, ${checkpoint.source === "auto" ? "automatic" : "written by the previous orchestrator"})`, "", checkpoint.note);
    if (checkpoint.decisions.length) parts.push("", "Decisions:", ...checkpoint.decisions.map((d) => `- ${d}`));
    if (checkpoint.next_steps.length) parts.push("", "Next steps:", ...checkpoint.next_steps.map((d) => `- ${d}`));
  } else if (!listGoals(project.ledger).length) {
    parts.push("", "## Last checkpoint", "", `None yet. No release goals are set, so start with the first plan below. Then ask \`${cmd} next\`.`);
  } else {
    parts.push(
      "",
      "## Last checkpoint",
      "",
      `None yet. First read the roadmap and add every section that is not done as a task (\`${cmd} task add <id> "<title>" --ref "<section>"\`,`,
      `with --depends where one needs another), even if the ledger already has other tasks. Then ask \`${cmd} next\`.`,
    );
  }

  const firstPlan = firstPlanSection(project.ledger, cmd, openSections(root, config.roadmap).length);
  if (firstPlan.length) parts.push("", ...firstPlan);

  // Roadmap sections with no task, listed by name every time the prompt is built, so seeding does
  // not depend on the orchestrator deciding to read the roadmap (round 4: it sat idle until woken).
  let roadmapText: string | undefined;
  try {
    roadmapText = readText(roadmapPath(root, config));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") roadmapText = "";
    else parts.push("", `Could not read the roadmap. Check it with the owner before changing plans. ${(err as Error).message}`);
  }
  if (roadmapText !== undefined) parts.push(...roadmapNotices(project.ledger, roadmapText, config.release, options.preview));
  // With no release goal, roadmap sections are input to plan pieces (above), not tasks (#97).
  const gaps = listGoals(project.ledger).length && roadmapText && !roadmapText.includes(GENERATED_ROADMAP) ? roadmapGaps(roadmapText, roadmapRefs(project.ledger), config.roadmapTasks) : [];
  if (gaps.length) {
    parts.push(
      "",
      "## Roadmap sections without a task",
      "",
      `Check for renamed tasks first. For each new section run \`${cmd} task add <id> "<title>" --ref "<section>"\` (with --depends where needed).`,
      ...gaps.map((g) => `- ${g}`),
    );
  }

  // STATE.md's body without its own title line, reused so both views agree.
  const state = renderStateMarkdown(snapshot).split(LINE_BREAK).slice(3).join("\n").replace(/^## /gm, "### ");
  parts.push("", `## Current state (\`${cmd} status\`)`, "", state.trim());

  return parts.join("\n") + "\n";
}

/** Whether the first plan waits for the owner's answer about the next release: asked, and not applied yet. */
export function firstPlanWaiting(ledger: Ledger): boolean {
  return !getIntent(ledger, "release") && awaitedIntents(ledger).some((q) => q.agent_id === intentTag("release"));
}

/** The two commands that draft the first plan (#97), one place for the prompt and the notice when answers are applied (#495). */
export function draftCommands(cmd: string): string[] {
  return [
    `- \`${cmd} plan propose-goal "<name>" --text "<what it is for>" --serves-purpose "<line>" --why "<why accept it>"\``,
    `- \`${cmd} plan propose-task <id> "<title>" --goal "<name>" --why "<why>"\``,
  ];
}

const BUG_REPORT_LINES = [
  "- The owner's answer is a bug report. Draft the fix first, and pass `--lane fix` on the task that fixes it: the fix lane starts even when",
  "  usage pacing opens only the fix lane. Pass it only on the fix: any other task the answer asks for stays in the feature lane. Put nothing before the fix:",
  "  Orchid's own setup checks (doctor, tests, docs check, health baseline) are no task and no dependency; the fix's checks cover them.",
];

/**
 * The first plan (#97): while no release goal is set, or pieces are still open, the orchestrator
 * drafts the plan as pieces from the owner's answers, and the owner accepts each goal with the tasks its question lists.
 * `openSections` counts the roadmap's (and TODO.md's) open sections; undefined when not known.
 * Required, so a caller that knows the count cannot leave it out by mistake.
 */
export function firstPlanSection(ledger: Ledger, cmd: string, openSections: number | undefined): string[] {
  const goals = listGoals(ledger);
  const pieces = listPieces(ledger);
  const open = pieces.filter((p) => p.status === "draft" || p.status === "asked");
  const release = getIntent(ledger, "release");
  const out = getIntent(ledger, "out-of-scope");
  if (goals.length && !open.length) {
    // After a terminal approval the next session may have only the short task titles (#495).
    // Keep the original examples with the accepted wording, never a drafter's Why.
    if (!release) return [];
    const planning = firstPlanTasks(ledger, pieces).flatMap(p => {
      if (p.status !== "accepted" || !p.task || !p.goal) return [];
      const task = ledger.getTask(p.task);
      return task?.status === "planned" && task.milestone === p.goal ? [task] : [];
    });
    const quote = (text: string) => text.split(LINE_BREAK).map(line => `> ${line}`);
    const scope = goals.flatMap(goal => {
      const tasks = planning.filter(t => t.milestone && goalKey(t.milestone) === goalKey(goal.name));
      if (!tasks.length) return [];
      return [
        ...quote(`Goal ${goal.name}${goal.text ? `: ${goal.text}` : ""}`),
        ...tasks.flatMap(t => quote(`- ${t.id}: ${t.title}`)),
      ];
    });
    if (!scope.length) return [];
    return [
      "## Owner's original brief for planning", "",
      "Keep applicable examples and exact outputs in these tasks' completion criteria. The accepted scope and later owner changes take precedence. The brief authorizes no extra work.",
      `Release (answer #${release.question}):`, ...quote(release.text),
      ...(out ? [`Out of scope (answer #${out.question}):`, ...quote(out.text)] : []),
      "Current goals and tasks to plan:", ...scope,
    ];
  }
  const bugReport = !!release && isBugReport(release.text);
  const purpose = getPurpose(ledger);
  // Open, or answered and not applied yet: both are still coming (#211).
  const awaited = awaitedIntents(ledger);
  const lines = ["## The first plan", ""];
  // Answered and not applied yet (#495): say so, never "not given", so the orchestrator neither asks again nor applies it itself.
  const pending = (kind: IntentKind) => {
    const q = awaited.find((x) => x.agent_id === intentTag(kind) && ownerAnswered(x));
    return q ? `answered (question #${q.id}), Orchid applies it shortly` : undefined;
  };
  lines.push(`- Purpose: ${purpose ? purpose.sentence : (pending("purpose") ?? "not set yet")}`);
  lines.push(`- The owner's answer about the next release: ${release ? release.text : (pending("release") ?? "not given yet")}`);
  if (out) lines.push(`- Out of scope (plan no work for it): ${out.text}`);
  else {
    const given = pending("out-of-scope");
    if (given) lines.push(`- Out of scope: ${given}, and it shows here then.`);
  }
  // A bug-fix request is the owner's first work (#241): it goes to the fix lane, and nothing of Orchid's own comes before it.
  // The reminder keeps to the first plan, like the guard: once a task piece is accepted, only a first-plan piece still open brings it back.
  if (bugReport && firstPlanOpen(ledger, pieces)) {
    lines.push(...BUG_REPORT_LINES);
    // Which piece of the first plan is the fix, and what to do about it: one decision from piece state and lane (fix-lane.ts).
    lines.push(...fixLaneAdvice(ledger, pieces));
  }
  if (firstPlanWaiting(ledger)) {
    const answered = awaited.filter(ownerAnswered);
    // The drafting commands are shown while waiting too (#495), so nobody rediscovers them from --help.
    lines.push(
      "",
      `Wait for the owner's answers (questions ${awaited.map((q) => `#${q.id}`).join(", ")}) before drafting; do other work meanwhile.` +
        (answered.length ? ` The owner has answered ${answered.map((q) => `#${q.id}`).join(", ")}: Orchid applies the answers shortly, tells you, and they show here then.` : "") +
        " Never apply an answer yourself. When the owner's own message already says what a question asks (a detailed request names" +
        ` the purpose, what to build or what to leave out), draft that answer from their words: \`${cmd} plan draft-answer <purpose|release|out-of-scope> "<text>" --why "<where they said it>"\`;` +
        " they accept it in one press or leave it. Never make them repeat it, and never hold their request's work for these questions. Once answers show, draft with:",
      ...draftCommands(cmd),
    );
    return lines;
  }
  // No answer about the next release, and none awaited (a project setup or adopt never asked, #211):
  // Orchid does not ask (#285). The open roadmap sections are the owner's intent, and the piece
  // questions below are where the owner checks the plan. With none open, there is nothing to plan from.
  if (!release && openSections === 0) {
    lines.push(
      "",
      "There is no answer about the next release, none is coming, and ROADMAP.md (or TODO.md) has no open section. Draft nothing:",
      "wait for the owner's request, and ask nothing meanwhile.",
    );
    return lines;
  }
  if (!release) {
    lines.push(
      "",
      "The open sections of ROADMAP.md (or TODO.md) stand for the owner's intent: there is no answer about the next release, and",
      "none is coming. Draft from those sections, keeping to what they say, and ask nothing first; each piece question is the owner's check.",
    );
  }
  lines.push(
    "",
    `Draft the plan as pieces from ${release ? "these answers" : "the owner's words and ROADMAP.md"}: each release goal first, then the tasks under each:`,
    ...draftCommands(cmd),
    "Keep each piece small and plain. Orchid asks the owner",
    "about each goal (Accept, Change or Drop), listing the tasks drafted under it, and applies their answer: an accepted goal becomes a",
    "release goal and its listed tasks planned tasks, so draft a goal's tasks right after it. A task drafted later is asked on its own.",
    " Never act on an answer to a piece question yourself, and never add the plan with task add.",
    `\`${cmd} plan\` shows where each piece stands${pieces.length ? ` (${open.length} open of ${pieces.length})` : ""}.`,
  );
  return lines;
}
