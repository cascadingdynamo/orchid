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
 * rest are flattened to one line after a label. Only Orchid's own lines start with NEEDS_YOU
 * followed by its labels or command indent.
 *
 * And no agent-written text is ever printed inside a command the owner copies: no quoting is safe
 * in every shell the owner may use (POSIX '\'' is an escape in fish; PowerShell differs again). A
 * choice is answered by its number (`--choice 2 --of r812`, mapped to the stored option by the
 * CLI, and refused if the question was asked again since the command was printed: choiceStamp), a typed
 * answer gets a placeholder, and an owner action's command is printed only when every word of it
 * is plain (letters, digits and . _ : / = -), which no shell acts on.
 */

/** The prefix every owner-facing line in the supervise window starts with, so it stands apart from routine lines. */
export const NEEDS_YOU = ">>";

/** How Orchid starts again without Discord; the daemon passes its own when it was started another way (--projects). */
export const START_NO_DISCORD = "orchid supervise --no-discord";

/**
 * Characters that never reach a terminal from agent text: C0/C1 controls (ESC, CR, BEL...), format
 * characters (bidi overrides, zero-width) and the Unicode line and paragraph separators. The same
 * set normalizeQuestion refuses (src/ledger/questions.ts), so what is stored and what is shown agree.
 */
export const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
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
    // A tab moves the cursor right only, and reports use it; a zero-width joiner only joins emoji. Both are kept.
    .map((l) => l.replace(CONTROL_CHARS, (c) => (c === "\t" || c === "\u200d" ? c : "")))
    .map((l) => (/^\s*>/.test(l) ? `${AGENT_QUOTE}${l}` : l))
    .join("\n");
}

/**
 * An Orchid-controlled command argument (an id, the owner's own path or flag), quoted only when a
 * POSIX shell needs it. Never for agent text: fish and PowerShell read these quotes differently
 * (see the header), and a guard (test/ledger/answer-how-hostile.test.ts) keeps it off option and
 * question text.
 */
