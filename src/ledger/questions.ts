import { confirmedPackage, dependencyConfirmation, dependencyName } from "./dependency-question.js";
import { commandPreview, redactSecrets } from "./redact.js";
import { ownerAction } from "./owner-actions.js";
import { LINE_BREAK } from "../text/lines.js";
import { isReservedTag } from "../authority/actor.js";
import { askForHost, hostProblem } from "../authority/network.js";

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
 * | poll    | 2 to 10        | a Discord poll; with no votes it stays open         | the most-voted option(s)  |
 * | action  | none (--run)   | a button that runs the owner action, and Decline    | "Done: ..." or "Declined" |
 *
 * `/orchid answer` works for every kind. Agents never build components themselves.
 *
 * Nothing answers itself: a poll that closes with no votes picks nothing and stays open, and no
 * question has a default that runs on a timeout (the first real run's maintenance poll did).
 *
 * Every question with a fixed set of answers (confirm, choose, poll, action) carries the asker's
 * recommendation and a one-line reason. The owner follows Claude's recommendation about 95% of
 * the time (2026-12-05), so it saves them reading; it is shown first with ⭐ and never applied
 * for them (that would be a default under another name).
 */

export const QUESTION_KINDS = ["confirm", "choose", "text", "poll", "action"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];

export type Widget = "buttons" | "select" | "form" | "poll";

export interface QuestionInput {
  /**
   * A plain string is checked whole: it may not ask the owner to run a command. Orchid's own
   * questions that need to quote one pass parts instead (QuestionPart, below): only `own` text, built
   * from literal template text, is exempt; every other part is checked on its own.
   */
  text: string | readonly QuestionPart[];
  agent_id?: string;
  options?: string[];
  /** Default: choose when there are options, confirm otherwise. */
  kind?: QuestionKind;
  /** Refused: polls have no default (see the header). Kept so callers get a clear error. */
  default_answer?: string;
  /** Poll only: hours until it closes (1 to 168, default 24). */
  expires_hours?: number;
  multi?: boolean;
  /**
   * The decision's key, such as "landing:web" or "plan:T7". An open question with the same key is
   * the same decision: asking again updates it instead of adding another.
   */
  subject?: string;
  /** Action only: the owner-only orchid command the button runs (src/ledger/owner-actions.ts). */
  run?: string;
  /**
   * Action only, set by Orchid itself, never from a flag: a command someone ran in a terminal while
   * Orchid supervised the project, which acts only once the owner presses Run (src/cli/owner-confirm.ts).
   */
  terminal?: string[];
  /** What the answer lets go ahead, shown in "Waiting on you". */
  unblocks?: QuestionField;
  /**
   * The answer the asker recommends: an option, approve or reject (confirm), run or decline
   * (action). Required for RECOMMEND_KINDS, optional for text. Shown first, never applied.
   */
  recommend?: QuestionField;
  /** Why, in one line. Required with `recommend`. */
  why?: QuestionField;
  /**
   * Set by Orchid itself, never from a flag: the exact key an owner override is about
   * (src/ledger/override.ts). Kept as its own field so it is matched exactly, never found in the text.
   */
  override_key?: string;
}

export interface NormalizedQuestion {
  text: string;
  agent_id?: string;
  options: string[];
  kind: QuestionKind;
  default_answer: string | null;
  expires_at: string | null;
  multi: boolean;
  subject: string | null;
  action: string[] | null;
  unblocks: string | null;
  /** The recommended answer in the form an answer takes ("Approved", an option, "Run", "Declined"). */
  recommended: string | null;
  recommend_why: string | null;
  override_key: string | null;
}

const MAX_OPTION = 80; // Discord's button label, select option and poll answer limits are 80, 100 and 55.

/** Control and format characters (ESC, CR, BEL, bidi overrides, zero-width...) and line/paragraph separators: never stored in a question (#495); the set answer-how.ts strips. */
const CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const CONTROLS_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Question fields reach the owner's terminal (src/ledger/answer-how.ts) and Discord. An agent's
 * question with a control character is refused, as plan text is (src/streams/pre-merge.ts): an
 * escape sequence could write the owner's clipboard or redraw a line, and a carriage return could
 * print a fake command over a real one. A plain newline is allowed only in the question's text and
 * in --why (which is flattened to one line).
 * Orchid's own questions (its reserved tags, a terminal confirm, a quoted command or repo heading)
 * quote text it did not write, so theirs are cleaned instead of refused.
 */
type FlatInput = QuestionInput & { text: string; unblocks?: string; recommend?: string; why?: string };
function withoutControls(input: FlatInput, parts: boolean): FlatInput {
  const own = !!input.terminal || parts || (input.agent_id !== undefined && isReservedTag(input.agent_id));
  const field = (name: string, v: string | undefined, newlines = false): string | undefined => {
    if (v === undefined) return v;
    const text = newlines ? v.replace(/\r\n/g, "\n") : v;
    const bad = newlines ? text.replace(/\n/g, "") : text;
    if (!CONTROLS.test(bad)) return text;
    if (own) return newlines ? text.split(LINE_BREAK).map((l) => l.replace(CONTROLS_ALL, "")).join("\n") : text.replace(/[\r\n]+/g, " ").replace(CONTROLS_ALL, "");
    const code = bad.match(CONTROLS)![0]!.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    throw new Error(`The question's ${name} has a control character (U+${code}). Write plain text${newlines ? "; a plain newline is the only break allowed" : " on one line"}.`);
  };
  return {
    ...input,
    text: field("text", input.text, true)!,
    options: input.options?.map((o) => field("option", o)!),
    recommend: field("--recommend", input.recommend),
    // A plain newline in --why is fine: it is flattened to one line below (normalizeRecommendation).
    why: field("--why", input.why, true),
    unblocks: field("--unblocks", input.unblocks),
    subject: field("--about", input.subject),
    run: field("--run", input.run),
    terminal: input.terminal?.map((a) => a.replace(CONTROLS_ALL, "")),
  };
}

export function normalizeQuestion(raw: QuestionInput, now: number): NormalizedQuestion {
  // Every field the owner sees (OWNER_VISIBLE) is either built from parts, whose untrusted words
  // renderQuestionText checks one by one, or a plain string, which is checked whole below and
  // refused, so the asker rephrases. Only own`...` text is ever exempt (#503).
  const fromParts = new Set<keyof QuestionInput>();
  const flat = (name: keyof QuestionInput, v: QuestionField | undefined, inline: boolean): string | undefined => {
    if (v === undefined || typeof v === "string") return v;
    if (v.some(isQuotedCommand) && !QUOTES_COMMANDS(raw.agent_id)) throw new Error("Only an approval or a terminal confirm quotes a command, for the owner to allow or apply.");
    fromParts.add(name);
    return renderQuestionText(v, inline);
  };
  const input = withoutControls(
    { ...raw, text: flat("text", raw.text, false)!, unblocks: flat("unblocks", raw.unblocks, true), recommend: flat("recommend", raw.recommend, true), why: flat("why", raw.why, true) },
    fromParts.has("text"),
  );
  for (const [name, values] of [["text", [input.text]], ["options", input.options ?? []], ["recommend", [input.recommend]], ["why", [input.why]], ["unblocks", [input.unblocks]]] as const) {
    if (fromParts.has(name)) continue;
    for (const v of values) {
      const command = v === undefined ? undefined : asksToRunCommand(v.replace(CONTROLS_ALL, (c) => (c === "\n" ? c : "")));
      if (command) throw new Error(refuseCommand(command, name));
    }
  }
  const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
  const kind: QuestionKind = input.kind ?? (input.run || input.terminal ? "action" : options.length ? "choose" : "confirm");
  if (!QUESTION_KINDS.includes(kind)) throw new Error(`Question type must be one of ${QUESTION_KINDS.join(", ")}.`);
  if (!input.text.trim()) throw new Error("The question is empty.");
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new Error("The options repeat.");
  const long = options.find((o) => o.length > (kind === "poll" ? 55 : MAX_OPTION));
  if (long) throw new Error(`Option "${long.slice(0, 30)}…" is too long (at most ${kind === "poll" ? 55 : MAX_OPTION} characters).`);
  if ((kind === "confirm" || kind === "text" || kind === "action") && options.length) throw new Error(`A ${kind} question takes no options.`);
  if (kind === "choose" && (options.length < 1 || options.length > 25)) throw new Error("A choose question needs 1 to 25 options.");
  if (kind === "poll" && (options.length < 2 || options.length > 10)) throw new Error("A poll needs 2 to 10 options.");
  if (input.default_answer !== undefined) {
    throw new Error("Questions have no default: nothing is picked for the owner. A poll with no votes stays open until they answer. Leave out --default.");
  }
  if (kind !== "poll" && (input.expires_hours !== undefined || input.multi)) throw new Error("--expires and --multi are for polls only.");
  if (kind === "action" && !input.run && !input.terminal) throw new Error("An action question needs --run <the owner-only orchid command the button runs>.");
  if (kind !== "action" && input.run) throw new Error("--run is for action questions.");
  const action = input.terminal ? [...input.terminal] : input.run ? ownerAction(input.run).argv : null;
  // Orchid's own questions (a reserved tag, a terminal confirm) only quote; an agent's yes/no would change nothing (#596).
  if (["confirm", "choose", "poll"].includes(kind) && !(input.agent_id !== undefined && isReservedTag(input.agent_id))) {
    const network = asksForNetwork([input.text, ...options].join("\n"));
    if (network?.sure) throw new Error(`A ${kind} question can't open the network: the owner's yes would change nothing. Ask with a button that does: ${askForHost("orchid", network.host)}.`);
  }
  let expires: string | null = null;
  if (kind === "poll") {
    const hours = input.expires_hours ?? 24;
    if (!(hours >= 1 && hours <= 168) || !Number.isInteger(hours)) throw new Error("--expires is a whole number of hours, 1 to 168.");
    expires = new Date(now + hours * 3_600_000).toISOString();
  }
  const rec = normalizeRecommendation(kind, options, input);
  return {
    ...dependencyConfirmation(input.subject?.trim() || null, stripRestatement(input.text.trim()), kind),
    agent_id: input.agent_id,
    options,
    kind,
    default_answer: null,
    expires_at: expires,
    multi: kind === "poll" && !!input.multi,
    action,
    unblocks: input.unblocks?.trim() || null,
    recommended: rec?.recommended ?? null,
    recommend_why: rec?.why ?? null,
    override_key: input.override_key ?? null,
  };
}

// ---- recommendations ------------------------------------------------------------------------

/** Kinds whose answer is one of a fixed set: the asker must recommend one. */
export const RECOMMEND_KINDS: readonly QuestionKind[] = ["confirm", "choose", "poll", "action"];

const MAX_WHY = 200;
const APPROVE = /^(approve|approved|yes|y)$/i;
const REJECT = /^(reject|rejected|no|n)$/i;
const RUN = /^(run|done|yes)$/i;
const DECLINE = /^(decline|declined|no)$/i;

function recommendHint(kind: QuestionKind, options: string[]): string {
  if (kind === "confirm") return "approve|reject";
  if (kind === "action") return "run|decline";
  if (kind === "text") return "the answer you would give";
  return options.length ? `one of: ${options.slice(0, 6).join(" / ")}${options.length > 6 ? " / ..." : ""}` : "an option";
}

function normalizeRecommendation(kind: QuestionKind, options: string[], input: FlatInput): { recommended: string; why: string } | undefined {
  const pick = input.recommend?.trim();
  const why = input.why?.trim().replace(/\s*\n\s*/g, " ");
  if (!pick && !why && !RECOMMEND_KINDS.includes(kind)) return undefined;
  if (!pick || !why) {
    throw new Error(
      `A ${kind} question needs your recommendation: --recommend <${recommendHint(kind, options)}> --why "<one line>". ` +
        "Say which answer you would pick and why; the owner still decides, and nothing is picked for them.",
    );
  }
  if (why.length > MAX_WHY) throw new Error(`--why is one line, at most ${MAX_WHY} characters.`);
  const bad = () => new Error(`--recommend must be ${recommendHint(kind, options)} (got "${pick.slice(0, 40)}").`);
  switch (kind) {
    case "confirm":
      if (APPROVE.test(pick)) return { recommended: "Approved", why };
      if (REJECT.test(pick)) return { recommended: "Rejected", why };
      throw bad();
    case "action":
      if (RUN.test(pick)) return { recommended: "Run", why };
      if (DECLINE.test(pick)) return { recommended: "Declined", why };
      throw bad();
    case "choose":
    case "poll": {
      const hit = options.find((o) => o.toLowerCase() === pick.toLowerCase());
      if (!hit) throw bad();
      return { recommended: hit, why };
    }
    case "text":
      return { recommended: pick, why };
  }
}

/** Whether an answer took the recommendation; null when there was none. */
export function tookRecommendation(q: { kind: QuestionKind; multi: boolean; recommended: string | null }, answer: string): boolean | null {
  if (!q.recommended) return null;
  const a = answer.trim();
  switch (q.kind) {
    case "confirm":
      return q.recommended === "Approved" ? /^(y|yes|approve|approved|ok)$/i.test(a) : REJECT.test(a);
    case "action":
      return q.recommended === "Run" ? /^done\b/i.test(a) : /^declined$/i.test(a);
    case "poll":
      if (q.multi) return a.split(/,\s*/).some((x) => x.toLowerCase() === q.recommended!.toLowerCase());
      return a.toLowerCase() === q.recommended.toLowerCase();
    default:
      return a.toLowerCase() === q.recommended.toLowerCase();
  }
}

export interface RecommendationRate {
  kind: QuestionKind;
  taken: number;
  answered: number;
}

/** How often the owner took the recommendation, per kind, over answered questions that had one. */
export function recommendationRates(questions: { kind: QuestionKind; status: string; recommend_taken: boolean | null }[]): RecommendationRate[] {
  const rates = new Map<QuestionKind, RecommendationRate>();
  for (const q of questions) {
    if (q.status !== "answered" || q.recommend_taken === null) continue;
    const r = rates.get(q.kind) ?? { kind: q.kind, taken: 0, answered: 0 };
    r.answered++;
    if (q.recommend_taken) r.taken++;
    rates.set(q.kind, r);
  }
  return QUESTION_KINDS.flatMap((k) => (rates.has(k) ? [rates.get(k)!] : []));
}

/** One badge per kind, "confirm 95% (19/20)", or [] before any recommended question is answered. */
export function recommendationBadges(rates: RecommendationRate[]): string[] {
  return rates.map((r) => `${r.kind} ${Math.round((100 * r.taken) / r.answered)}% (${r.taken}/${r.answered})`);
}

/** The board's line: "⭐ Recommendations taken: confirm 95% (19/20) · choose 100% (4/4)". */
export function recommendationLine(questions: Parameters<typeof recommendationRates>[0]): string | undefined {
  const badges = recommendationBadges(recommendationRates(questions));
  return badges.length ? `⭐ Recommendations taken: ${badges.join(" · ")}` : undefined;
}

// ---- one question per decision --------------------------------------------------------------

/**
 * A command the text asks the owner to run, if any. The owner is remote and avoids the
 * terminal, so a question may not ask them to type one (first run: "please run the --force
 * stream open command").
 */
export function asksToRunCommand(text: string): string | undefined {
  const quoted = /`(orchid\s[^`]*)`/.exec(text);
  if (quoted) return quoted[1];
  const run = /\b(?:run|type|execute|enter)\b[^.?!\n]*?`?((?:orchid|git|gh|npm|npx)\s[^`.?!\n]*)/i.exec(text);
  if (run) return run[1]!.trim();
  const flag = /(?:^|\s)(--force\b[^.?!\n]*)/.exec(text);
  return flag ? flag[1]!.trim() : undefined;
}

/**
 * Whether a question asks the owner to let agents reach the network, which only a question whose
 * button runs `network allow` can do (#596). `sure`: it names a host and is plainly about the agents'
 * own access, so a yes/no one is refused. Otherwise it may be about the product: only a hint.
 */
export function asksForNetwork(text: string): { host?: string; sure: boolean } | undefined {
  const host = (text.match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi) ?? []).map((h) => h.toLowerCase()).find((h) => !hostProblem(h) && !FILE_NAME.test(h));
  const access = /\b(?:allow|permit|let|grant|approve)/i.test(text) && /\b(?:reach|access|connect)/i.test(text);
  const own = access && /\b(?:this|my) (?:task|worker|session|agent)\b|\b(?:agent|worker)s?['’]s? sandbox\b/i.test(text);
  const install = /\b(?:npm|pnpm|yarn|bun|pip3?|uv|cargo|go) (?:i|ci|install|add|get|sync|fetch)\b/i.test(text) && /\b(?:403|refused|blocked|denied)\b/i.test(text);
  if (host && (own || install)) return { host, sure: true };
  const maybe = host ? /\b(?:sandbox|allow[- ]?list|403|reach|access|connect|download|install|network)/i : /\ballowedDomains\b|\b(?:agents?|workers?|sandbox)\b.*\b(?:network|internet|registry)\b/i;
  return maybe.test(text) ? { ...(host ? { host } : {}), sure: false } : undefined;
}

/** Names that read as a host but are files. */
const FILE_NAME = /\.(?:json|jsonc|js|mjs|cjs|jsx|ts|mts|tsx|py|md|toml|ya?ml|lock|txt|sh|rs|rb|go|java|html?|css|env|cfg|ini|xml|sql|db|log)$/;

// ---- Orchid's own words, and words it only quotes (#503) -------------------------------------

/**
 * The "no commands in questions" rule has one kind of exemption: Orchid's own fixed words, such as
 * the env hold's "run `orchid doctor`". Anything else in a question (a worker's or a tool's words,
 * Claude Code's error, a repo's headings, a ledger note) is untrusted: it is checked on its own and,
 * when it asks the owner to run a command, replaced by LEFT_OUT. Which is which is decided by
 * construction, not by a flag on the whole text: an OwnText is made only by the `own` tag, from the
 * literal text of a template, and its `${}` slots take only other OwnText or numbers, never a
 * string. So untrusted text can never be marked exempt; it can only be passed as a plain string part.
 */
const OWN = Symbol("orchid.ownText");
const QUOTED = Symbol("orchid.quotedCommand");

export interface OwnText {
  readonly [OWN]: string;
}
/** An agent's command shown for the owner to Allow or Deny (src/authority/approval.ts), in a fence of Orchid's own. */
export interface QuotedCommand {
  readonly [QUOTED]: string;
  /** Shown in one line of inline code rather than a fenced block. */
  readonly inline: boolean;
}
/** A question's text in parts: OwnText (exempt), QuotedCommand (approvals only), or a plain string (always checked). */
export type QuestionPart = OwnText | QuotedCommand | string;
/** A field the owner sees: a plain string (checked whole, refused on a command) or parts. */
export type QuestionField = string | readonly QuestionPart[];

/**
 * Every field of a stored question, and how it is kept from asking the owner to run a command.
 * test/ledger/question-parts.test.ts fails when a field is added without a line here.
 */
export const OWNER_VISIBLE = {
  text: "checked",
  options: "checked",
  recommended: "checked",
  recommend_why: "checked",
  unblocks: "checked",
  // An owner action's command: only an owner-only orchid command (ownerAction), run by the button, never typed.
  action: "owner action",
  agent_id: "not shown as words",
  kind: "not shown as words",
  default_answer: "not shown as words",
  expires_at: "not shown as words",
  multi: "not shown as words",
  subject: "not shown as words",
  override_key: "not shown as words",
} as const;

/** The askers whose questions quote a command: an approval (Allow/Deny) and a terminal confirm (Run applies what was typed). */
const QUOTES_COMMANDS = (agent: string | undefined) => !!agent && (agent.startsWith("approval:") || agent === "terminal:confirm");

/** What stands in for untrusted words that ask the owner to run a command. */
export const LEFT_OUT = "[left out: it asked you to run a command]";

/** Orchid's own fixed words: a tagged template only, whose slots take OwnText or numbers. */
export function own(strings: TemplateStringsArray, ...values: readonly (OwnText | number)[]): OwnText {
  if (!Array.isArray(strings) || !Object.isFrozen(strings) || !Array.isArray((strings as { raw?: unknown }).raw)) throw new Error("own`...` takes literal template text only.");
  let text = strings[0]!;
  values.forEach((v, i) => {
    if (typeof v === "number") text += String(v);
    else if (isOwnText(v)) text += v[OWN];
    else throw new Error("own`...` slots take Orchid's own text or numbers, never a string: pass untrusted words as their own part.");
    text += strings[i + 1]!;
  });
  return Object.freeze({ [OWN]: text });
}

/** An agent's command, to be shown in a fence for the owner to Allow or Deny; nothing else in it is exempt. */
export function quotedCommand(command: string, inline = false): QuotedCommand {
  return Object.freeze({ [QUOTED]: redactSecrets(command), inline });
}

/** A command's hidden characters, written out: two words with a zero-width or odd space between them never read as one, or as other words (#707). */
export const visible = (command: string) => command.replace(/\t/g, "    ").replace(/(?![\n ])[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);

const isOwnText = (p: unknown): p is OwnText => typeof p === "object" && p !== null && typeof (p as OwnText)[OWN] === "string";
const isQuotedCommand = (p: unknown): p is QuotedCommand => typeof p === "object" && p !== null && typeof (p as QuotedCommand)[QUOTED] === "string";

/** An untrusted part as the owner may see it: without control characters (a plain newline stays), and never asking them to run a command. */
function checkedPart(text: string): string {
  const clean = text.replace(/\r\n?/g, "\n").replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
  return asksToRunCommand(clean) === undefined ? clean : LEFT_OUT;
}

/**
 * The question's text from its parts. Consecutive plain strings are checked together, so words split
 * across two parts are still caught; Orchid's own text sits between them and is not checked.
 */
export function renderQuestionText(parts: readonly QuestionPart[], inline = false): string {
  let out = "";
  let pending: string | undefined;
  const flush = () => {
    if (pending !== undefined) out += checkedPart(pending);
    pending = undefined;
  };
  for (const p of parts) {
    if (typeof p === "string") pending = (pending ?? "") + p;
    else if (isOwnText(p)) (flush(), (out += p[OWN]));
    else if (isQuotedCommand(p)) (flush(), (out += inline || p.inline ? "`" + visible(p[QUOTED].replace(/`/g, "'").replace(/\s+/g, " ")) + "`" : "```\n" + visible(p[QUOTED]).replace(/`{3,}/g, (m) => m.split("").join(" ")) + "\n```"));
    else throw new Error("A question part is Orchid's own text, a quoted command or a plain string.");
  }
  flush();
  return out;
}

