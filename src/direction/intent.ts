import { existsSync } from "node:fs";
import path from "node:path";
import type { Actor } from "../authority/actor.js";
import { requireOwnerDecision } from "../authority/owner-only.js";
import { ownerAnswered } from "../authority/tags.js";
import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger, Question } from "../ledger/ledger.js";
import { roadmapLeaves } from "../ledger/plans.js";
import { normalizeQuestion, own, type QuestionPart } from "../ledger/questions.js";
import { listGoals, type Who } from "./goals.js";
import { lstatSync } from "node:fs";
import { fileProblemOf, findPurpose, getPurpose, hasOutOfScopeSection, hasPurposeSection, rulesNothingOut, setPurpose, withOutOfScope, withPurposeSection } from "./purpose.js";
import { LINE_BREAK, readText, rewriteText } from "../text/lines.js";
import { roadmapPath } from "../authority/owner-files.js";

/**
 * The owner's intent (#97): a project's first plan starts from what the owner wants, not from what
 * setup found in the repo. The last self-run turned a roadmap `orchid adopt` drafted into epics
 * the owner never chose. So adopt and setup ask three questions first, through the normal question
 * flow: the purpose (one sentence), what the next release should do, and what is out of scope.
 * What the repo already says (a stated purpose, the README, open milestones, ROADMAP.md and
 * TODO.md headings) is the recommended answer or listed in the question, never a goal on its own.
 *
 * The answers apply like an approved archive request: the daemon's approvals pass reads them
 * (`applyIntent`). The purpose answer sets the purpose as the owner's; the other two are kept in
 * the ledger for the orchestrator, which drafts the plan from them as pieces (plan-pieces.ts).
 * A project that already has release goals is past its first plan and is not asked.
 */

export type IntentKind = "purpose" | "release" | "out-of-scope";

/** An answer applied; `fileProblem` when its section could not be written into the roadmap file. */
export interface IntentApplied {
  kind: IntentKind;
  text: string;
  question: number;
  fileProblem?: string;
}
export const INTENT_KINDS: readonly IntentKind[] = ["purpose", "release", "out-of-scope"];
export const intentTag = (kind: IntentKind) => `intent:${kind}`;

/** What the owner answered, as the ledger keeps it (`intent:<kind>` in kv). */
export interface IntentAnswer {
  text: string;
  question: number;
  at: string;
}

const KEY = (kind: IntentKind | "preference:") => `intent:${kind}`;
/** Standing preferences use the same owner-only settings, without asking a setup question (#424). */
export const PREFERENCE_PREFIX = KEY("preference:");
const NOTHING_YET = "Nothing yet";

/** What the repo already says, offered as input to the questions. */
export interface FoundInRepo {
  purpose?: { sentence: string; file: string };
  /** The README's first paragraph. */
  description?: string;
  /** Open milestones on the forge. */
  milestones: string[];
  /** Headings of ROADMAP.md and TODO.md that are not marked done. */
  headings: { file: string; heading: string }[];
}

/**
 * The files openSections reads, for start's check that each is a regular file (#514): the roadmap
 * where the config puts it (roadmapPath, #487) and TODO.md. `file` is the name to show.
 */
export function sectionFiles(root: string, roadmap = "ROADMAP.md"): { file: string; full: string }[] {
  return [
    { file: roadmap, full: roadmapPath(root, { roadmap }) },
    { file: "TODO.md", full: path.join(root, "TODO.md") },
  ];
}

/**
 * The headings of ROADMAP.md (or the configured roadmap) and TODO.md that are not marked done. A
 * file that is missing or not a regular file (a folder, a named pipe an agent made, #514) adds
 * none: this runs at every orchestrator start, and start's own check reports such a file.
 */
export function openSections(root: string, roadmap = "ROADMAP.md"): FoundInRepo["headings"] {
  const headings: FoundInRepo["headings"] = [];
  for (const { file, full } of sectionFiles(root, roadmap)) {
    if (!existsSync(full)) continue;
    let text: string;
    try {
      text = readText(full);
    } catch {
      continue;
    }
    const leaves = roadmapLeaves(text).filter((s) => !/✅|\(done\)|\[x\]/i.test(s.heading));
    for (const s of leaves) headings.push({ file, heading: s.heading.trim() });
  }
  return headings;
}

export function foundInRepo(root: string, input: { roadmap?: string; description?: string; milestones?: string[] } = {}): FoundInRepo {
  return { purpose: findPurpose(root), description: input.description, milestones: input.milestones ?? [], headings: openSections(root, input.roadmap) };
}

