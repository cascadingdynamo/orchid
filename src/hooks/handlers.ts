import { redactSecrets } from "../ledger/redact.js";
import { isWorkerTmpOf } from "../authority/worker-tmp.js";
import { HOOK_EVENTS, type HookName } from "./hook-set.js";
import { checking } from "../streams/blind-review.js";
import { execGit } from "../git/daemon-git.js";
import type { GateEventPayload } from "../ledger/gate-names.js";
import { DASHBOARD_PORT_SETTING, dashboardPorts, targetsDashboard } from "./dashboard-guard.js";
import { isMainPlace, writeExclude } from "../git/admin.js";
import { agentPlaceOf } from "../git/daemon-git.js";
import { SANDBOX_PLACEHOLDERS } from "../git/owner-files.js";
import { workerStartRefusal } from "../actors/index.js";
import { bashPrograms, judgeBash, sandboxIsControl, summarizeInput } from "../supervisor/permissions.js";
import { checkAfterEdit, editProblem, isAgentEnv, keepBeforeEdit, shellAuthorityProblem, tagWorkerCommand, tryReal, type Actor, type EditRequest } from "../authority/index.js";
import { getPurpose, purposeSection } from "../direction/purpose.js";
import { commentsInText } from "../maintenance/comments.js";
import { deletedByCommand } from "../archive/archive.js";
import { readToolProcessProblem } from "../authority/sandbox.js";
import { approvalMessage, contentOf, destructiveCommand, destructiveRisk, requestApproval, useApproval, askProblem, placeOf, unnamedLoss, ALLOW, DENY } from "../authority/index.js";
import { before, WRITING_TOOLS } from "../supervisor/sandboxing.js";
import { BACKUP_FAILED, treeChanges } from "../backup/index.js";
import { staysLocal, streamSandbox, wrapCommand } from "../sandbox/sandbox.js";
import { DRAFTS, recordSkillUse, recordSkillWrite } from "../skills/manage.js";
import { skillNameOf } from "../skills/skills.js";
import { CODE_FILE } from "../maintenance/diff.js";
import { raiseWarning } from "../ledger/warnings.js";
import { areaGuidance, readAdvice } from "../docs/lean.js";
import { effectiveMode } from "../ledger/modes.js";
import { existsSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { unwrappedKind, wrapAdvice } from "../jobs/kinds.js";
import { checkoutRoot, relPath, searchBeforeCreate } from "../reuse/guard.js";
import { areasFor, docAreas } from "../docs/docs.js";
import { checkEdit } from "../checks/checks.js";
import { noteToolCall } from "../streams/worker-status.js";
import { agentEnded, rowKind, rowKindsFor, supervisedSpawnProblem } from "../supervisor/workers.js";
import { IMPLEMENTER_TYPE, spawnProblem } from "../supervisor/spawn.js";
import { claimReviewerSession, isBoundReviewer } from "../streams/blind-review.js";
import { landsOnBase, runsStreamMerge, TOO_DEEP, UNKNOWN_VALUE, UNREADABLE, UNRESOLVED } from "../streams/landing.js";
import { baseOf, prRequired, remoteOf } from "../streams/merge.js";
import { gateMode, type OrchidConfig } from "../config.js";
import { normalizePath } from "../git/worktrees.js";
import type { Project } from "../ledger/project.js";
import { AGENT_TAG_PATTERN, buildOrchestratorPrompt, ownerOnDiscord, spawnAgent, spawnTaskId } from "../orchestrator/prompt.js";
import { preferenceBlock } from "../direction/preferences.js";
import { postToolUse, withOwnerNotes } from "./post-tool-use.js";
import { settingsRefusal, spawnModelRefusal } from "../models/pick.js";
import { envModelOverride } from "../models/subagent.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { hookAgent, hookCaller } from "./hook-agent.js";

/**
 * Claude Code hook handlers. Payload shapes follow code.claude.com/docs/en/hooks as
 * checked on 2026-12-04 (see docs/decisions/). Every field is treated as optional,
 * because payloads change between releases.
 */
export interface HookPayload {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  /** Present when the hook fires inside a subagent. */
  agent_id?: string;
  agent_type?: string;
  // SessionStart
  source?: string;
  // PreCompact
  trigger?: string;
  // SessionEnd
  reason?: string;
  // SubagentStop
  last_assistant_message?: string;
  agent_transcript_path?: string;
  // PreToolUse
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HookResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface HookContext {
  project: Project;
  config: OrchidConfig;
  env: NodeJS.ProcessEnv;
  /** Where the hook process runs (not the payload's cwd, which the caller writes). */
  cwd?: string;
  /** Who calls, as the CLI resolved it (src/authority/actor.ts); hookCaller resolves it when unset. */
  caller?: () => Actor;
}

export { HOOK_EVENTS, type HookName };

const OK: HookResult = { exitCode: 0 };
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SPAWN_TOOLS = new Set(["Agent", "Task"]);

/**
 * Who this hook is running for: a hook inside a subagent is a worker; otherwise the caller as the
 * authority function names it (hookCaller: the session record, never the role variable alone). With
 * no agent's variables (a plain Claude Code session), a session in the main worktree is the
 * orchestrator and one in a linked worktree is a worker.
 */
export function hookRole(payload: HookPayload, ctx: HookContext): "orchestrator" | "worker" {
  if (payload.agent_id) return "worker";
  const who = hookCaller(ctx).kind;
  if (who === "orchestrator" || who === "worker") return who;
  const cwd = payload.cwd ?? process.cwd();
  try {
    const top = execGit(["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
    return isMainPlace(normalizePath(top), ctx.project.paths.root) ? "orchestrator" : "worker";
  } catch {
    return "worker";
  }
}

/** The linked worktree `cwd` is in, when it is not the main checkout. */
/** How a hook tells the owner a snapshot failed: a ledger event chat posts in #alerts (the hook has no chat of its own). */
function snapshotAlert(ctx: HookContext): (text: string) => void {
  return (text) => ctx.project.ledger.logEvent(BACKUP_FAILED, { text }, "hook");
}

function linkedWorktree(cwd: string | undefined, root: string): string | undefined {
  if (!cwd) return undefined;
  try {
    const top = execGit(["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const place = top ? normalizePath(top) : undefined;
    return place && !isMainPlace(place, root) ? place : undefined;
  } catch {
    return undefined;
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

export function sessionStart(payload: HookPayload, ctx: HookContext): HookResult {
  if (hookRole(payload, ctx) !== "orchestrator") return payload.agent_id ? OK : startupContext(ctx, "SessionStart", "worker");
  const { ledger } = ctx.project;
  const source = payload.source ?? "startup";
  // The supervisor records its own sessions and why each began (startup, clear, crash).
  // To Claude Code every supervised launch is a new process, so the hook would see
  // "startup" and overwrite the supervisor's label.
  if (payload.session_id && ctx.env.ORCHID_SUPERVISED !== "1") {
    if (source === "clear") {
      for (const s of ledger.openSessions()) if (s.id !== payload.session_id) ledger.endSession(s.id, "clear");
    }
    ledger.startSession(payload.session_id, source);
  }
  // Under the supervisor the prompt is passed in directly; injecting it again would duplicate it.
  return startupContext(ctx, "SessionStart", "orchestrator");
}

/** A plain session has no supervisor to supply the prompt or tell the owner about a long block. */
function startupContext(ctx: HookContext, hookEventName: "SessionStart" | "SubagentStart", role: "orchestrator" | "worker"): HookResult {
  if (ctx.env.ORCHID_SUPERVISED === "1") return OK;
  const notices: string[] = [];
  const options = { ownEnv: ctx.env, preferenceNotice: (line: string) => notices.push(line) };
  const additionalContext = role === "orchestrator"
    ? buildOrchestratorPrompt(ctx.project, ctx.config, { ...options, discord: ownerOnDiscord(ctx.project.paths.dir) })
    : preferenceBlock(ctx.project, "worker", options).join("\n");
  if (!additionalContext && !notices.length) return OK;
  return {
    exitCode: 0,
    stdout: json({ hookSpecificOutput: { hookEventName, additionalContext }, ...(notices.length ? { systemMessage: notices.join("\n") } : {}) }),
  };
}

/** Text of the last assistant message in a Claude Code JSONL transcript, if readable. */
export function lastAssistantText(transcriptPath: string | undefined, maxChars = 2000): string | undefined {
  if (!transcriptPath || !existsSync(transcriptPath)) return undefined;
  const lines = readText(transcriptPath).trimEnd().split(LINE_BREAK);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]!);
      const message = entry.message ?? entry;
      if ((entry.type ?? message.role) !== "assistant" && message.role !== "assistant") continue;
      const content = message.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter((b: { type?: string }) => b?.type === "text")
                .map((b: { text?: string }) => b.text ?? "")
                .join("\n")
            : "";
      if (text.trim()) return text.trim().slice(-maxChars);
    } catch {
      // Skip lines that are not JSON.
    }
  }
  return undefined;
}

export function preCompact(payload: HookPayload, ctx: HookContext): HookResult {
  // A stream agent compacting: count it, and past its allowance ask for a handoff. Its
  // compaction is not blocked, because blocking a recovery compaction fails the request.
  const agent = hookAgent(payload, ctx);
  if (payload.agent_id || agent) {
    const { ledger } = ctx.project;
    if (!agent) return OK;
    const key = `compactions:${agent.id}`;
    const count = Number(ledger.getSetting(key) ?? "0") + 1;
    ledger.setSetting(key, String(count));
    if (count > ctx.config.compactionsAllowed.stream) {
      ledger.logEvent("handoff.requested", { agent: agent.id, task: agent.task_id, stream: agent.stream_id, compactions: count }, "hook");
    }
    return OK;
  }
  if (hookRole(payload, ctx) !== "orchestrator") return OK;
  const { ledger } = ctx.project;
  const trigger = payload.trigger ?? "auto";
  ledger.logEvent("compaction.pending", { session_id: payload.session_id ?? null, trigger }, "hook");

  // A compaction is a clear we did not choose. Save what we can first.
  const last = lastAssistantText(payload.transcript_path);
  ledger.addCheckpoint({
    source: "auto",
    session_id: payload.session_id,
    note: `Automatic checkpoint before a ${trigger} compaction.${last ? ` The orchestrator's last message was:\n\n${last}` : ""}`,
  });
  ctx.project.snapshot();

  // Under the supervisor, a session may compact `compactionsAllowed.orchestrator` times. After that,
  // auto compaction is blocked and the supervisor checkpoints and clears instead. The
  // supervisor normally clears right after the last allowed compaction, so a block here
  // (which fails the request when compaction is a context-limit recovery) is rare.
  const done = payload.session_id ? (ledger.getSession(payload.session_id)?.compactions ?? 0) : 0;
  if (ctx.env.ORCHID_SUPERVISED === "1" && trigger === "auto" && done >= ctx.config.compactionsAllowed.orchestrator) {
    ledger.logEvent("clear.requested", { reason: "compaction", session_id: payload.session_id ?? null }, "hook");
    return {
      exitCode: 2,
      stderr: "Orchid: compaction blocked. The supervisor will checkpoint and clear this session instead.",
    };
  }
  return {
    exitCode: 0,
    stdout:
      "Keep the summary short. Orchid's ledger (.orchid/orchid.db) holds agents, tasks and open questions; " +
      "after compaction the orchestrator gets the current state from it, so do not repeat that state here. " +
      "Keep only reasoning that is not in the ledger.",
  };
}

export function postCompact(payload: HookPayload, ctx: HookContext): HookResult {
  if (hookRole(payload, ctx) !== "orchestrator" || !payload.session_id) return OK;
  // The supervisor counts its sessions' compactions from the SDK stream; counting here too would double them.
  if (ctx.env.ORCHID_SUPERVISED === "1") return OK;
  ctx.project.ledger.recordCompaction(payload.session_id);
  return OK;
}

export function subagentStart(payload: HookPayload, ctx: HookContext): HookResult {
  const subId = payload.agent_id;
  if (!subId) return OK;
  const { ledger } = ctx.project;
  // An agent registered with this session already (`agent register --session`) just starts.
  const known = ledger.listAgents().find((a) => a.session_id === subId);
  if (known) {
    ledger.updateAgent(known.id, { status: "running" }, "hook");
    ctx.project.snapshot();
    return startupContext(ctx, "SubagentStart", "worker");
  }

  // Under the supervisor no subagent is a worker: workers run in sessions of their own (#106), and an
  // Explore or Plan subagent claims no row.
  if (ctx.env.ORCHID_SUPERVISED === "1") {
    ledger.logEvent("subagent.claim_refused", { agent_id: subId, agent_type: payload.agent_type ?? null, reason: "supervised" }, "hook");
    return OK;
  }
  // The spawns the PreToolUse guard let through with no session yet, oldest first, that this type fits.
  const fits = rowKindsFor(payload.agent_type);
  const requested = ledger.listEvents({ kind: "agent.spawn_requested", limit: 1000 }).map((e) => String(e.payload.id));
  const pending = [...new Set(requested)]
    .map((id) => ledger.getAgent(id))
    .filter((a): a is NonNullable<typeof a> => !!a && !a.session_id && a.status === "queued" && fits.includes(rowKind(ledger, a)));

  // A reviewer's session is frozen from Claude Code's own SubagentStart (src/streams/blind-review.ts),
  // which runs with the orchestrator's environment (or the owner's, when no supervisor runs). A
  // worker's command piping a made-up payload into this hook carries its own role; one that dropped
  // every variable while a supervisor runs is unconfirmed. Neither is it. One that names the
  // orchestrator but keeps its own session, or runs from its own worktree, is placed as the worker
  // it is (#182), as every CLI path places its caller.
  const who = hookCaller(ctx).kind;
  const mayBindReviewer = who === "orchestrator" || who === "owner";
  for (const agent of pending) {
    if (rowKind(ledger, agent) === "bound-reviewer" && !mayBindReviewer) {
      ledger.logEvent("subagent.claim_refused", { agent: agent.id, agent_id: subId, caller: who }, "hook");
      return OK;
    }
    // Hook processes run at the same time: the row and the reviewer's session are taken together,
    // and only while still free. One taken first by another start is passed over for the next.
    const claimed = ledger.db
      .transaction(() => {
        const now = ledger.getAgent(agent.id);
        if (!now || now.session_id || now.status !== "queued") return false;
        if (rowKind(ledger, now) === "bound-reviewer" && !claimReviewerSession(ledger, agent.id, subId)) return false;
        ledger.updateAgent(agent.id, { session_id: subId, status: "running" }, "hook");
        return true;
      })
      .immediate();
    if (claimed) {
      ctx.project.snapshot();
      return startupContext(ctx, "SubagentStart", "worker");
    }
  }
  ledger.logEvent("subagent.untracked", { agent_id: subId, agent_type: payload.agent_type ?? null }, "hook");
  return OK;
}

export function subagentStop(payload: HookPayload, ctx: HookContext): HookResult {
  const subId = payload.agent_id;
  if (!subId) return OK;
  const { ledger } = ctx.project;
  const agent = ledger.listAgents().find((a) => a.session_id === subId);
  if (!agent) {
    ledger.logEvent("subagent.stopped_untracked", { agent_id: subId }, "hook");
    return OK;
  }
  // An implementer subagent goes to be checked only once it reported done, as a worker session does (#500).
  agentEnded(ctx.project, agent, { summary: payload.last_assistant_message, implementer: payload.agent_type === IMPLEMENTER_TYPE }, "hook");
  return OK;
}

function docsNudge(ctx: HookContext, file: string, session: string): string | undefined {
  if (effectiveMode(ctx.project.ledger, ctx.config, "docs") === "off") return undefined;
  const root = checkoutRoot(file, ctx.project.paths.root);
  const rel = relPath(file, root);
  if (!rel || rel.endsWith(".md")) return undefined;
  const areas = areasFor(rel, docAreas(root, ctx.config.docs));
  const fresh = areas.filter((a) => !ctx.project.ledger.getSetting(`docs.nudged:${session}:${a.name}`));
  if (!fresh.length) return undefined;
  for (const a of fresh) ctx.project.ledger.setSetting(`docs.nudged:${session}:${a.name}`, "1");
  // Principles and decisions tagged for these areas: one line each, never their text.
  const guidance = areaGuidance(root, ctx.config.docs, fresh.map((a) => a.name)).filter((g) => !fresh.some((a) => a.docs.includes(g.file)));
  const read = guidance.length ? ` Before you change it, the notes for this area (read only what applies; \`orchid docs find <topic>\` returns one section):\n${guidance.map((g) => `- ${g.file}: ${g.description}`).join("\n")}` : "";
  return `Orchid: ${rel} is described by ${[...new Set(fresh.flatMap((a) => a.docs))].join(", ")}. If this change alters what they say, update them in this task; if not, add a commit trailer "Docs: unaffected — <reason>".${read}`;
}

/** Comment problems in the text an Edit or Write is about to put in a code file, as warnings. */
function commentWarnings(payload: HookPayload, ctx: HookContext, file: string, tool: string, input: Record<string, unknown>): string | undefined {
  if (!CODE_FILE.test(file) || effectiveMode(ctx.project.ledger, ctx.config, "comments") === "off") return undefined;
  const root = checkoutRoot(file, ctx.project.paths.root);
  const rel = relPath(file, root) || file;
  const edits: { text: string; old?: string }[] =
    tool === "Write"
      ? [{ text: String(input.content ?? "") }]
      : tool === "MultiEdit"
        ? ((input.edits as { new_string?: string; old_string?: string }[] | undefined) ?? []).map((e) => ({ text: String(e.new_string ?? ""), old: e.old_string }))
        : [{ text: String(input.new_string ?? ""), old: String(input.old_string ?? "") }];
  let current = "";
  try {
    // Raw, not LF: the edit's old_string is matched against the file as it is on disk.
    current = readRegularFile(path.resolve(root, file), PROJECT_FILE_MAX);
  } catch {
    current = "";
  }
  const agent = hookAgent(payload, ctx);
  const shown: string[] = [];
  for (const e of edits) {
    // Only lines the edit adds: a comment already there is the stale-comment check's business.
    const before = new Set((e.old ?? "").split(LINE_BREAK).map((l) => l.trim()));
    const at = e.old ? current.indexOf(e.old) : -1;
    const first = at >= 0 ? current.slice(0, at).split(LINE_BREAK).length : 1;
    for (const f of commentsInText(rel, e.text, first)) {
      if (before.has(f.spot)) continue;
      const w = raiseWarning(ctx.project.ledger, { rule: "comments", task: agent?.task_id, file: f.file, line: f.line, message: f.message, fix: f.fix, spot: f.spot }, { agent: agent?.id ?? payload.agent_id ?? payload.session_id, hookCommand: ctx.config.hookCommand });
      if (w.show) shown.push(w.show);
    }
  }
  return shown.length ? shown.join("\n") : undefined;
}

/**
 * A whole-file Read of a long doc: answer with its section map so the agent fetches only the
 * part it needs (Read with offset and limit, or `orchid docs find`). Warn adds the map next to
 * the file once per session; block (or a strict task) refuses the whole-file read.
 */
function docReadGuard(payload: HookPayload, ctx: HookContext): HookResult | undefined {
  const input = payload.tool_input ?? {};
  if (input.offset !== undefined || input.limit !== undefined) return undefined;
  const file = String(input.file_path ?? "");
  if (!file) return undefined;
  const agent = hookAgent(payload, ctx);
  const task = agent?.task_id ? ctx.project.ledger.getTask(agent.task_id) : undefined;
  const mode = effectiveMode(ctx.project.ledger, ctx.config, "doc_read", task);
  if (mode === "off") return undefined;
  const root = checkoutRoot(file, ctx.project.paths.root);
  const advice = readAdvice(root, ctx.config.docs, file);
  if (!advice) return undefined;
  const event = { gate: "doc_read", file: relPath(file, root), lines: advice.lines, agent: agent?.id ?? null } satisfies GateEventPayload;
  const how = `Read only the section you need with offset and limit, or run \`${ctx.config.hookCommand} docs find <topic>\`.`;
  if (mode === "block" || mode === "strict") {
    ctx.project.ledger.logEvent("gate.blocked", event, "hook");
    return deny(`Orchid: ${event.file} is ${advice.lines} lines. ${how} Its sections:\n${advice.map}`);
  }
  ctx.project.ledger.logEvent("gate.would_block", event, "hook");
  const w = raiseWarning(
    ctx.project.ledger,
    { rule: "doc_read", task: task?.id, file: event.file, message: `is ${advice.lines} lines, read whole.`, fix: how, spot: `${event.file}:${advice.lines}` },
    { agent: agent?.id ?? payload.agent_id ?? payload.session_id, hookCommand: ctx.config.hookCommand },
  );
  return w.show ? withContext(`${w.show}\nIts sections:\n${advice.map}`) : undefined;
}

/** The command rewritten to run in the agent's stream's sandbox, if it has one. */
function sandboxed(payload: HookPayload, ctx: HookContext, command: string, run = command): { name: string; command: string } | undefined {
  const agent = hookAgent(payload, ctx);
  if (!agent?.stream_id || !command.trim()) return undefined;
  const sb = streamSandbox(ctx.project.ledger, ctx.config, agent.stream_id);
  if (!sb || staysLocal(sb.sandbox, command, ctx.config.hookCommand)) return undefined;
  const stream = ctx.project.ledger.getStream(agent.stream_id);
  const worktree = agent.worktree_path ?? stream?.worktree ?? ctx.project.paths.root;
  ctx.project.ledger.logEvent("sandbox.command", { agent: agent.id, stream: agent.stream_id, sandbox: sb.name, command: redactSecrets(command).slice(0, 300) }, "hook");
  return { name: sb.name, command: wrapCommand(sb.sandbox, run, { cwd: payload.cwd ?? worktree, worktree, repo: ctx.project.paths.root }) };
}

/** Let the call through, and add a note to the agent's context next to the tool result. */
function withContext(text: string): HookResult {
  return { exitCode: 0, stdout: json({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } }) };
}

/** A Discord API call or webhook, or the bot token, in a command or URL. */
export { targetsDashboard } from "./dashboard-guard.js";
export const DISCORD_DIRECT = /discord(?:app)?\.com\/api|discord\.com\/(?:api\/)?webhooks|\$\{?DISCORD_(?:TOKEN|BOT_TOKEN|WEBHOOK)/i;

function deny(reason: string): HookResult {
  return {
    exitCode: 0,
    stdout: json({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  };
}

/** Every role: where streams land through PRs, nothing lands on main locally, and workers never merge streams (#45). */
function mainLandingGuard(payload: HookPayload, ctx: HookContext, command: string): HookResult | undefined {
  const root = ctx.project.paths.root;
  const cmd = ctx.config.hookCommand;
  // Matched on the parsed command, not its text: `gi''t merge` and `g\it push` are git too.
  if (runsStreamMerge(command, payload.cwd ?? root) && hookRole(payload, ctx) === "worker") {
    ctx.project.ledger.logEvent("guard.denied", { tool: "Bash", rule: "stream_merge", command: redactSecrets(command).slice(0, 300) }, "hook");
    return deny(`Orchid: workers do not merge streams. Open or update the PR with \`${cmd} stream pr <stream>\`; the orchestrator lands it with \`${cmd} stream merge <stream>\`, which merges once the required checks are green and the review is clean (high-risk work also waits for the owner's yes).`);
  }
  const base = baseOf(ctx.config);
  const remote = remoteOf(ctx.config);
  if (!prRequired(root, ctx.config).on) return undefined;
  const hit = landsOnBase(command, payload.cwd ?? root, base, remote, { repo: root });
  if (!hit) return undefined;
  ctx.project.ledger.logEvent("guard.denied", { tool: "Bash", rule: "main_landing", command: redactSecrets(hit).slice(0, 300) }, "hook");
  if (hit.endsWith(UNRESOLVED))
    return deny(
      `Orchid: \`${hit.slice(0, -UNRESOLVED.length).trim()}\` runs in a directory Orchid could not resolve (a variable or a command substitution), ` +
        `so it might be the main checkout, and there it would land work on ${base} without a PR. Use a literal path (\`cd /path/to/worktree\` or \`git -C /path\`) and rerun. ` +
        `Streams reach ${base} through \`${cmd} stream pr <stream>\` and \`${cmd} stream merge <stream>\`.`,
    );
  if (hit.endsWith(UNKNOWN_VALUE))
    return deny(
      `Orchid: \`${hit.slice(0, -UNKNOWN_VALUE.length).trim()}\` names a branch, ref or command through a variable, a substitution, braces or xargs, ` +
        `so Orchid cannot tell whether it lands work on ${base}. Write the branch or ref literally and rerun. ` +
        `Streams reach ${base} through \`${cmd} stream pr <stream>\` and \`${cmd} stream merge <stream>\`.`,
    );
  if (hit.endsWith(UNREADABLE))
    return deny(
      `Orchid: \`${hit.slice(0, -UNREADABLE.length).trim()}\` is shell Orchid can't read (such as case, a function, or an unclosed quote), and it may run git, ` +
        `so it is refused. Run the git command on its own; streams reach ${base} through \`${cmd} stream pr <stream>\` and \`${cmd} stream merge <stream>\`.`,
    );
  if (hit.endsWith(TOO_DEEP))
    return deny(
      `Orchid: \`${hit.slice(0, -TOO_DEEP.length).trim()}\` nests shells, evals or aliases too deeply to check whether it lands work on ${base}, so it is refused. ` +
        `Run the git command directly; streams reach ${base} through \`${cmd} stream pr <stream>\` and \`${cmd} stream merge <stream>\`.`,
    );
  return deny(
    `Orchid: \`${hit}\` would land work on ${base} without a PR. Here streams reach ${base} only as a PR with green CI ` +
      `(where the forge protects ${base}, a direct push is refused there too). Push the stream and open or update its PR with ` +
      `\`${cmd} stream pr <stream>\`; \`${cmd} stream merge <stream>\` then merges it once the required checks are green and the review is clean (high-risk work also waits for the owner's yes). ` +
      `To bring ${base} up to date, use \`git fetch ${remote} ${base}\` then \`git merge --ff-only ${remote}/${base}\`.`,
  );
}

/** True when `file` (absolute or relative to root) is inside one of the allowed paths, after `..` and symlinks are resolved. */
export function isEditable(file: string, root: string, allowed: string[]): boolean {
  const top = tryReal(root);
  const target = tryReal(path.isAbsolute(file) ? file : root + path.sep + file);
  if (top === undefined || target === undefined) return false;
  const rel = path.relative(top, target).split(path.sep).join("/");
  if (rel.startsWith("../") || path.isAbsolute(rel)) return false;
  return allowed.some((a) => (a.endsWith("/") ? rel.startsWith(a) || rel + "/" === a : rel === a));
}

/** An edit tool call as the protected-paths check reads it: who edits, and in which checkout. One reading for before and after the edit. */
function editRequest(payload: HookPayload, ctx: HookContext): EditRequest {
  const role = hookRole(payload, ctx);
  const agent = hookAgent(payload, ctx);
  const worktree = role === "worker" ? (agent?.worktree_path ?? linkedWorktree(payload.cwd, ctx.project.paths.root)) : undefined;
  // Its TMPDIR, only Orchid sets it, and only when it is this agent's own temp folder (isWorkerTmpOf).
  const tmp = role === "worker" && agent && ctx.env.TMPDIR && isWorkerTmpOf(ctx.project.paths.root, agent.id, ctx.env.TMPDIR) ? ctx.env.TMPDIR : undefined;
  return { kind: role, tool: payload.tool_name ?? "", input: (payload.tool_input ?? {}) as Record<string, unknown>, root: ctx.project.paths.root, worktree, ...(tmp ? { tmp } : {}) };
}

/**
 * PreToolUse, and for an edit it lets through, the protected file's text kept for the check after the
 * edit (src/authority/after-edit.ts): the prediction above may be wrong, the check after is not.
 */
export function withEditKept(pre: (payload: HookPayload, ctx: HookContext) => HookResult): (payload: HookPayload, ctx: HookContext) => HookResult {
  return (payload, ctx) => {
    const result = pre(payload, ctx);
    if (!EDIT_TOOLS.has(payload.tool_name ?? "") || result.exitCode !== 0) return result;
    try {
      const out = result.stdout ? (JSON.parse(result.stdout) as { hookSpecificOutput?: Record<string, unknown> }) : {};
      if (out.hookSpecificOutput?.permissionDecision === "deny") return result;
    } catch {
      // Not Orchid's JSON: the edit goes ahead, so its file is kept.
    }
    // A protected file Orchid cannot keep could not be put back after the edit: refused (fail closed).
    let cannotKeep: string | undefined;
    try {
      cannotKeep = keepBeforeEdit(ctx.project.ledger, editRequest(payload, ctx), typeof payload.tool_use_id === "string" ? payload.tool_use_id : undefined);
    } catch (err) {
      cannotKeep = `Orchid could not keep a copy of this file before the edit (${(err as Error).message}), so the edit is refused.`;
    }
    return cannotKeep ? deny(cannotKeep) : result;
  };
}

/** A file the agent really made where the sandbox has a placeholder (.gitmodules) is its work: git in its place lists it from now on (#601). */
function showInGit(payload: HookPayload): void {
  const file = path.resolve(payload.cwd ?? "", String(payload.tool_input?.file_path ?? ""));
  if (!SANDBOX_PLACEHOLDERS.some((f) => `${file.split(path.sep).join("/")}/`.includes(`/${f}/`))) return;
  try {
    const at = agentPlaceOf(path.dirname(file));
    if (at) writeExclude(at.place);
  } catch {
    // The place's .git is not one Orchid writes; the edit itself stands.
  }
}

/**
 * PostToolUse: an edit of a protected file is checked on disk (after-edit.ts) and put back when it
 * changed the owner's part; then the picture hook for Read.
 */
export function postToolUseAll(payload: HookPayload, ctx: HookContext): HookResult {
  if (EDIT_TOOLS.has(payload.tool_name ?? "")) {
    showInGit(payload);
    let after: { message?: string };
    try {
      const purpose = getPurpose(ctx.project.ledger);
      after = checkAfterEdit(ctx.project.ledger, editRequest(payload, ctx), typeof payload.tool_use_id === "string" ? payload.tool_use_id : undefined, {
        orchidDir: ctx.project.paths.dir,
        owner: purpose ? [purposeSection(purpose)] : [],
        actor: payload.agent_id ?? payload.session_id,
      });
    } catch (err) {
      // A check that fails is never a pass: the agent is told to put the file back.
      after = { message: `Orchid could not check this ${payload.tool_name} after it landed (${(err as Error).message}). If it touched a file only the owner changes (the roadmap's purpose or release scope, the owner's keys in orchid.config.json, a protected file), put that part back as it was.` };
    }
    if (after.message) return { exitCode: 0, stdout: json({ decision: "block", reason: after.message, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: after.message } }) };
    return OK;
  }
  return postToolUse(payload, ctx);
}

export function preToolUse(payload: HookPayload, ctx: HookContext): HookResult {
  const tool = payload.tool_name ?? "";
  const input = payload.tool_input ?? {};

  // A subagent's tool call is its heartbeat; the supervisor uses it to spot stalls.
  const beating = hookAgent(payload, ctx);
  if (beating) noteToolCall(ctx.project.ledger, beating.id, tool, input);

  // Every role: which skills get used (for retiring unused ones), and what they write (their residue).
  if (tool === "Skill") {
    const name = skillNameOf(input);
    if (name) recordSkillUse(ctx.project.ledger, name, payload.agent_id ?? payload.session_id);
  }
  if ((tool === "Write" || tool === "Edit" || tool === "MultiEdit") && input.file_path) {
    recordSkillWrite(ctx.project.ledger, payload.agent_id ?? payload.session_id, String(input.file_path));
    // Skills are proposed to the owner, never written in place.
    const rel = relPath(String(input.file_path), ctx.project.paths.root);
    if (/^\.claude\/(skills|commands)\//.test(rel)) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "skill_write", file: rel }, "hook");
      const name = rel.split("/")[2] ?? "orchid-<name>";
      return deny(
        `Orchid: skills are proposed, not written in place. Write the draft at ${DRAFTS}/${name.startsWith("orchid-") ? name : `orchid-${name}`}/SKILL.md, ` +
          `then run \`${ctx.config.hookCommand} skills propose <name> --extends <skill> | --none-fits "why"\`; the owner approves it on Discord.`,
      );
    }
  }

  // Every role: Orchid never deletes a tracked file; it archives it once the owner says yes.
  if (tool === "Bash" && gateMode(ctx.config, "delete") !== "off") {
    const gone = deletedByCommand(String(input.command ?? ""), payload.cwd ?? ctx.project.paths.root, ctx.project.paths.root);
    if (gone.length) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "delete", paths: gone }, "hook");
      return deny(
        `Orchid: files are archived, never deleted. Ask the owner instead: \`${ctx.config.hookCommand} archive ${gone.slice(0, 5).join(" ")} --reason "..."\`. ` +
          `They move to .archive/ once approved. (Untracked scratch files are fine to remove.)`,
      );
    }
  }

  // Every agent, when no supervisor is there to do it (it does it in canUseTool, daemon-side): a
  // snapshot of the agent's place before its command, and the destructive-command class, asked of
  // the owner without waiting (the hook has a time limit): run the same command again once answered.
  if (WRITING_TOOLS.includes(tool) && tool !== "Bash" && (isAgentEnv(ctx.env) || payload.agent_id) && ctx.env.ORCHID_SUPERVISED !== "1") {
    // A file tool can empty or overwrite work too: the places are snapshotted first.
    before(ctx.project.paths.root, linkedWorktree(payload.cwd, ctx.project.paths.root) ?? ctx.project.paths.root, ctx.config, ctx.project.ledger, snapshotAlert(ctx));
  }
  // Asked last, below: a line any other check refuses neither asks the owner nor spends their yes (#708).
  let ownersYes: (() => HookResult | undefined) | undefined;
  if (tool === "Bash" && (isAgentEnv(ctx.env) || payload.agent_id) && ctx.env.ORCHID_SUPERVISED !== "1") {
    const root = ctx.project.paths.root;
    const role = hookRole(payload, ctx);
    const agent = hookAgent(payload, ctx);
    const worktree = role === "worker" ? (agent?.worktree_path ?? linkedWorktree(payload.cwd, root)) : undefined;
    const place = worktree ?? root;
    const command = String(input.command ?? "");
    const watched = before(root, place, ctx.config, ctx.project.ledger, snapshotAlert(ctx));
    const d = destructiveCommand(command, { root, worktree, cwd: payload.cwd ?? place, base: baseOf(ctx.config), state: watched.state });
    if (d?.class === "never") {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "destructive", command: redactSecrets(command).slice(0, 300) }, "hook");
      return deny(`Orchid: ${d.problem}`);
    }
    if (d?.class === "ask") {
      const ask = {
        kind: "destructive" as const,
        command,
        cwd: payload.cwd ?? place,
        agent: agent?.id ?? role,
        stream: agent?.stream_id ?? undefined,
        what: d.what,
        risk: destructiveRisk(d.kind),
        lost: d.lost,
        content: contentOf(watched.state, d.lost, place),
        ...(unnamedLoss(d.lost) ? { code: { now: placeOf(watched.state, place) } } : {}),
        between: (then: string, now: string) => treeChanges(root, then, now),
        place,
        recommend: d.ownWork ? ALLOW : DENY,
        why: d.ownWork ? "It only loses this agent's own unpushed work, and Orchid saves an undo point first." : "It can lose work that is not only this agent's own unpushed work.",
        snapshot: watched.snapshot,
        unsaved: watched.state.unsaved,
        optional: agent?.kind === "reviewer",
      } as const;
      ownersYes = () => {
        const problem = askProblem(ask);
        if (problem) return deny(`Orchid: ${problem}`);
        const state = requestApproval(ctx.project.ledger, ask);
        const failed = approvalMessage(ask, state) ?? useApproval(ctx.project.ledger, root, state.question.id, ask, "hook");
        return failed ? deny(`Orchid: ${failed}`) : undefined;
      };
    }
  }

  // Every agent: other processes' environments (session keys) and memory are no read tool's (src/authority/sandbox.ts).
  if (isAgentEnv(ctx.env) || payload.agent_id) {
    const proc = readToolProcessProblem(tool, input, payload.cwd ?? ctx.cwd ?? process.cwd());
    if (proc) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "process_secret" }, "hook");
      return deny(proc);
    }
  }

  // Every role: long docs are read by section, not whole.
  if (tool === "Read") {
    const guarded = docReadGuard(payload, ctx);
    if (guarded) return guarded;
  }

  // Every role: Discord is Orchid's; agents ask through `orchid question ask` and share with `orchid image`.
  if (tool === "Bash" || tool === "WebFetch") {
    const text = String(input.command ?? input.url ?? "");
    if (DISCORD_DIRECT.test(text)) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "discord_direct" }, "hook");
      return deny(
        "Orchid: agents do not post to Discord directly. To ask the owner, use " +
          `\`${ctx.config.hookCommand} question ask "..." --type confirm|choose|text|poll\`; to show a picture, \`${ctx.config.hookCommand} image <file>\`.`,
      );
    }
    // Every role: the dashboard's state button acts as the owner, so agents keep off its port (src/hooks/dashboard-guard.ts).
    if (targetsDashboard(text, dashboardPorts(ctx.project.ledger.getSetting(DASHBOARD_PORT_SETTING)))) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "dashboard_direct" }, "hook");
      return deny(
        "Orchid: agents do not use the dashboard; it is the owner's. Read the state with " +
          `\`${ctx.config.hookCommand} status\`, and ask the owner for Idle or Stop with \`${ctx.config.hookCommand} question ask "..."\`.`,
      );
    }
  }

  if (tool === "Bash") {
    const refused = mainLandingGuard(payload, ctx, String(input.command));
    if (refused) return refused;
    // Every agent: no command acts as someone else or writes a protected file (src/authority/bash.ts).
    if (isAgentEnv(ctx.env) || payload.agent_id) {
      const role = hookRole(payload, ctx);
      const agent = hookAgent(payload, ctx);
      const worktree = role === "worker" ? (agent?.worktree_path ?? linkedWorktree(payload.cwd, ctx.project.paths.root)) : undefined;
      const supervised = ctx.env.ORCHID_SUPERVISED === "1";
      // With agentSandbox.required on, the supervisor starts no session outside the OS sandbox (sandboxPlan).
      const sandboxed = supervised && !payload.agent_id && ctx.config.agentSandbox?.required === true && !input.dangerouslyDisableSandbox && sandboxIsControl(ctx.config, [worktree ?? payload.cwd ?? ctx.project.paths.root, ctx.project.paths.root], ctx.env);
      const command = String(input.command ?? "");
      const scope = { root: ctx.project.paths.root, worktree, cwd: payload.cwd, base: baseOf(ctx.config), remote: remoteOf(ctx.config), sandboxed };
      let problem = shellAuthorityProblem(command, { kind: role, ...scope });
      // The supervisor's own check comes after this one: what it would refuse is said now too (#598).
      if (problem && supervised) {
        const all = judgeBash(command, { ...scope, prefixes: bashPrograms(ctx.config, role), anyProgram: sandboxed && !!worktree }, role === "worker");
        if (!all.ok) problem = all.problem;
      }
      if (problem) {
        ctx.project.ledger.logEvent("guard.denied", { tool, rule: "shell_authority", command: redactSecrets(summarizeInput(input)), reason: redactSecrets(problem) }, "hook");
        return deny(`Orchid: ${problem}`);
      }
    }
  }

  // A worker's command carries its own identity (src/authority/actor.ts): it inherited the orchestrator's.
  const worker = tool === "Bash" && payload.agent_id ? hookAgent(payload, ctx) : undefined;
  const run = tool === "Bash" && payload.agent_id ? tagWorkerCommand(String(input.command ?? ""), { session: payload.agent_id, agent: worker?.id }) : undefined;
  const tagged = (r: HookResult): HookResult => {
    if (!run || r.exitCode !== 0) return r;
    const out = r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, unknown> }) : { hookSpecificOutput: { hookEventName: "PreToolUse" } };
    if (out.hookSpecificOutput.permissionDecision === "deny" || out.hookSpecificOutput.updatedInput) return r;
    return { exitCode: 0, stdout: json({ hookSpecificOutput: { ...out.hookSpecificOutput, updatedInput: { ...input, command: run } } }) };
  };
  const wrapped = tool === "Bash" ? sandboxed(payload, ctx, String(input.command ?? ""), run) : undefined;
  const inSandbox = (w: { name: string; command: string }, note?: string): HookResult => ({
    exitCode: 0,
    stdout: json({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input, command: w.command }, additionalContext: [note, `Orchid: this command ran in the ${w.name} sandbox.`].filter(Boolean).join("\n") } }),
  });

  // Every role: tests and builds go through `orchid run`, so their results are evidence.
  if (tool === "Bash") {
    const command = String(input.command ?? "");
    const kind = gateMode(ctx.config, "unwrapped_run") === "off" ? undefined : unwrappedKind(command, ctx.config);
    if (!kind || gateMode(ctx.config, "unwrapped_run") !== "block") {
      const held = ownersYes?.();
      if (held) return held;
    }
    if (kind) {
      const agent = hookAgent(payload, ctx);
      const event = { gate: "unwrapped_run", rule: "unwrapped_run", command: redactSecrets(command).slice(0, 300), kind, agent: agent?.id ?? null } satisfies GateEventPayload;
      if (gateMode(ctx.config, "unwrapped_run") === "block") {
        ctx.project.ledger.logEvent("gate.blocked", event, "hook");
        return deny(wrapAdvice(command, kind, ctx.config.hookCommand, agent ? agent.task_id : undefined));
      }
      ctx.project.ledger.logEvent("gate.would_block", event, "hook");
      const w = raiseWarning(
        ctx.project.ledger,
        { rule: "unwrapped_run", task: agent?.task_id, message: `\`${redactSecrets(command).slice(0, 120)}\` runs ${kind} outside orchid run, so its result is not evidence.`, fix: wrapAdvice(command, kind, ctx.config.hookCommand, agent ? agent.task_id : undefined), spot: command },
        { agent: agent?.id ?? payload.agent_id ?? payload.session_id, hookCommand: ctx.config.hookCommand },
      );
      if (w.show) return wrapped ? inSandbox(wrapped, w.show) : tagged(withContext(w.show));
    }
  }

  // A sandboxed stream's commands run in its container or on its host, not here.
  if (wrapped) return inSandbox(wrapped);

  // Every role: a new file in a shared area needs a search first.
  if (tool === "Write") {
    const agent = hookAgent(payload, ctx);
    const verdict = searchBeforeCreate(ctx.project.ledger, ctx.config, ctx.project.paths, String(input.file_path ?? ""), agent?.id);
    if (verdict.deny) return deny(verdict.deny);
    if (verdict.context && hookRole(payload, ctx) !== "orchestrator") return withContext(verdict.context);
  }
  // Every role: the project's pattern rules, on the text being written.
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const file = String(input.file_path ?? "");
    const rel = file ? relPath(file, ctx.project.paths.root) : "";
    const verdict = checkEdit(ctx.project.ledger, ctx.config, rel, tool, input as Record<string, unknown>);
    if (verdict.deny) return deny(verdict.deny);
    if (verdict.context && hookRole(payload, ctx) !== "orchestrator") return withContext(verdict.context);
    // Comment hygiene, at the moment of writing: change-log comments, commented-out code, unlinked TODOs.
    const said = file && hookRole(payload, ctx) !== "orchestrator" ? commentWarnings(payload, ctx, file, tool, input as Record<string, unknown>) : undefined;
    // A worker editing code that docs cover: one nudge per session and area to update them.
    const nudge = file && hookRole(payload, ctx) !== "orchestrator" ? docsNudge(ctx, file, payload.agent_id ?? payload.session_id ?? "") : undefined;
    if (said || nudge) return withContext([said, nudge].filter(Boolean).join("\n"));
  }

  // Every agent: the protected paths (src/authority), one list for workers and the orchestrator.
  if (EDIT_TOOLS.has(tool)) {
    const problem = editProblem(editRequest(payload, ctx));
    if (problem) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "protected_path", file: String(input.file_path ?? input.notebook_path ?? "") }, "hook");
      return deny(`Orchid: ${problem}`);
    }
  }

  // Under the supervisor, workers run in sessions of their own (#106): the orchestrator starts only
  // read-only subagents, and a worker's session none. canUseTool refuses the same; this holds it
  // where an allow rule skips that.
  if (SPAWN_TOOLS.has(tool) && ctx.env.ORCHID_SUPERVISED === "1") {
    const problem = supervisedSpawnProblem(input, hookRole(payload, ctx), ctx.config.hookCommand);
    if (problem) {
      ctx.project.ledger.logEvent("guard.denied", { tool, rule: "supervised_spawn", type: String(input.subagent_type ?? "") }, "hook");
      return deny(`Orchid: ${problem}`);
    }
  }

  // Every role: while Orchid picks models per role, a spawn doesn't name its own (#256).
  // Settings that would move a subagent off the orchestrator's model are read from the files, and,
  // in a session Orchid started, from the environment Claude Code gives its hooks (settings applied).
  // Gated on the call before any read: a tool that isn't a spawn, or no `models`, costs nothing here.
  const judgesModel = !!ctx.config.models && SPAWN_TOOLS.has(tool);
  const spawnInput = input as Record<string, unknown>;
  const envOverride = judgesModel && ctx.env.ORCHID_SUPERVISED === "1" ? envModelOverride(ctx.env) : undefined;
  const modelRefusal = judgesModel ? (spawnModelRefusal(ctx.config, tool, spawnInput, { dirs: [payload.cwd, ctx.project.paths.root].filter((d): d is string => Boolean(d)), env: ctx.env }) ?? (envOverride ? settingsRefusal(envOverride) : undefined)) : undefined;
  if (modelRefusal) {
    ctx.project.ledger.logEvent("guard.denied", { tool, rule: "spawn_model", ...(spawnInput.model !== undefined ? { model: String(spawnInput.model) } : {}), ...(envOverride ? { variable: envOverride } : {}) }, "hook");
    return deny(modelRefusal);
  }

  // An Explore or Plan subagent under the supervisor: no worker, so no ledger entry and no idle hold (agent start has those).
  if (SPAWN_TOOLS.has(tool) && ctx.env.ORCHID_SUPERVISED === "1") return OK;

  if (hookRole(payload, ctx) !== "orchestrator") return tagged(OK);

  if (EDIT_TOOLS.has(tool)) {
    const file = String(input.file_path ?? input.notebook_path ?? "");
    if (file && !isEditable(file, ctx.project.paths.root, ctx.config.orchestratorEditable)) {
      ctx.project.ledger.logEvent("guard.denied", { tool, file }, "hook");
      return deny(
        `Orchid: the orchestrator does not edit source files. Register a worker for this change ` +
          `(${ctx.config.hookCommand} agent register --role worker --task <id>) and delegate it. ` +
          `You may edit: ${ctx.config.orchestratorEditable.join(", ")}.`,
      );
    }
    return OK;
  }

  // Idle: no new workers, even with no ledger entry required (spawnProblem holds a tagged one too).
  // When the roadmap is done, only a worker on fix work starts (the task its [orchid:<id>] tag names).
  const idle = SPAWN_TOOLS.has(tool) ? workerStartRefusal(ctx.project.ledger, spawnTaskId(ctx.project.ledger, input), ctx.config, checking(ctx.project.ledger, spawnAgent(ctx.project.ledger, input)?.id, spawnTaskId(ctx.project.ledger, input))) : undefined;
  if (idle) {
    ctx.project.ledger.logEvent("idle.refused", { tool, via: "hook" }, "hook");
    return deny(idle);
  }

  if (SPAWN_TOOLS.has(tool) && ctx.config.requireLedgerEntryForAgents) {
    const text = `${input.description ?? ""}\n${input.prompt ?? ""}`;
    const match = AGENT_TAG_PATTERN.exec(text);
    if (!match) {
      ctx.project.ledger.logEvent("guard.denied", { tool, reason: "no tag" }, "hook");
      return deny(`Orchid: register the worker first with \`${ctx.config.hookCommand} agent register --role worker --task <id>\`, then put \`[orchid:<id>]\` in the Agent prompt.`);
    }
    const agent = { id: match[1]! };
    // One gate for a subagent here and a worker's own session (orchid agent start).
    const problem = spawnProblem(ctx, agent.id, "hook", tool);
    if (problem) return deny(`Orchid: ${problem}${/^no agent /.test(problem) ? " Then put `[orchid:<id>]` in the Agent prompt." : ""}`);
    ctx.project.ledger.logEvent("agent.spawn_requested", { id: agent.id, tool_use_id: payload.tool_use_id ?? null }, "hook");
    return OK;
  }
  return OK;
}

/**
 * A session ended. `reason` is "clear" for /clear; anything else (exit, logout,
 * Ctrl+C) is a normal stop, so it is not mistaken for a crash later.
 */
export function sessionEnd(payload: HookPayload, ctx: HookContext): HookResult {
  if (hookRole(payload, ctx) !== "orchestrator" || !payload.session_id) return OK;
  // The supervisor records how its own sessions end; the hook would race it.
  if (ctx.env.ORCHID_SUPERVISED === "1") return OK;
  ctx.project.ledger.endSession(payload.session_id, payload.reason === "clear" ? "clear" : "stop");
  return OK;
}

export const HANDLERS: Record<HookName, (payload: HookPayload, ctx: HookContext) => HookResult> = {
  "session-start": sessionStart,
  "session-end": sessionEnd,
  "pre-compact": preCompact,
  "post-compact": postCompact,
  "subagent-start": subagentStart,
  "subagent-stop": subagentStop,
  "pre-tool-use": withOwnerNotes(withEditKept(preToolUse)),
  "post-tool-use": postToolUseAll,
};
