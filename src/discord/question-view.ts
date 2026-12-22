import type { Question } from "../ledger/ledger.js";
import { actionLabel } from "../ledger/owner-actions.js";
import { widgetFor } from "../ledger/questions.js";
import { LINE_BREAK } from "../text/lines.js";
import type { Button } from "./chat.js";

/**
 * How a question looks in #inbox: one card per decision, edited in place as it changes, and a
 * state badge once it is settled. The badge is the confirmation; nothing else is posted.
 */

/** The settled state as a badge: ✅ for yes or done, ❌ for no or declined, 🚫 cancelled. */
export function answerBadge(q: Pick<Question, "status" | "answer">): string {
  if (q.status === "cancelled") return "🚫 Cancelled";
  if (q.status !== "answered") return "";
  const a = q.answer ?? "";
  if (/^(rejected|declined)\b/i.test(a)) return `❌ ${a}`;
  return `✅ ${a}`;
}

/** A long question's first line, for a card that says where the rest is. */
export const cardLead = (text: string): string => text.split(LINE_BREAK)[0]!.slice(0, 500);

export interface QuestionContext {
  /** " for <project>" with several projects. */
  label: string;
  /** Where it comes from, linked: "parser · T7 [Add sum.js](issue)". */
  from?: string;
  /** Notes Orchid adds under the text, such as a poll that closed with no votes. */
  note?: string;
  /** The owner pressed Change answer: the controls are back. */
  changing?: boolean;
  /** The first answer, when a change came after it was acted on (the orchestrator undoes it). */
  changedFrom?: string;
  /** Inside the change window: Change answer is offered. */
  canChange?: boolean;
  /** The #orchestrator message that raised it, linked. */
  raisedIn?: string;
}

export function questionText(q: Question, ctx: QuestionContext): string {
  const widget = widgetFor(q);
  const how: Record<string, string> = {
    buttons: "",
    select: "\nPick one from the list.",
    form: "\nPress Answer to type your reply.",
    poll: `\nVote in the poll${q.expires_at ? `; it closes <t:${Math.floor(Date.parse(q.expires_at) / 1000)}:R>` : ""}. With no votes nothing is picked.`,
  };
  const opts = q.options.length && widget === "buttons" ? `\nOptions: ${q.options.join(" / ")}` : "";
  const run = q.action ? `\nPressing the button runs \`orchid ${q.action.join(" ")}\` as you.` : "";
  const live = q.status === "open" || ctx.changing;
  const lines = [
    `**Question #${q.id}**${ctx.from ? ` from ${ctx.from}` : ""}${ctx.label}${ctx.raisedIn ? ` · ${ctx.raisedIn}` : ""}`,
    q.text,
    ...(live && q.recommend_why ? [recommendationText(q, widget)] : []),
    ...(q.unblocks ? [`Unblocks: ${q.unblocks}`] : []),
    ...q.notes.map((n) => `📝 ${n}`),
  ];
  const tail = live
    ? `${opts}${run}${widget === "poll" && ctx.changing ? "" : how[widget]}${ctx.note ? `\n${ctx.note}` : ""}${ctx.changing ? "\nChanging your answer: pick the new one, or Answer later to keep it." : "\n-# Or reply to this message with your answer."}`
    : ctx.note
      ? `\n${ctx.note}`
      : "";
  const badge = answerBadge(q);
  const changed = ctx.changedFrom ? `\n↪️ Changed from **${ctx.changedFrom}** after it was acted on; the orchestrator undoes that.` : "";
  return `${lines.join("\n")}${tail}${badge ? `\n\n${badge}` : ""}${changed}`;
}

/**
 * The reason, one line under the question. A button already names the recommended answer (⭐
 * first), so the line only says why; a dropdown, poll or form does not, so it names it too.
 */
function recommendationText(q: Question, widget: string): string {
  return widget === "buttons" ? `⭐ ${q.recommend_why}` : `⭐ Recommended: **${q.recommended}**. ${q.recommend_why}`;
}

const STAR = "⭐ ";

/** Recommended first, marked with ⭐; the rest keep their order. */
function starFirst<T>(items: T[], isRecommended: (item: T) => boolean, star: (item: T) => T): T[] {
  const i = items.findIndex(isRecommended);
  if (i < 0) return items;
  return [star(items[i]!), ...items.slice(0, i), ...items.slice(i + 1)];
}

const starButton = (b: Button): Button => ({ ...b, label: `${STAR}${b.label}`.slice(0, 80) });