export const shellArg = (raw: string) => {
  const s = oneLine(raw);
  return /^[\w.:/@%+=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
};

const ANSWER = (id: number, a: string) => `orchid question answer ${id} ${a}`;
/**
 * A word every shell takes literally, unquoted: bash, zsh, fish and PowerShell alike. It starts with
 * a letter (PowerShell reads 1kb, 0x10 or 1e5 as numbers), or is all digits, or is a flag.
 */
const PLAIN_WORD = /^(?:[A-Za-z][\w.:/=-]*|\d+|--?[A-Za-z][\w-]*)$/;

/**
 * The stamp printed with every `--choice` command (`--of r812`) and carried into a terminal confirm:
 * the question's revision, the id of its last question.asked or question.updated event
 * (Ledger.questionRevision). Any re-ask changes it, whatever the new choices are, so a number read
 * before is refused instead of recording another option. No agent can choose it, unlike a hash of
 * the choices it writes. It starts with a letter, so every shell takes it as a word.
 */
export const choiceStamp = (revision: number) => `r${revision}`;
/** Whether a word can go into a printed command unquoted, in every shell. */
export const plainWord = (w: string) => PLAIN_WORD.test(w);
/** An owner action's command, when every word of it is plain; otherwise none is printed. */
const actionCommand = (q: Pick<Question, "action">) => (q.action?.length && q.action.every((w) => PLAIN_WORD.test(w)) ? `orchid ${q.action.join(" ")}` : undefined);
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

/** A question to render, with its revision (Ledger.questionRevision) for the `--of` stamp. */
type Q = Pick<Question, "id" | "kind" | "options" | "multi" | "recommended" | "recommend_why" | "action" | "text"> & { revision: number };

/** The exact commands that answer `q`, each ready to paste; the recommended one is marked. */
export function answerCommands(q: Q): string[] {
  const mark = (cmd: string, answer: string) => (q.recommended && q.recommended.toLowerCase() === answer.toLowerCase() ? `${cmd}   (recommended)` : cmd);
  switch (q.kind) {
    case "confirm":
      return [mark(ANSWER(q.id, "Approved"), "Approved"), mark(ANSWER(q.id, "Rejected"), "Rejected")];
    case "action": {
      const run = actionCommand(q);
      return [...(run ? [run, `${ANSWER(q.id, "Done")}   (after running it)`] : []), mark(ANSWER(q.id, "Declined"), "Declined")];
    }
    case "choose":
    case "poll":
      // By number: the option's text is the asker's, and stays out of the command.
      // --choice is repeated for several (PowerShell would split "1,3" into two arguments).
      if (q.options.length <= MAX_LISTED && !q.multi) return q.options.map((o, i) => mark(ANSWER(q.id, `--choice ${i + 1} --of ${choiceStamp(q.revision)}`), o));
      return [ANSWER(q.id, `${q.multi ? "--choice <n> --choice <n>" : "--choice <n>"} --of ${choiceStamp(q.revision)}`)];
    default:
      return [ANSWER(q.id, '"<your answer>"')];
  }
}

/** A question's text, kind, choices and recommendation, then its commands: lines without a prefix. */
function questionBody(q: Q): string[] {
  // The asker's words: quoted line by line, never at a command's indent; the labelled fields stay on their label's line.
  const lines = agentLines(q.text).map((l) => `  ${AGENT_QUOTE}${l}`);
  // Each choice on its own labelled line, by the number its command uses.
  if (q.kind === "choose" || q.kind === "poll") q.options.forEach((o, i) => lines.push(`  Choice ${i + 1}: ${oneLine(o)}`));
  if (q.kind === "action" && q.action?.length && !actionCommand(q)) lines.push("  Its command is not shown: a word in it has characters a shell could act on. Decline it, and the asker can ask again in plain words.");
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

/** `orchid question show <id>`: one question in full, with everything its command would lose and what came of it (#707). */
export function questionDetail(q: Q & Pick<Question, "status">, more: { lost: string[]; state: string }, ctx: AnswerContext): string {
  // A settled question takes no answer, so none of its commands are shown.
  const body = questionBody(q).slice(0, q.status === "open" ? undefined : -(answerCommands(q).length + 1));
  const out = [`#${q.id}, ${answerKind(q)}:`, ...body];
  if (more.lost.length) out.push(`  Would lose, all ${more.lost.length}:`, ...more.lost.map((l) => `    ${AGENT_QUOTE}${oneLine(l)}`));
  out.push(`  ${oneLine(more.state)}`);
  if (ctx.running && q.status === "open") out.push(stopToAnswer(ctx.start));
  return out.join("\n");
}

/** The one command a single row shows (the dashboard): the recommended answer's, else the first. */
export function answerCommand(q: Q): string {
  const all = answerCommands(q);
  const pick = all.find((c) => c.endsWith("(recommended)")) ?? all[0]!;
  return pick.replace(/ {3}\(.*\)$/, "");
}

/** One line per question, `#1 (a typed answer): orchid question answer 1 "<your answer>"`, for the end of setup, adopt and init. */
export function answerLines(qs: Q[]): string[] {
  return qs.map((q) => `  #${q.id} (${answerKind(q)}): ${answerCommands(q).join("  or  ")}`);
}

/** Words of a terminal `--choice` (repeated, or comma-separated in one word) as 1-based numbers; undefined when one is not a number. */
export function choiceNumbers(values: string[]): number[] | undefined {
  const words = values.flatMap((v) => v.split(",")).map((n) => n.trim());
  return words.length && words.every((n) => /^\d+$/.test(n)) ? words.map(Number) : undefined;
}

/**
 * The option(s) `--choice` picks in `q`, or why not, as `answer` and the terminal confirm both read
 * it. `stamp` is the --of the command was printed with: a different one means the choices changed.
 */
export function pickChoices(q: Pick<Question, "id" | "kind" | "multi" | "options"> & { revision: number }, values: string[], stamp?: string): { answer: string } | { problem: string } {
  if (q.kind !== "choose" && q.kind !== "poll") return { problem: `#${q.id} is not a choice (it takes ${q.kind === "confirm" ? "Approved or Rejected" : q.kind === "action" ? "Done or Declined" : "a typed answer"}).` };
  const now = q.options.map((o, i) => `${i + 1} ${oneLine(o)}`).join(", ");
  if (stamp !== undefined && stamp !== choiceStamp(q.revision)) return { problem: `#${q.id} was asked again since this command was printed; nothing was recorded. Its choices are now: ${now}. Run orchid question list and answer again.` };
  const nums = choiceNumbers(values);
  if (!nums || nums.some((n) => n < 1 || n > q.options.length)) return { problem: `--choice is a number from 1 to ${q.options.length} for #${q.id} (${now}).` };
  if (nums.length > 1 && !q.multi) return { problem: `#${q.id} takes one choice.` };
  return { answer: [...new Set(nums.map((n) => q.options[n - 1]!))].join(", ") };
}

/** The asker tag of a terminal confirm card (src/cli/owner-confirm.ts). */
export const TERMINAL_ASKER = "terminal:confirm";

/**
 * The words of an `orchid question answer` argv as commander reads them: options before or after
 * the id, `--choice 1` or `--choice=1`, `--of`, and positionals after `--`. `answerAt` is the argv
 * index of the `answer` word, where an added option goes (never after `--`).
 */
export function readAnswerArgv(argv: string[]): { values: string[]; stamp?: string; words: string[]; answerAt?: number; problem?: string } {
  const values: string[] = [];
  let stamp: string | undefined;
  const words: string[] = [];
  let answerAt: number | undefined;
  const word = (w: string, at: number) => {
    if (words.length === 1 && words[0] === "question" && w === "answer") answerAt = at;
    words.push(w);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    // The answer command's two options that take a value; anything else starting with - is a flag.
    if (a === "--choice" || a === "--of") {
      const v = argv[++i];
      if (v === undefined) return { values, stamp, words, answerAt, problem: `${a} needs a value.` };
      if (a === "--choice") values.push(v);
      else stamp = v;
    } else if (a.startsWith("--choice=")) values.push(a.slice("--choice=".length));
    else if (a.startsWith("--of=")) stamp = a.slice("--of=".length);
    else if (a === "--") {
      for (let j = i + 1; j < argv.length; j++) word(argv[j]!, j);
      break;
    } else if (!a.startsWith("-")) word(a, i);
  }
  return { values, stamp, words, answerAt };
}

/** The question a terminal confirm card would answer, if it is `orchid question answer <id> ...`. */
export function confirmTarget(card: Pick<Question, "agent_id" | "action">): number | undefined {
  if (card.agent_id !== TERMINAL_ASKER || !card.action) return undefined;
  const r = readAnswerArgv(card.action);
  return r.answerAt !== undefined && /^\d+$/.test(r.words[2] ?? "") ? Number(r.words[2]) : undefined;
}
