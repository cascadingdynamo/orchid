import type { Question } from "./ledger.js";

/**
 * How the owner answers a question from a terminal, written once for every terminal place that
 * shows one: the supervise window without Discord (src/daemon.ts), `orchid question list`, and the
 * end of `orchid setup`, `orchid adopt` and `orchid init`. The class this closes: owner-facing
 * output written for one interface (Discord) only, so a terminal owner was asked and never told.
 * Nothing here names Discord: a caller that runs with it says so itself.
 *
 * Its second class: agent-written text printed raw where the owner copies commands from. Question
 * fields are written by agents, so every terminal sink renders them through this module: control
 * characters never reach the terminal (no escape sequence, no carriage return redrawing a line),
 * a field that may span lines (the question's text) is quoted line by line with AGENT_QUOTE, the
 * rest are flattened to one line after a label, and every command argument is single-quoted. Only
 * Orchid's own lines start with NEEDS_YOU followed by its labels or command indent.
 */

/** The prefix every owner-facing line in the supervise window starts with, so it stands apart from routine lines. */
export const NEEDS_YOU = ">>";

/** How Orchid starts again without Discord; the daemon passes its own when it was started another way (--projects). */
export const START_NO_DISCORD = "orchid supervise --no-discord";

/** Characters that never reach a terminal from agent text: C0/C1 controls (ESC, CR, BEL...) and format characters (bidi overrides, zero-width). */
export const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/gu;
/** Where agent text breaks lines: every line break a terminal honours. */
const BREAKS = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/;

/** One line of agent text, safe for a terminal: line breaks become spaces, controls go. */
export const oneLine = (s: string) => s.replace(new RegExp(BREAKS.source, "g"), " ").replace(CONTROL_CHARS, "").trim();

/** Agent text that may span lines, as lines safe for a terminal, each still to be quoted by the caller. */
export const agentLines = (s: string) => s.trim().split(BREAKS).map((l) => l.replace(CONTROL_CHARS, "").trimEnd());

/** How a line of the asker's text is quoted, so it can never look like one of Orchid's own lines. */
export const AGENT_QUOTE = "| ";

/**
 * Text for a terminal line Orchid did not build itself (orchestrator text, alerts, sync reports):
 * controls stripped, and any line that starts like an owner-facing line (">") quoted, so only
 * Orchid's own question blocks and owner lines carry NEEDS_YOU.
 */
export function terminalSafe(text: string): string {
  return text
    .split(BREAKS)
    // A tab is kept: it moves the cursor right only, and reports use it.
    .map((l) => l.replace(CONTROL_CHARS, (c) => (c === "\t" ? c : "")))
    .map((l) => (/^\s*>/.test(l) ? `${AGENT_QUOTE}${l}` : l))
    .join("\n");
}

/**
 * A command argument, quoted only when the shell needs it: single quotes, which nothing inside
 * expands (no $, `, \ or history !), with ' written as '\''. Controls never reach it.
 */