function refuseCommand(command: string, field = "text"): string {
  const where = field === "text" ? "the question" : field === "options" ? "an option" : `--${field}`;
  return (
    `Refused: ${where} asks the owner to run a command (${commandPreview(command, 80)}). Questions never do that, whichever interface the owner uses. ` +
    'If it is owner-only, ask for it as an owner action: orchid question ask "<why, and what it unblocks>" --type action --run "<orchid command>". Otherwise run it yourself.'
  );
}

/** Question numbers the text restates: "Question #7: ...", "#14: how should ...". */
export function referencedQuestions(text: string): number[] {
  const ids = new Set<number>();
  const lead = /^\s*(?:question\s*)?#(\d+)\s*[:.\-–—]/i.exec(text);
  if (lead) ids.add(Number(lead[1]));
  for (const m of text.matchAll(/\bquestions?\s+#(\d+)\b/gi)) ids.add(Number(m[1]));
  return [...ids];
}

/** The text without a leading "Question #7:" restating an earlier question. */
export function stripRestatement(text: string): string {
  return text.replace(/^\s*(?:question\s*)?#\d+\s*[:.\-–—]\s*/i, "").trim() || text.trim();
}

const STOP = new Set(["the", "a", "an", "to", "of", "and", "for", "in", "on", "with", "is", "it", "you", "should", "do", "we", "i"]);
function words(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 1 && !STOP.has(w)));
}

/**
 * The tokens that carry a question's circumstances, in order: backticked code, and words with a
 * digit, `/`, `.`, `@`, `$`, `_` or `-`, or a capital inside (an amount, a file, a SHA, a version,
 * a package, an identifier). Two questions that differ in one of these, or in their order, are
 * different questions, however alike the rest reads (#295 review: "$20" is not "$200", and
 * "20 dollars, not 200" is not "200 dollars, not 20").
 */
function circumstances(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/(`[^`]*`)/)) {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
      const code = part.slice(1, -1).trim().toLowerCase();
      if (code) out.push(code);
      continue;
    }
    for (const raw of part.split(/\s+/)) {
      const w = raw.replace(/^[("'[{]+/, "").replace(/[)"'\]},;:!?]+$/, "").replace(/\.+$/, "");
      if (/[0-9/.@$_-]/.test(w) || /[a-z][A-Z]/.test(w)) out.push(w.toLowerCase());
    }
  }
  return out;
}

/** The words in order, lowercased, punctuation dropped. */
const wordSequence = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

const sameSeq = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => b[i] === x);

/** Most of the words in common (round 3: #3 repeated #2), and the same circumstances exactly. */
export function similarText(a: string, b: string): boolean {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  const common = [...x].filter((w) => y.has(w)).length;
  return common / (x.size + y.size - common) >= 0.6 && sameSeq(circumstances(a), circumstances(b));
}

/**
 * The same words in the same order (case and punctuation aside), and the same circumstances in the
 * same order. Word sets would take "Rebase main onto release?" for "Rebase release onto main?"
 * (#295 review F2); a reworded repeat asks again, which is the safe side.
 */
export function nearIdentical(a: string, b: string): boolean {
  return sameSeq(wordSequence(a), wordSequence(b)) && sameSeq(circumstances(a), circumstances(b));
}

/**
 * The orchestrator asks through `orchid question ask` (no agent id) and through its checkpoint
 * (`orchestrator`); the first run's duplicates came from the two together. They are one asker.
 */
function asker(agentId: string | null | undefined): string {
  return agentId ?? "orchestrator";
}

export interface AskedQuestion {
  id: number;
  agent_id: string | null;
  text: string;
  status: "open" | "answered" | "cancelled";
  answer: string | null;
  subject: string | null;
  kind?: QuestionKind;
  options?: string[];
  answered_by?: string | null;
}

export type AskPlan =
  | { do: "new" }
  /** The same decision as an open question: update it in place. */
  | { do: "update"; id: number; why: string; finding?: string }
  /** Already asked in these words: keep it as it is. */
  | { do: "same"; id: number };

/** The question lookups planAskInput uses; the ledger answers each through an index. */
export interface AskSource {
  /** Every open question. */
  openQuestions(): AskedQuestion[];
  /** One question by id, whatever its status. */
  question(id: number): AskedQuestion | undefined;
  /** Every answered question with this subject. */
  answeredWithSubject(subject: string): AskedQuestion[];
}

/**
 * planAsk's input: exactly the questions planAsk reads, so a new question never reads the whole
 * questions table (#248). The one place that chooses them; a caller passes this, never its own
 * selection (#317 class 5: a caller restating what a function reads).
 *
 * planAsk reads:
 * - the questions `rawText` names by number ("Question #7: ..."), whatever their status (rule 1
 *   updates an open one, rule 2 refuses an answered one);
 * - the open questions (the same subject, a finding on a shared card, much the same words);
 * - the answered questions with the new question's own subject (answeredRepeat).
 *
 * A planAsk rule that reads any other question (an answered one with the same subject, say) must
 * widen this function in the same change, with a lookup added to AskSource; otherwise the rule
 * silently never sees its rows.
 */
export function planAskInput(rawText: string, subject: string | null | undefined, source: AskSource): AskedQuestion[] {
  const open = source.openQuestions();
  const seen = new Set(open.map((x) => x.id));
  const named = referencedQuestions(rawText)
    .filter((id) => !seen.has(id))
    .map((id) => source.question(id))
    .filter((x): x is AskedQuestion => !!x);
  const have = new Set([...seen, ...named.map((x) => x.id)]);
  const settled = subject ? source.answeredWithSubject(subject).filter((x) => !have.has(x.id)) : [];
  return [...open, ...named, ...settled].sort((a, b) => a.id - b.id);
}

/**
 * A question refused because the owner already answered it: it restates the answered question by
 * number, or it asks the same decision (same subject, kind, options and much the same words) again.
 */
export class RepeatRefused extends Error {
  constructor(
    readonly id: number,
    readonly answer: string,
    readonly how: "restates" | "subject",
    readonly subject: string | null,
  ) {
    super(
      dependencyName(subject)
        ? `Refused: #${id} already settled this (${subject}): "${answer.slice(0, 120)}". Act on that answer.`
        : how === "restates"
        ? `Refused: question #${id} is already answered ("${answer.slice(0, 120)}"). Act on that answer. If something changed since, ask a new question that says what changed, without restating #${id}.`
        : `Refused: #${id} already settled this (${subject}): "${answer.slice(0, 120)}". If your question differs in scope (an amount, file, commit, command or target), ask again starting with \`Changed since #${id}:\`. If it is the same question, act on #${id}'s answer.`,
    );
    this.name = "RepeatRefused";
  }
}

