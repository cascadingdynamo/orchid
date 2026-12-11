import { createHash } from "node:crypto";
import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger, Question } from "../ledger/ledger.js";
import { own, quotedCommand, renderQuestionText, type QuestionPart } from "../ledger/questions.js";
import { ownerAnswered } from "./tags.js";

/**
 * One owner question per command that needs their yes: a destructive command (destructive.ts) in
 * any mode, or, in restricted mode, any command past the read-only list (src/supervisor/restricted.ts).
 * No blanket approvals: the question shows the exact command, where it runs and who runs it, and
 * a yes covers that one invocation (the same text, folder and agent). Running it again later asks
 * again. The owner had approval fatigue before, so only these two classes ask at all.
 */

export const ALLOW = "Allow";
export const DENY = "Deny";
/** How long an agent's command waits for the answer before it is refused with the question's number. */
export const APPROVAL_WAIT_MS = 10 * 60_000;

export interface ApprovalAsk {
  /** `unseen`: the command may read what Orchid cannot see (tar reading an archive, #226 round 10). */
  kind: "destructive" | "restricted" | "unseen";
  command: string;
  cwd: string;
  /** The ledger agent, or "orchestrator". */
  agent: string;
  stream?: string;
  /** What the command does, in one line. */
  what: string;
  /** Why it needs the owner. */
  risk: string;
  /** What would be lost: files, commits. */
  lost?: string[];
  recommend: typeof ALLOW | typeof DENY;
  why: string;
  /** The latest snapshot of the agent's place (src/backup), named so the owner knows what can come back. */
  snapshot?: string;
}

export const normalizeCommand = (c: string) => c.trim().replace(/\s+/g, " ");

/** The tag a request's question carries: one per exact command, folder and agent. */
export function approvalTag(a: Pick<ApprovalAsk, "command" | "cwd" | "agent">): string {
  return `approval:${createHash("sha256").update(`${normalizeCommand(a.command)}\0${a.cwd}\0${a.agent}`).digest("hex").slice(0, 16)}`;
}

/**
 * The owner's question for one command (round 11: it must read as plain sentences for every kind).
 * Its first line is "<who> asks to run a command that <risk>.", so every `risk` is what the command
 * does, said of it: a verb phrase ("rewrites or deletes git history", "may copy files from anywhere
 * on this computer ..."), never a sentence with its own subject. test/authority/approval-text.test.ts
 * renders each kind's question and checks it.
 */
export function approvalQuestionText(a: ApprovalAsk): string {
  return renderQuestionText(approvalQuestionParts(a));
}

/**
 * The question in parts (#503): the command is shown in Orchid's own fence as the thing to Allow or
 * Deny; every other field (who, where, what it does, what it loses) is a plain part, checked on its
 * own, so none of it can ask the owner to run a command.
 */
export function approvalQuestionParts(a: ApprovalAsk): QuestionPart[] {
  const lost = a.lost?.length ? `${a.lost.slice(0, 15).join(", ")}${a.lost.length > 15 ? `, and ${a.lost.length - 15} more` : ""}` : undefined;
  return [
    ...(a.agent === "orchestrator" ? [own`The orchestrator`] : [own`Agent `, a.agent]),
    ...(a.stream ? [own` (stream `, a.stream, own`)`] : []),
    own` asks to run a command that `,
    a.risk,
    own`.\n\n`,
    quotedCommand(a.command.slice(0, 1500)),
    own`\nIn: `,
    a.cwd,
    own`\nIt: `,
    a.what,
    ...(lost ? [own`\nWould lose: `, lost] : []),
    ...(a.kind === "destructive" ? [own`\nOn Allow, Orchid saves an undo point before it runs: \`orchid undo\` with this question's number puts things back.`] : []),
    ...(a.snapshot ? [own`\nLatest snapshot: `, a.snapshot] : []),
    own`\nAllow covers this one run only.`,
  ];
}

export type ApprovalState = { status: "approved"; question: Question } | { status: "denied"; question: Question } | { status: "pending"; question: Question };

/**
 * Where this exact invocation stands: an owner answer not used yet (approved or denied, and now
 * used), an open question (pending), or a new question when there is neither.
 */
export function requestApproval(ledger: Ledger, ask: ApprovalAsk): ApprovalState {
  const tag = approvalTag(ask);
  const mine = ledger.listQuestions().filter((q) => q.agent_id === tag);
  const unused = mine.filter((q) => q.status === "answered" && ownerAnswered(q) && !q.acted_at).at(-1);
  if (unused) {
    const q = consumeAnswer(ledger, unused)!;
    return { status: q.answer === ALLOW ? "approved" : "denied", question: q };
  }
  const open = mine.find((q) => q.status === "open");
  if (open) return { status: "pending", question: open };
  const question = ledger.askQuestion({
    agent_id: tag,
    subject: tag,
    text: approvalQuestionParts(ask),
    options: [ALLOW, DENY],
    recommend: ask.recommend,
    why: ask.why,
    unblocks: [ask.agent, own`'s command: `, quotedCommand(normalizeCommand(ask.command).slice(0, 80), true)],
  });
  ledger.logEvent("approval.asked", { question: question.id, kind: ask.kind, command: ask.command.slice(0, 500), cwd: ask.cwd, agent: ask.agent }, "supervisor");
  return { status: "pending", question };
}

/** Wait for the owner's answer to this invocation, up to `waitMs`. */
export async function awaitApproval(ledger: Ledger, ask: ApprovalAsk, options: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<ApprovalState> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = now() + (options.waitMs ?? APPROVAL_WAIT_MS);
  let state = requestApproval(ledger, ask);
  while (state.status === "pending" && now() < until) {
    await sleep(options.pollMs ?? 1000);
    state = requestApproval(ledger, ask);
  }
  return state;
}

/** What the agent is told while (or after) it waits. */
export function waitingMessage(ask: ApprovalAsk, q: Question): string {
  return `Waiting for the owner to approve: ${normalizeCommand(ask.command).slice(0, 200)} (question #${q.id}). Run exactly the same command again once they answer; it runs only if they chose Allow, and only that once. Meanwhile work on something else.`;
}

export function deniedMessage(ask: ApprovalAsk, q: Question): string {
  return `The owner denied this command (question #${q.id}): ${normalizeCommand(ask.command).slice(0, 200)}. Do not run it again; find another way, or ask why with orchid question ask.`;
}
