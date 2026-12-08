import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Ledger } from "../ledger/ledger.js";
import type { Who } from "./goals.js";

/**
 * The project's purpose: the long-term goal release goals serve (owner, 2026-12-05: a long-term
 * goal served by short-term goals keeps a project on course). One
 * sentence and an optional short test for whether work belongs. Only the owner sets it; an
 * agent's attempt, and a purpose found in an existing repo, become a question with one button
 * that sets it. Kept in the ledger with who set it, and in a marked section at the top of
 * ROADMAP.md so it lives in the repo too.
 */

export interface Purpose {
  sentence: string;
  test: string | null;
  set_by: string;
  set_at: string;
}

const KEY = "purpose";
const START = "<!-- orchid:purpose (set with orchid purpose set; Orchid keeps this section) -->";
const END = "<!-- /orchid:purpose -->";
const clean = (s: string) => s.replace(/["`$\\;&|<>]/g, "'").replace(/\s+/g, " ").trim();

export function getPurpose(ledger: Ledger): Purpose | undefined {
  const raw = ledger.getSetting(KEY);
  return raw ? (JSON.parse(raw) as Purpose) : undefined;
}

/** The purpose cut to fit a line: "Make video editing scriptable…". */
export function shortPurpose(p: Purpose, max = 60): string {
  const s = p.sentence.replace(/[.!]\s*$/, "");
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export function purposeCommand(sentence: string, test?: string): string {
  return `purpose set "${clean(sentence)}"${test ? ` --test "${clean(test)}"` : ""}`;
}

/** The marked section, as it goes at the top of ROADMAP.md. */
export function purposeSection(p: Purpose): string {
  return [START, `**Purpose:** ${p.sentence}`, ...(p.test ? ["", `**Test:** ${p.test}`] : []), END].join("\n");
}

/** `roadmap` with its purpose section replaced, or added after the title (or at the top). */
export function withPurposeSection(roadmap: string, p: Purpose): string {
  return withMarkedSection(roadmap, START, END, purposeSection(p));
}

/** The end marker of the purpose section, for sections that go right after it. */
export const PURPOSE_END = END;

/**
 * `roadmap` with the section between `start` and `end` replaced by `section`, or added: after the
 * marker `after` when the roadmap has it, else after the title (or at the top).
 */
export function withMarkedSection(roadmap: string, start: string, end: string, section: string, after?: string): string {
  const at = roadmap.indexOf(start);
  const stop = roadmap.indexOf(end);
  if (at >= 0 && stop > at) return roadmap.slice(0, at) + section + roadmap.slice(stop + end.length);
  const anchor = after ? roadmap.indexOf(after) : -1;
  if (anchor >= 0) return `${roadmap.slice(0, anchor + after!.length)}\n\n${section}${roadmap.slice(anchor + after!.length)}`;
  const lines = roadmap.split("\n");
  const title = lines.findIndex((l) => /^#\s/.test(l));
  // A generated roadmap's first line is its marker comment; the title follows it.
  if (title >= 0 && title < 3) return [...lines.slice(0, title + 1), "", section, ...lines.slice(title + 1)].join("\n");
  return `${section}\n\n${roadmap}`;
}

/** Write the purpose into the roadmap file, making the file if there is none yet. */
export function writePurpose(roadmapFile: string, p: Purpose): void {
  const before = existsSync(roadmapFile) ? readFileSync(roadmapFile, "utf8") : "# Roadmap\n";
  const after = withPurposeSection(before, p);
  if (after !== before) writeFileSync(roadmapFile, after);
}

export type PurposeOutcome = { set: true; purpose: Purpose; message: string } | { set: false; question: number; message: string };

/** Set the purpose: the owner's applies at once (ledger and ROADMAP.md); anyone else's asks the owner. */
export function setPurpose(ledger: Ledger, roadmapFile: string, sentence: string, test: string | undefined, who: Who, why?: string): PurposeOutcome {
  const s = sentence.trim();
  if (!s) throw new Error("The purpose is one sentence: what the project is for, long term.");
  if (!who.owner) {
    const before = getPurpose(ledger);
    const q = ledger.askQuestion({
      agent_id: who.actor,
      kind: "action",
      run: purposeCommand(s, test),
      subject: "purpose",
      text: `${before ? "Change the project's purpose" : "Set the project's purpose"} to "${s}"${test ? ` (test: ${test})` : ""}? Release goals then say how they serve it.`,
      unblocks: "release goals that serve a stated purpose",
      recommend: "run",
      why: why ?? "An agent proposed it; you can change it later.",
    });
    ledger.logEvent("purpose.proposed", { sentence: s, test: test ?? null, question: q.id }, who.actor);
    return { set: false, question: q.id, message: `Only the owner sets the purpose. Asked them (question #${q.id}).` };
  }
  const purpose: Purpose = { sentence: s, test: test?.trim() || null, set_by: who.actor, set_at: new Date().toISOString() };
  const before = getPurpose(ledger);
  ledger.setSetting(KEY, JSON.stringify(purpose));
  ledger.logEvent("purpose.set", { sentence: purpose.sentence, test: purpose.test, before: before ?? null }, who.actor);
  writePurpose(roadmapFile, purpose);
  return { set: true, purpose, message: `${before ? "Changed" : "Set"} the purpose; ${path.basename(roadmapFile)} has it at the top. Commit it.` };
}

// ---- finding a purpose an existing repo already states ----------------------------------------

const firstSentence = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(flat);
  return (m ? m[1]! : flat).slice(0, 300);
};

/** A purpose the text states: a "Purpose" heading's first sentence, or a "Purpose: ..." line. */
export function statedPurpose(text: string): string | undefined {
  const line = /^\s*(?:[-*]\s*)?(?:\*\*|__)?purpose(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.+)$/im.exec(text);
  if (line && line[1]!.trim()) return firstSentence(line[1]!.replace(/^\*\*|\*\*$/g, ""));
  const lines = text.split("\n");
  const h = lines.findIndex((l) => /^#{1,6}\s+(?:the\s+|our\s+)?purpose\b/i.test(l));
  if (h < 0) return undefined;
  const body: string[] = [];
  for (const l of lines.slice(h + 1)) {
    if (/^#{1,6}\s/.test(l)) break;
    if (!l.trim()) {
      if (body.length) break;
      continue;
    }
    if (l.startsWith("<!--")) continue;
    body.push(l);
  }
  return body.length ? firstSentence(body.join(" ")) : undefined;
}

/** Where an existing repo states its purpose: ROADMAP.md, README.md, then docs/ (top two levels). */
export function findPurpose(root: string): { sentence: string; file: string } | undefined {
  const files = ["ROADMAP.md", "README.md", "readme.md"];
  const docs = path.join(root, "docs");
  const list = (dir: string, rel: string) => {
    try {
      return readdirSync(dir).filter((n) => n.endsWith(".md")).sort().map((n) => `${rel}${n}`);
    } catch {
      return [];
    }
  };
  files.push(...list(docs, "docs/"));
  try {
    for (const d of readdirSync(docs).sort()) files.push(...list(path.join(docs, d), `docs/${d}/`));
  } catch {
    // No docs folder.
  }
  for (const file of files) {
    const full = path.join(root, file);
    if (!existsSync(full)) continue;
    const sentence = statedPurpose(readFileSync(full, "utf8"));
    if (sentence) return { sentence, file };
  }
  return undefined;
}

/**
 * Adopt and setup on an existing repo: when it states a purpose and none is set, ask the owner to
 * confirm it (a question with a button). Never set silently. Returns the question, if one was asked.
 */
export function proposeFoundPurpose(ledger: Ledger, root: string, roadmapFile: string): { question: number; sentence: string; file: string } | undefined {
  if (getPurpose(ledger)) return undefined;
  const found = findPurpose(root);
  if (!found) return undefined;
  const r = setPurpose(ledger, roadmapFile, found.sentence, undefined, { owner: false, actor: "adopt" }, `Found in ${found.file}; take it if it still holds.`);
  return r.set ? undefined : { question: r.question, ...found };
}