/**
 * Orchid's escalation cards that the diagnoser's report replaces (#285 F3): a task's heal card
 * ("heal:T7"). No gate reads its answer (it goes to the orchestrator), so a report asked with the
 * same subject updates it in place instead of adding a second card for the same escalation.
 * Only an agent the ledger binds to that task (its diagnoser or worker) may add a finding, and
 * the finding never changes what the owner is asked (sharedCardFinding).
 */
const SHARED_CARDS = ["heal:"];
const sharedCard = (subject: string | null) => !!subject && SHARED_CARDS.some((p) => subject.startsWith(p));

/**
 * Check a finding another agent adds to Orchid's shared card, or refuse it. The asker must be
 * bound to the card's task; the card keeps its type, runs no command, and keeps its options in
 * their order (new ones go after, and none is removed), so a click on the card as it looked before
 * still means the same choice (buttons carry the option's index).
 */
function sharedCardFinding(
  card: AskedQuestion,
  q: { agent_id?: string; kind?: QuestionKind; options?: string[]; action?: string[] | null },
  boundTask: (agentId: string) => string | null | undefined,
): void {
  const task = card.subject!.slice(card.subject!.indexOf(":") + 1);
  const bound = !!q.agent_id && !isTagged(q.agent_id) && boundTask(q.agent_id) === task;
  if (!bound) {
    throw new Error(
      `Refused: ${card.subject} is Orchid's escalation card (#${card.id}) for ${task}; only an agent working on ${task} adds its finding there. Ask your own question under another subject.`,
    );
  }
  if ((q.kind ?? "confirm") !== card.kind || q.action) {
    throw new Error(`Refused: a finding on #${card.id} cannot change its type or add a command. Ask it as a ${card.kind} question without --run or --type action.`);
  }
  // Options are only added, never removed (an earlier finding's included): a withdrawn one would
  // shift the buttons after it.
  const kept = card.options ?? [];
  const opts = q.options ?? [];
  if (opts.length < kept.length || kept.some((o, i) => opts[i] !== o)) {
    throw new Error(`Refused: a finding on #${card.id} keeps the card's options in their order (${kept.join(" / ")}); options are only added, never removed, so add yours after them.`);
  }
}