export const shellArg = (raw: string) => {
  const s = oneLine(raw);
  return /^[\w.:/@%+=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
};

const ANSWER = (id: number, a: string) => `orchid question answer ${id} ${a}`;
/** At most this many choices get a ready command each; more get one with a placeholder. */
const MAX_LISTED = 6;

/** The kind of answer a question takes, in the owner's words. */
export function answerKind(q: Pick<Question, "kind" | "multi">): string {
  switch (q.kind) {
    case "confirm":
      return "yes/no";
    case "choose":
      return "a choice";
    case "poll":
      return q.multi ? "a poll, one or more choices" : "a poll, one choice";
    case "action":
      return "a command to run, or decline";
    default:
      return "a typed answer";
  }
}

type Q = Pick<Question, "id" | "kind" | "options" | "multi" | "recommended" | "recommend_why" | "action" | "text">;

/** The exact commands that answer `q`, each ready to paste; the recommended one is marked. */
export function answerCommands(q: Q): string[] {
  const mark = (cmd: string, answer: string) => (q.recommended && q.recommended.toLowerCase() === answer.toLowerCase() ? `${cmd}   (recommended)` : cmd);
  switch (q.kind) {
    case "confirm":
      return [mark(ANSWER(q.id, "Approved"), "Approved"), mark(ANSWER(q.id, "Rejected"), "Rejected")];
    case "action":
      return [
        ...(q.action?.length ? [`orchid ${q.action.map(shellArg).join(" ")}`] : []),
        `${ANSWER(q.id, "Done")}   (after running it)`,
        mark(ANSWER(q.id, "Declined"), "Declined"),
      ];
    case "choose":
    case "poll":
      if (q.options.length <= MAX_LISTED && !q.multi) return q.options.map((o) => mark(ANSWER(q.id, shellArg(o)), o));
      return [ANSWER(q.id, q.multi ? '"<choice>, <choice>"' : '"<choice>"')];
    default:
      return [ANSWER(q.id, '"<your answer>"')];
  }
}

/** A question's text, kind, choices and recommendation, then its commands: lines without a prefix. */
function questionBody(q: Q): string[] {
  // The asker's words: quoted line by line, never at a command's indent; the labelled fields stay on their label's line.
  const lines = agentLines(q.text).map((l) => `  ${AGENT_QUOTE}${l}`);
  if ((q.kind === "choose" || q.kind === "poll") && (q.options.length > MAX_LISTED || q.multi)) lines.push(`  Choices: ${q.options.map(oneLine).join(" / ")}`);
  if (q.recommended && (q.kind === "text" || answerCommands(q).every((c) => !c.endsWith("(recommended)")))) lines.push(`  Recommended: ${oneLine(q.recommended)}`);
  if (q.recommend_why) lines.push(`  Why: ${oneLine(q.recommend_why)}`);
  const cmds = answerCommands(q);
  lines.push(cmds.length > 1 ? "  Answer with one of:" : "  Answer with:", ...cmds.map((c) => `    ${c}`));
  return lines;
}

/**
 * What works while Orchid runs without Discord: the terminal cannot tell the owner's command from
 * an agent's (src/cli/owner-confirm.ts), so the answer waits until Orchid is stopped.
 */
export function stopToAnswer(start = START_NO_DISCORD, what = "the command"): string {
  return `Orchid is running, so it cannot tell your command from an agent's. Stop Orchid (Ctrl-C in its window; its agents stop with it), run ${oneLine(what)}, then start it again: ${oneLine(start)}`;
}

/** Where a terminal answer stands: Orchid stopped (it just works), or running without Discord (stop first). */
export interface AnswerContext {
  /** Orchid supervises the project now, without Discord. */
  running: boolean;
  /** How it starts again (START_NO_DISCORD by default). */
  start?: string;
}

const prefixed = (label: string | undefined, lines: string[]) => lines.map((l, i) => (i === 0 && label ? `${NEEDS_YOU} [${oneLine(label)}] ${l}` : `${NEEDS_YOU} ${l}`));

/**
 * The block the supervise window prints for one new question: set apart by blank lines, every line
 * starting with NEEDS_YOU, with the question, the kind of answer and exactly how to answer it.
 */
export function questionBlock(label: string, q: Q, ctx: AnswerContext & { updated?: boolean }): string {
  const lines = [`Orchid needs you: question #${q.id}${ctx.updated ? " (changed)" : ""}, ${answerKind(q)}`, ...questionBody(q)];
  if (ctx.running) lines.push(`  ${stopToAnswer(ctx.start)}`);
  return ["", ...prefixed(label, lines), ""].join("\n");
}

/** The open questions at a start, in one block: each with its commands, and how to answer once. */
export function openQuestionsBlock(label: string, qs: Q[], ctx: AnswerContext): string | undefined {
  if (!qs.length) return undefined;
  const lines = [`Orchid needs you: ${qs.length} open question${qs.length === 1 ? "" : "s"}`];
  for (const q of qs) lines.push(`#${q.id}, ${answerKind(q)}:`, ...questionBody(q));
  if (ctx.running) lines.push(stopToAnswer(ctx.start, qs.length === 1 ? "the command" : "the commands"));
  return ["", ...prefixed(label, lines), ""].join("\n");
}

/** `orchid question list`: every open question with its commands; no prefix, it is its own output. */
export function questionList(qs: Q[], ctx: AnswerContext): string {
  if (!qs.length) return "No open questions.";
  const out: string[] = [];
  for (const q of qs) out.push(`#${q.id}, ${answerKind(q)}:`, ...questionBody(q), "");
  if (ctx.running) out.push(stopToAnswer(ctx.start, qs.length === 1 ? "the command" : "the commands"));
  return out.join("\n").trimEnd();
}

/** One line per question, `#1 (a typed answer): orchid question answer 1 "<your answer>"`, for the end of setup, adopt and init. */
export function answerLines(qs: Q[]): string[] {
  return qs.map((q) => `  #${q.id} (${answerKind(q)}): ${answerCommands(q).join("  or  ")}`);
}