/** quoteList in parts: each quoted item is its own checked part (#503). */
const quoteParts = (xs: string[], max = 4): QuestionPart[] => [
  ...xs.slice(0, max).flatMap((x, i) => (i ? [own`, `, `"${x}"`] : [`"${x}"`])),
  ...(xs.length > max ? [own`, and `, own`${xs.length - max} more`] : []),
];
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** The question for each kind, with its recommended answer when the repo suggests one. */
export function intentQuestions(name: string, found: FoundInRepo): Record<IntentKind, { text: QuestionPart[]; recommend?: string; why?: string; unblocks: string }> {
  const firstSentence = found.description ? /^(.+?[.!?])(\s|$)/.exec(found.description)?.[1] ?? found.description : undefined;
  const purpose = found.purpose
    ? { recommend: found.purpose.sentence, why: `${found.purpose.file} already says so; take it if it still holds.` }
    : firstSentence
      ? { recommend: firstSentence, why: "The first sentence of the README; take it if it says what the project is for." }
      : {};
  // The repo's milestones and headings are not Orchid's words: each is its own checked part, so one
  // that reads as a command for the owner is left out on its own and the question is still asked (#503).
  const inputs: QuestionPart[][] = [];
  if (found.milestones.length) inputs.push([own`open milestones `, ...quoteParts(found.milestones)]);
  const byFile = new Map<string, string[]>();
  for (const h of found.headings) byFile.set(h.file, [...(byFile.get(h.file) ?? []), h.heading]);
  for (const [file, hs] of byFile) inputs.push([file, own` sections `, ...quoteParts(hs)]);
  const release = found.milestones.length
    ? { recommend: found.milestones[0]!, why: "It is the first open milestone." }
    : found.headings.length
      ? { recommend: found.headings[0]!.heading, why: `It is the first open section of ${found.headings[0]!.file}.` }
      : {};
  return {
    purpose: {
      text: [own`What is `, name, own` for, in one sentence? It becomes the project's purpose: every release goal says how it serves it.`],
      ...purpose,
      unblocks: "the purpose the plan serves",
    },
    release: {
      text: [
        own`What should the next release of `,
        name,
        own` do? Orchid drafts release goals and tasks from your answer, and asks you to accept, change or drop each one.`,
        ...(inputs.length ? [own` Found in the repo: `, ...inputs.flatMap((parts, i) => (i ? [own`; `, ...parts] : parts)), own`.`] : []),
      ],
      ...release,
      unblocks: "the first plan",
    },
    "out-of-scope": {
      text: [own`What is out of scope for `, name, own` for now? Orchid keeps your answer at the top of ROADMAP.md and plans no work for it.`],
      recommend: NOTHING_YET,
      why: "Nothing in the repo rules anything out; you can add to it later.",
      unblocks: "the first plan",
    },
  };
}

