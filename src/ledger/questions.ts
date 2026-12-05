/**
 * Question types (Marc: "clearly defined so agents aren't using different ways for me to
 * respond to every question"). The asker says only what kind of answer it needs. Orchid alone
 * maps the kind to a Discord control, here, in one place, the same way every time:
 *
 * | kind    | options        | control in #inbox                                   | answer                    |
 * |---------|----------------|-----------------------------------------------------|---------------------------|
 * | confirm | none           | Approve / Reject / Answer later buttons             | "Approved" or "Rejected"  |
 * | choose  | 1 to 4         | one button per option, plus Answer later            | the option                |
 * | choose  | 5 to 25        | a dropdown                                          | the option                |
 * | text    | none           | an Answer button that opens a form                  | what you type             |
 * | poll    | 2 to 10        | a Discord poll that closes at the deadline          | the most-voted option(s), |
 * |         | with --default |                                                     | or the default if none    |
 *
 * `/orchid answer` works for every kind. Agents never build components themselves.
 */

export const QUESTION_KINDS = ["confirm", "choose", "text", "poll"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

export type Widget = "buttons" | "select" | "form" | "poll";

export interface QuestionInput {
  text: string;
  agent_id?: string;
  options?: string[];
  /** Default: choose when there are options, confirm otherwise. */
  kind?: QuestionKind;
  /** Poll only: the answer when nobody votes. */
  default_answer?: string;
  /** Poll only: hours until it closes (1 to 168, default 24). */
  expires_hours?: number;
  multi?: boolean;
}

export interface NormalizedQuestion {
  text: string;
  agent_id?: string;
  options: string[];
  kind: QuestionKind;
  default_answer: string | null;
  expires_at: string | null;
  multi: boolean;
}

const MAX_OPTION = 80; // Discord's button label, select option and poll answer limits are 80, 100 and 55.

export function normalizeQuestion(input: QuestionInput, now: number): NormalizedQuestion {
  const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
  const kind: QuestionKind = input.kind ?? (options.length ? "choose" : "confirm");
  if (!QUESTION_KINDS.includes(kind)) throw new Error(`Question type must be one of ${QUESTION_KINDS.join(", ")}.`);
  if (!input.text.trim()) throw new Error("The question is empty.");
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new Error("The options repeat.");
  const long = options.find((o) => o.length > (kind === "poll" ? 55 : MAX_OPTION));
  if (long) throw new Error(`Option "${long.slice(0, 30)}…" is too long (at most ${kind === "poll" ? 55 : MAX_OPTION} characters).`);
  if ((kind === "confirm" || kind === "text") && options.length) throw new Error(`A ${kind} question takes no options.`);
  if (kind === "choose" && (options.length < 1 || options.length > 25)) throw new Error("A choose question needs 1 to 25 options.");
  if (kind === "poll" && (options.length < 2 || options.length > 10)) throw new Error("A poll needs 2 to 10 options.");
  if (kind !== "poll" && (input.default_answer !== undefined || input.expires_hours !== undefined || input.multi)) {
    throw new Error("--default, --expires and --multi are for polls only.");
  }
  let expires: string | null = null;
  let def: string | null = null;
  if (kind === "poll") {
    if (input.default_answer === undefined) throw new Error("A poll needs --default: the answer if nobody votes before it closes.");
    def = options.find((o) => o.toLowerCase() === input.default_answer!.trim().toLowerCase()) ?? null;
    if (!def) throw new Error(`The default "${input.default_answer}" is not one of the options.`);
    const hours = input.expires_hours ?? 24;
    if (!(hours >= 1 && hours <= 168) || !Number.isInteger(hours)) throw new Error("--expires is a whole number of hours, 1 to 168.");
    expires = new Date(now + hours * 3_600_000).toISOString();
  }
  return { text: input.text.trim(), agent_id: input.agent_id, options, kind, default_answer: def, expires_at: expires, multi: kind === "poll" && !!input.multi };
}

/** Whether an answer to a confirm question says yes (the Approve button answers "Approved"). */
export function isApproval(answer: string | null | undefined): boolean {
  return /^(y|yes|approve|approved|ok)$/i.test((answer ?? "").trim());
}

/** The one Discord control for a question. */
export function widgetFor(q: { kind: QuestionKind; options: string[] }): Widget {
  switch (q.kind) {
    case "confirm":
      return "buttons";
    case "choose":
      return q.options.length <= 4 ? "buttons" : "select";
    case "text":
      return "form";
    case "poll":
      return "poll";
  }
}

/** A poll's answer from its vote counts: the top option(s), or the default with no votes. */
export function pollAnswer(q: { options: string[]; default_answer: string | null; multi: boolean }, counts: number[]): { answer: string; voted: boolean } {
  const max = Math.max(0, ...counts);
  if (max === 0) return { answer: q.default_answer ?? q.options[0]!, voted: false };
  const top = q.options.filter((_, i) => (counts[i] ?? 0) === max);
  const picked = q.multi ? q.options.filter((_, i) => (counts[i] ?? 0) > 0) : top.slice(0, 1);
  return { answer: picked.join(", "), voted: true };
}