const FINDING = "\n\nFinding from ";
/**
 * The most of a finding a card shows. Discord refuses a message over 2,000 characters; this leaves
 * room for the header, Orchid's lead line, the reason (MAX_WHY), up to four options of MAX_OPTION
 * and the footer.
 */
export const MAX_FINDING = 700;

/**
 * Orchid's shared card with an agent's finding under its lead line (#285 F3). The finding is a
 * quote, each line marked "> " and stripped of the leading heading, subtext and "**Question"
 * markers, so no line of it passes for Orchid's header, badge or footer; and it is cut to
 * MAX_FINDING, saying "(cut)", so the card stays under Discord's limit with its options intact.
 */
export function withFinding(card: string, who: string, finding: string): string {
  const marker = /^(?:\s+|-#\s*|#+\s*|\*\*question\b[^*\n]*\*\*|\*\*question\b)/i;
  const clean = (line: string) => {
    let l = line;
    for (let next = l.replace(marker, ""); next !== l; next = l.replace(marker, "")) l = next;
    return `> ${l.trimEnd()}`;
  };
  let quote = finding.trim().split(LINE_BREAK).map(clean).join("\n");
  if (quote.length > MAX_FINDING) quote = `${quote.slice(0, MAX_FINDING).trimEnd()}\n(cut)`;
  return `${card.split(FINDING)[0]}${FINDING}${who}:\n${quote}`;
}

/** "Changed since #7: ...": the asker says what changed since the answered question #7. */
function changedSince(text: string): number[] {
  return [...text.matchAll(/\bchanged since #(\d+)\b/gi)].map((m) => Number(m[1]));
}

const sameOptions = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((o) => b.some((x) => x.toLowerCase() === o.toLowerCase()));

/**
 * An answered question a new one repeats (#285 F2): only the asker's own kind of question, never
 * Orchid's tagged ones (an approval for one command, one terminal invocation, one landing SHA,
 * one ratchet exception) or an action question (one press runs a command once), and only when
 * the scope and circumstances are equivalent: the same subject, kind and options, the same words
 * in the same order with every amount, file, SHA and identifier exactly the same (nearIdentical),
 * and the owner's own answer. A narrow approval never becomes standing permission: anything else
 * asks. Across askers: a fresh worker repeating the orchestrator's answered question is the same
 * decision.
 */
function answeredRepeat(q: Pick<NormalizedQuestion, "text" | "subject" | "kind" | "options">, tagged: boolean, existing: AskedQuestion[]): AskedQuestion | undefined {
  if (!q.subject || tagged || q.kind === "action") return undefined;
  const changed = changedSince(q.text);
  return [...existing].reverse().find(
    (x) =>
      x.status === "answered" &&
      x.answered_by === "owner" &&
      x.subject === q.subject &&
      !isTagged(x.agent_id) &&
      x.kind === q.kind &&
      sameOptions(x.options, q.options) &&
      !changed.includes(x.id) &&
      nearIdentical(x.text, q.text),
  );
}

/** Orchid's own questions ("approval:T7", "supervisor") are keyed by their tag already: the one rule, isReservedTag (#318). */
function isTagged(agentId: string | null | undefined): boolean {
  return !!agentId && isReservedTag(agentId);
}

/**
 * The rule for one question per decision, applied by the ledger to every new question:
 * 1. Restating an open question by number ("Question #7: ...") updates #7.
 * 2. Restating an answered one is refused: act on the answer instead of asking again.
 * 3. An open question with the same subject is the same decision: it is updated.
 * 4. An answered question it repeats (answeredRepeat) is refused with the earlier answer.
 * 5. An open question from the same asker in much the same words is kept, and no new one is made.
 * The ledger passes `existing` from planAskInput, which picks exactly what these rules read.
 */
export function planAsk(
  q: Pick<NormalizedQuestion, "text" | "agent_id" | "subject"> & Partial<Pick<NormalizedQuestion, "kind" | "options" | "action">>,
  existing: AskedQuestion[],
  rawText = q.text,
  boundTask: (agentId: string) => string | null | undefined = () => undefined,
): AskPlan {
  // A package is one project decision, across agents and wording changes. Restating another
  // question never changes the meaning of an existing Approve button.
  if (dependencyName(q.subject)) {
    const known = existing.find((x) => x.subject === q.subject && confirmedPackage(x) && x.status !== "cancelled" && (x.status === "open" || x.answered_by === "owner"));
    if (known?.status === "answered") throw new RepeatRefused(known.id, known.answer ?? "", "subject", known.subject);
    return known ? { do: "same", id: known.id } : { do: "new" };
  }
  existing = existing.filter((x) => !dependencyName(x.subject));
  // Only the asker's own questions are updated: an agent restating or reusing the subject of one
  // of Orchid's questions ("selfcheck:T1") must not rewrite what the owner is asked to approve.
  const mine = (x: AskedQuestion) => asker(x.agent_id) === asker(q.agent_id);
  for (const id of referencedQuestions(rawText)) {
    const ref = existing.find((x) => x.id === id && mine(x));
    if (!ref) continue;
    if (ref.status === "open") return { do: "update", id, why: `it restates #${id}` };
    if (ref.status === "answered") throw new RepeatRefused(id, ref.answer ?? "", "restates", ref.subject);
  }
  const open = existing.filter((x) => x.status === "open");
  if (q.subject) {
    const same = open.find((x) => x.subject === q.subject && mine(x));
    if (same) return { do: "update", id: same.id, why: `it has the same subject (${q.subject})` };
    const card = open.find((x) => x.subject === q.subject && sharedCard(x.subject));
    if (card) {
      sharedCardFinding(card, q, boundTask);
      return { do: "update", id: card.id, why: `it adds a finding to ${q.subject}`, finding: asker(q.agent_id) };
    }
  }
  // Orchid's own questions ("approval:T7", "supervisor") are keyed by their tag already, and
  // differ only in a task id or a number; word likeness would merge different decisions.
  const tagged = isTagged(q.agent_id);
  const settled = answeredRepeat({ text: q.text, subject: q.subject, kind: q.kind ?? "confirm", options: q.options ?? [] }, tagged, existing);
  if (settled) throw new RepeatRefused(settled.id, settled.answer ?? "", "subject", settled.subject);
  const similar = tagged ? undefined : open.find((x) => asker(x.agent_id) === asker(q.agent_id) && similarText(x.text, q.text));
  if (similar) return { do: "same", id: similar.id };
  return { do: "new" };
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
    case "action":
      return "buttons";
  }
}

/** A poll's answer from its vote counts: the top option(s), or nothing when nobody voted. */
export function pollAnswer(q: { options: string[]; multi: boolean }, counts: number[]): string | undefined {
  const max = Math.max(0, ...counts);
  if (max === 0) return undefined;
  const top = q.options.filter((_, i) => (counts[i] ?? 0) === max);
  const picked = q.multi ? q.options.filter((_, i) => (counts[i] ?? 0) > 0) : top.slice(0, 1);
  return picked.join(", ");
}

/** Orchid's question tags that name the task they are about ("plan:T7", "heal:T7"). */
const TASK_TAGS = ["plan", "spec", "regression", "followups", "ratchet-escalation", "heal", "repro", "selfcheck", "closecheck"];

/** The task a question is about: from its tag, or the asking agent's task. */
export function questionTaskId(q: { agent_id: string | null }, agentTask: (agentId: string) => string | null | undefined): string | undefined {
  if (!q.agent_id) return undefined;
  const i = q.agent_id.indexOf(":");
  if (i > 0) return TASK_TAGS.includes(q.agent_id.slice(0, i)) ? q.agent_id.slice(i + 1) : undefined;
  return agentTask(q.agent_id) ?? undefined;
}

/**
 * Orchid's questions that hold no work while they wait: an update offer, a skill proposal or
 * retirement, an archive request, a decision merge, a maintenance poll.
 */
const QUIET_TAGS = ["orchid-update:", "skill-proposal:", "archive:", "decision-merge:", "maintenance-poll:"];

/**
 * Whether a question that waited `questionReminderMinutes` pings the owner (#285 F5): by the
 * impact and urgency of the work it holds, from the question's own fields. A poll or a quiet tag
 * holds nothing. A question about a task holds it, unless the task is finished or minor. Without
 * a task, every other question pings: Orchid's own hold work by their tag (a landing, a command
 * approval, the first plan, a release), and an agent's untagged one is usually a boundary question
 * (spending, authority, scope) that holds the orchestrator, whether or not it says --unblocks. A
 * question that does not ping still stays in Waiting on you.
 */
export function reminderPings(
  q: { kind: QuestionKind; agent_id: string | null; unblocks: string | null },
  held: { status: string; severity: string } | undefined,
): boolean {
  if (q.kind === "poll") return false;
  if (q.agent_id && QUIET_TAGS.some((t) => q.agent_id!.startsWith(t))) return false;
  if (held) return held.status !== "done" && held.status !== "dropped" && held.severity !== "minor";
  return true;
}

/**
 * The tasks an open question holds (#285 F6): the question is their one notice, so a blocked
 * task with its own open question is not listed or announced a second time.
 */
export function tasksWithOpenQuestion(questions: { status: string; agent_id: string | null }[], agentTask: (agentId: string) => string | null | undefined): Set<string> {
  const held = new Set<string>();
  for (const q of questions) {
    if (q.status !== "open") continue;
    const id = questionTaskId(q, agentTask);
    if (id) held.add(id);
  }
  return held;
}

/** Whether an answered question is still inside its change window. */
export function changeable(q: { status: string; answered_at: string | null }, windowMs: number, now: number): boolean {
  if (q.status !== "answered" || !q.answered_at || windowMs <= 0) return false;
  return now - Date.parse(q.answered_at) <= windowMs;
}

/** Whether a note still attaches to a question: always while open, within the window once answered. */
export function noteable(q: { status: string; answered_at: string | null }, windowMs: number, now: number): boolean {
  if (q.status === "open") return true;
  return changeable(q, windowMs, now);
}