/** A dropdown's entries: the recommended option first, with ⭐. */
export function selectOptions(q: Pick<Question, "options" | "recommended">): string[] {
  return starFirst(q.options, (o) => o === q.recommended, (o) => `${STAR}${o}`);
}

/** The option a dropdown entry stands for (selectOptions adds ⭐ to one). */
export function fromSelectValue(value: string | undefined): string | undefined {
  return value?.startsWith(STAR) ? value.slice(STAR.length) : value;
}

const NOTE = (id: number): Button => ({ id: `q:${id}:note`, label: "Note", style: "secondary" });

/** The card's controls: the answer controls while open (or changing), then Change answer and Note. */
export function questionButtons(q: Question, pollClosed = false, changing = false, canChange = false, canNote = true): Button[] {
  if (q.status === "cancelled") return [];
  const note = canNote ? [NOTE(q.id)] : [];
  if (q.status === "answered" && !(changing && canChange)) {
    return [...(canChange ? [{ id: `q:${q.id}:change`, label: "Change answer", style: "secondary" as const }] : []), ...note];
  }
  return [...answerButtons(q, pollClosed || changing), ...note];
}

/** The answer controls, with the recommended one first and marked ⭐ (Answer later stays last). */
function answerButtons(q: Question, pollClosed: boolean): Button[] {
  const buttons = choiceButtons(q, pollClosed);
  const answers = buttons.filter((b) => !b.id.endsWith(":later"));
  const rest = buttons.filter((b) => b.id.endsWith(":later"));
  return [...starFirst(answers, (b) => buttonAnswer(q, b.id) === q.recommended, starButton), ...rest];
}

/** The answer a button stands for, in the form recommendations are stored. */
function buttonAnswer(q: Question, id: string): string | undefined {
  const action = id.split(":")[2] ?? "";
  if (action === "approve") return "Approved";
  if (action === "reject") return "Rejected";
  if (action === "run") return "Run";
  if (action === "decline") return "Declined";
  return /^o\d+$/.test(action) ? q.options[Number(action.slice(1))] : undefined;
}

function choiceButtons(q: Question, pollClosed: boolean): Button[] {
  if (q.kind === "action") {
    return [
      { id: `q:${q.id}:run`, label: actionLabel(q.action ?? []), style: "success" },
      { id: `q:${q.id}:decline`, label: "Decline", style: "danger" },
      { id: `q:${q.id}:later`, label: "Answer later", style: "secondary" },
    ];
  }
  if (q.kind === "text") {
    return [
      // A drafted answer (#621) is taken in one press; Answer opens the form with it filled in, to edit.
      ...(q.recommended ? [{ id: `q:${q.id}:take`, label: `${STAR}Use this answer`, style: "success" as const }] : []),
      { id: `q:${q.id}:form`, label: "Answer", style: "primary" },
      { id: `q:${q.id}:later`, label: "Answer later", style: "secondary" },
    ];
  }
  if (q.options.length && (q.kind !== "poll" || pollClosed)) {
    return [
      ...q.options.slice(0, 4).map((label, i) => ({ id: `q:${q.id}:o${i}`, label: label.slice(0, 80), style: "primary" as const })),
      { id: `q:${q.id}:later`, label: "Answer later", style: "secondary" },
    ];
  }
  if (q.kind === "poll") return [];
  return [
    { id: `q:${q.id}:approve`, label: "Approve", style: "success" },
    { id: `q:${q.id}:reject`, label: "Reject", style: "danger" },
    { id: `q:${q.id}:later`, label: "Answer later", style: "secondary" },
  ];
}

/** The answer a typed reply to the card stands for, or why it does not fit. */
export function answerFromReply(q: Question, text: string): { answer: string } | { problem: string } {
  const t = text.trim();
  if (!t) return { problem: "The reply is empty." };
  if (q.kind === "action") return { problem: `Question #${q.id} runs a command: press its button, or Decline.` };
  if (q.kind === "confirm") {
    if (/^(y|yes|approve|approved|ok|go)\b/i.test(t)) return { answer: "Approved" };
    if (/^(n|no|reject|rejected)\b/i.test(t)) return { answer: "Rejected" };
    return { answer: t };
  }
  if (q.options.length) {
    const hit = q.options.find((o) => o.toLowerCase() === t.toLowerCase());
    return hit ? { answer: hit } : { problem: `Question #${q.id} takes one of: ${q.options.join(" / ")}.` };
  }
  return { answer: t };
}