/** Keep unlabelled requirements together. Only an explicit heading separates exclusions. */
export function briefDrafts(brief: string): Record<IntentKind, string> {
  const lines: Record<IntentKind, string[]> = { purpose: [], release: [], "out-of-scope": [] };
  let section: IntentKind = "release";
  let exclusionDepth = 0;
  for (const line of brief.split(LINE_BREAK)) {
    const depth = /^(#{1,6})\s/.exec(line.trim())?.[1]?.length ?? 0;
    const heading = /^(?:#{1,6}\s+)?(?:\*\*)?(purpose|requirements|next release|release|out[ -]of[ -]scope|exclusions|non[ -]?goals)(?:\*\*)?(?:\s*:\s*(?:\*\*)?(.*))?$/i.exec(line.trim());
    // A subheading under "Out of scope" must never turn excluded work into a requirement.
    if (section === "out-of-scope" && depth && (exclusionDepth ? depth > exclusionDepth : !heading)) {
      lines[section].push(line);
      continue;
    }
    if (heading) {
      section = /^purpose$/i.test(heading[1]!) ? "purpose" : /^(out|exclusions|non)/i.test(heading[1]!) ? "out-of-scope" : "release";
      if (section === "out-of-scope") exclusionDepth = depth;
      if (heading[2]?.trim()) lines[section].push(heading[2].trim());
    } else {
      if (depth || (section === "purpose" && lines.purpose.length)) section = "release";
      if (line.trim() || lines[section].length) lines[section].push(line);
    }
  }
  const release = lines.release.join("\n").trim();
  const first = lines.release.find(l => l.trim() && !/^#/.test(l.trim()))?.trim() ?? "";
  return {
    purpose: lines.purpose.join(" ").trim() || /^(.+?[.!?])(?:\s|$)/.exec(first)?.[1] || first,
    release,
    "out-of-scope": lines["out-of-scope"].join("\n").trim(),
  };
}

/** The latest intent question of a kind that still counts: open, or answered. */
function latest(ledger: Ledger, kind: IntentKind): Question | undefined {
  return ledger
    .listQuestions()
    .filter((q) => q.agent_id === intentTag(kind) && q.status !== "cancelled")
    .at(-1);
}

export type IntentAsk = { asked: Question[]; skipped?: string };

/**
 * Ask the owner what they want, once per project: the purpose (unless one is set), the next
 * release, and what is out of scope. A project with release goals is not asked.
 */
export function askIntent(ledger: Ledger, name: string, found: FoundInRepo): IntentAsk {
  if (listGoals(ledger).length) return { asked: [], skipped: "the project already has release goals" };
  const questions = intentQuestions(name, found);
  const asked: Question[] = [];
  for (const kind of INTENT_KINDS) {
    if (kind === "purpose" && getPurpose(ledger)) continue;
    if (latest(ledger, kind) || ledger.getSetting(KEY(kind))) continue;
    const q = questions[kind];
    const ask = ledger.askQuestion({
      agent_id: intentTag(kind),
      kind: "text",
      subject: intentTag(kind),
      text: q.text,
      unblocks: q.unblocks,
      ...(q.recommend ? { recommend: cut(q.recommend, 300), why: q.why } : {}),
    });
    ledger.logEvent("intent.asked", { kind, question: ask.id });
    asked.push(ask);
  }
  return { asked };
}

/**
 * Draft an answer to an open intent question from what the owner already said (#621): a detailed
 * request often names the purpose, what to build and what to leave out. The draft is the question's
 * recommendation, shown with ⭐ and taken in one press; it is never the answer until the owner picks
 * it, and the question stays open without blocking any work. Checked as any asker's recommendation is.
 */
const DRAFTED = "a drafted answer";

export function draftIntentAnswer(ledger: Ledger, kind: IntentKind, text: string, why: string, by: string): Question {
  if (!INTENT_KINDS.includes(kind)) throw new Error(`The kind is one of ${INTENT_KINDS.join(", ")}.`);
  const q = latest(ledger, kind);
  if (q?.status !== "open") throw new Error(`No ${kind} question is open${q ? ` (question #${q.id} is answered)` : ""}, so there is nothing to draft.`);
  // One draft per question: a second could swap what the owner read before they press (#621).
  if (ledger.listEvents({ kind: "question.updated", limit: 100_000 }).some((e) => e.payload.id === q.id && e.payload.why === DRAFTED)) throw new Error(`Question #${q.id} already has a drafted answer; the owner takes it or answers their own way.`);
  const rec = normalizeQuestion({ text: "draft", kind: "text", recommend: cut(text.trim(), 300), why }, Date.now());
  return ledger.recommendAnswer(q.id, rec.recommended!, rec.recommend_why!, by, DRAFTED);
}

/**
 * The intent questions whose answer is still to come into the plan: of a kind not applied yet, and
 * not cancelled. An open one waits for the owner; one the owner answered waits for the next
 * approvals pass (every minute) to apply it. An answer counts as applyIntent reads it: one that is
 * not the owner's leaves the question open, and one the owner left blank is never applied, so it is
 * not awaited (waiting on it would stall the plan for good).
 */
export function awaitedIntents(ledger: Ledger): Question[] {
  return INTENT_KINDS.filter((kind) => !getIntent(ledger, kind))
    .map((kind) => latest(ledger, kind))
    .filter((q): q is Question => !!q && (!ownerAnswered(q) || !!q.answer?.trim()));
}

/** The owner's answer of a kind, once applied. */
export function getIntent(ledger: Ledger, kind: IntentKind): IntentAnswer | undefined {
  const raw = ledger.getSetting(KEY(kind));
  return raw ? (JSON.parse(raw) as IntentAnswer) : undefined;
}

// The out-of-scope section lives beside the purpose's (purpose.ts), where the watch can put it back.
export { rulesNothingOut, withOutOfScope };

/**
 * Apply the owner's answers to the intent questions. The purpose answer sets the purpose (the
 * ledger and ROADMAP.md); the next release is kept for the orchestrator; out of scope is kept and
 * written under the purpose in ROADMAP.md. Only the owner's answer counts (consumeAnswer), and
 * only a caller with the owner's authority applies it (requireOwnerDecision): the daemon's
 * approvals pass or the owner's own terminal. `by` carries it out, as the archive's approvals do.
 * Returns what was applied.
 */
export function applyIntent(ledger: Ledger, roadmapFile: string, caller: Actor, by: string, now = new Date()): IntentApplied[] {
  requireOwnerDecision(caller);
  const done: IntentApplied[] = [];
  for (const kind of INTENT_KINDS) {
    if (getIntent(ledger, kind)) continue;
    const asked = latest(ledger, kind);
    if (!asked) continue;
    const q = consumeAnswer(ledger, asked);
    if (!q || q.status !== "answered" || !q.answer?.trim()) continue;
    const text = q.answer.trim();
    // One answer applies whole or not at all: Orchid stopped part-way (a crash, a kill) leaves it
    // unapplied, and the next pass applies it once, never twice (#506 lifecycle).
    const applied = ledger.transaction((): IntentApplied => {
      // The caller's own authority, checked above: never asserted here for whoever called (#495).
      const who: Who = { owner: caller.kind === "owner", actor: by };
      // The answer is applied in the ledger whatever happens to the file, and reported once
      // (`fileProblem`), so the next pass does not apply it again (#506 review).
      let fileProblem: string | undefined;
      if (kind === "purpose") {
        const r = setPurpose(ledger, roadmapFile, text, undefined, who);
        if (r.set) fileProblem = r.fileProblem;
      }
      if (kind === "out-of-scope" && !rulesNothingOut(text)) {
        try {
          rewriteText(roadmapFile, (before) => withOutOfScope(before, text), { missing: "# Roadmap\n" });
        } catch (err) {
          fileProblem = fileProblemOf(err);
        }
      }
      if (fileProblem) markSectionPending(ledger, kind);
      const answer: IntentAnswer = { text, question: q.id, at: now.toISOString() };
      ledger.setSetting(KEY(kind), JSON.stringify(answer));
      ledger.logEvent("intent.applied", { kind, text, question: q.id }, by);
      return { kind, text, question: q.id, ...(fileProblem ? { fileProblem } : {}) };
    });
    done.push(applied);
  }
  return done;
}

/** The answers whose section could not be written into the roadmap file, to write once it can be. */
const PENDING = "intent.sections.pending";

function pendingSections(ledger: Ledger): IntentKind[] {
  try {
    const raw = JSON.parse(ledger.getSetting(PENDING) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((k): k is IntentKind => k === "purpose" || k === "out-of-scope") : [];
  } catch {
    return [];
  }
}

function markSectionPending(ledger: Ledger, kind: IntentKind): void {
  const now = pendingSections(ledger);
  if (!now.includes(kind)) ledger.setSetting(PENDING, JSON.stringify([...now, kind]));
}

/**
 * Write the sections an earlier pass could not (the roadmap file was not a plain file then), once
 * it is a plain file again: each from the ledger, and only when the file has no such section, so
 * nothing the owner wrote there is replaced. Returns the kinds written. All stay pending while the
 * file can't be read and written; once it can, none do. Runs in the daemon's approvals pass (#506 review).
 */
export function writePendingSections(ledger: Ledger, roadmapFile: string): IntentKind[] {
  const pending = pendingSections(ledger);
  if (!pending.length) return [];
  try {
    if (!lstatSync(roadmapFile).isFile()) return [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return [];
  }
  const written: IntentKind[] = [];
  try {
    rewriteText(
      roadmapFile,
      (before) => {
        let text = before;
        for (const kind of pending) {
          if (kind === "purpose") {
            const p = getPurpose(ledger);
            if (p && !hasPurposeSection(text)) {
              text = withPurposeSection(text, p);
              written.push(kind);
            }
          } else {
            const a = getIntent(ledger, "out-of-scope");
            if (a && !rulesNothingOut(a.text) && !hasOutOfScopeSection(text)) {
              text = withOutOfScope(text, a.text);
              written.push(kind);
            }
          }
        }
        return text;
      },
      { missing: "# Roadmap\n" },
    );
  } catch {
    // Still not a file Orchid can write: tried again on the next pass.
    return [];
  }
  ledger.setSetting(PENDING, undefined);
  return written;
}
