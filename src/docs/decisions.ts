import { consumeAnswer, isYes } from "../ledger/answers.js";
import "../config.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { moveToArchive } from "../archive/archive.js";
import type { Ledger } from "../ledger/ledger.js";
import type { DocFinding, DocsConfig } from "./docs.js";
import { docDescription, docTags, frontmatter, slugify } from "./lean.js";

/**
 * Decisions as data (Marc, 2026-12-05: merge duplicate decisions and find conflicts in code).
 * Each decision's frontmatter carries `topic`, `status` (active or superseded) and, where it
 * replaces others, `supersedes`. Code finds the candidates, with no AI call: two active decisions
 * on one topic are always flagged, and text similarity suggests likely duplicates. An agent reads
 * only that pair and records its judgment; a merge is a new decision that supersedes the old ones,
 * which move to the archive once the owner approves. Nothing is deleted.
 */

export interface Decision {
  file: string;
  name: string;
  title: string;
  description?: string;
  topic?: string;
  status: string;
  areas: string[];
  supersedes: string[];
  /** Decisions this one was judged distinct from (`distinct-from:`), so the pair stops flagging. */
  distinctFrom: string[];
  body: string;
}

const list = (v: string | undefined) => (v ?? "").replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/\.md$/, "")).filter(Boolean);

export function readDecisions(root: string, config: DocsConfig): Decision[] {
  // The folder itself, not git's list: a decision is one as soon as it is written.
  const dir = path.join(root, config.decisions);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .map((f) => `${config.decisions}/${f}`)
    .sort()
    .map((file) => {
      const text = readFileSync(path.join(root, file), "utf8");
      const fm = frontmatter(text);
      const title = (/^#\s+(.+)$/m.exec(text)?.[1] ?? path.basename(file, ".md")).replace(/^\d{4}-\d{2}-\d{2}:\s*/, "");
      return {
        file,
        name: path.basename(file, ".md"),
        title,
        description: docDescription(text),
        topic: fm.fields.topic,
        status: fm.fields.status ?? "active",
        areas: docTags(text),
        supersedes: list(fm.fields.supersedes),
        distinctFrom: list(fm.fields["distinct-from"]),
        body: text.split("\n").slice(fm.bodyLine).join("\n"),
      };
    });
}

export const activeDecisions = (root: string, config: DocsConfig) => readDecisions(root, config).filter((d) => d.status === "active");

const STOP = new Set("a an the and or of to in on for with by is are be it its this that as at from not no but so we our orchid when what which who how all any each one two pr part".split(" "));

export function tokens(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const w of text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ")) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue;
    const stem = w.replace(/(ing|ed|es|s)$/, "");
    out.set(stem, (out.get(stem) ?? 0) + 1);
  }
  return out;
}

export function cosine(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [k, v] of a) {
    na += v * v;
    const o = b.get(k);
    if (o) dot += v * o;
  }
  for (const v of b.values()) nb += v * v;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Title and description weigh more than the body: they say what was decided. */
const vector = (d: Pick<Decision, "title" | "description" | "body">) => tokens(`${d.title} ${d.title} ${d.description ?? ""} ${d.description ?? ""} ${d.body.slice(0, 3000)}`);

export interface DecisionPair {
  a: string;
  b: string;
  why: "same-topic" | "similar";
  score: number;
}

/** Pairs to look at: active decisions on one topic (always), and textually similar ones. */
export function decisionPairs(decisions: Decision[], threshold = 0.55): DecisionPair[] {
  const active = decisions.filter((d) => d.status === "active");
  const vecs = new Map(active.map((d) => [d.name, vector(d)]));
  const out: DecisionPair[] = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]!;
      const b = active[j]!;
      if (a.distinctFrom.includes(b.name) || b.distinctFrom.includes(a.name)) continue;
      const score = cosine(vecs.get(a.name)!, vecs.get(b.name)!);
      if (a.topic && a.topic === b.topic) out.push({ a: a.name, b: b.name, why: "same-topic", score });
      else if (score >= threshold) out.push({ a: a.name, b: b.name, why: "similar", score });
    }
  }
  return out.sort((x, y) => (x.why === y.why ? y.score - x.score : x.why === "same-topic" ? -1 : 1));
}

/** Existing active decisions a new one would duplicate or contradict: same topic, or close text. */
export function similarTo(decisions: Decision[], draft: { title: string; description?: string; body?: string; topic?: string }, threshold = 0.45): { decision: Decision; why: "same-topic" | "similar"; score: number }[] {
  const v = vector({ title: draft.title, description: draft.description, body: draft.body ?? "" });
  return decisions
    .filter((d) => d.status === "active")
    .map((d) => ({ decision: d, score: cosine(v, vector(d)), why: (draft.topic && d.topic === draft.topic ? "same-topic" : "similar") as "same-topic" | "similar" }))
    .filter((x) => x.why === "same-topic" || x.score >= threshold)
    .sort((x, y) => y.score - x.score)
    .slice(0, 5);
}

/** Doc check findings: frontmatter the data needs, broken supersedes, and same-topic active pairs. */
export function checkDecisions(root: string, config: DocsConfig): DocFinding[] {
  if (!existsSync(path.join(root, config.decisions))) return [];
  const all = readDecisions(root, config);
  const names = new Set(all.map((d) => d.name));
  const out: DocFinding[] = [];
  for (const d of all) {
    if (!d.topic) out.push({ check: "structure", file: d.file, message: "no `topic:` in its frontmatter. Name what it decides about (a few words shared by decisions on the same question), so duplicates and conflicts can be found." });
    if (!["active", "superseded"].includes(d.status)) out.push({ check: "structure", file: d.file, message: `status "${d.status}" is not active or superseded.` });
    // `supersedes` names decisions that moved to the archive, so only `distinct-from` must resolve.
    for (const s of d.distinctFrom) if (!names.has(s)) out.push({ check: "reference", file: d.file, message: `distinct-from names ${s}, which is not a decision here.` });
  }
  for (const p of decisionPairs(all).filter((x) => x.why === "same-topic")) {
    const a = all.find((d) => d.name === p.a)!;
    out.push({
      check: "structure",
      file: a.file,
      message: `${p.a} and ${p.b} are both active decisions on "${a.topic}". Check the pair (orchid decisions pair ${p.a} ${p.b}): merge them, supersede one, or mark them distinct.`,
    });
  }
  return out;
}

/** Set frontmatter fields on a decision file, keeping the rest. */
export function setFields(file: string, fields: Record<string, string | undefined>): void {
  const text = readFileSync(file, "utf8");
  const fm = frontmatter(text);
  const lines = text.split("\n");
  const head = fm.bodyLine ? lines.slice(1, fm.bodyLine - 1) : [];
  const body = lines.slice(fm.bodyLine);
  for (const [k, v] of Object.entries(fields)) {
    const i = head.findIndex((l) => l.startsWith(`${k}:`));
    if (v === undefined) {
      if (i >= 0) head.splice(i, 1);
    } else if (i >= 0) head[i] = `${k}: ${v}`;
    else head.push(`${k}: ${v}`);
  }
  writeFileSync(file, ["---", ...head, "---", ...body].join("\n"));
}

/** Record that two decisions were checked and are distinct (on the newer one), so they stop flagging. */
export function markDistinct(root: string, config: DocsConfig, a: string, b: string): void {
  const [older, newer] = [a, b].sort();
  const file = path.join(root, config.decisions, `${newer}.md`);
  const d = readDecisions(root, config).find((x) => x.name === newer);
  if (!d) throw new Error(`No decision ${newer}.`);
  setFields(file, { "distinct-from": [...new Set([...d.distinctFrom, older!])].join(", ") });
}

// ---- merges ------------------------------------------------------------------

export const MERGE_DRAFTS = ".orchid/decisions/drafts";

export interface MergeRequest {
  id: string;
  draft: string;
  supersedes: string[];
  by: string;
  question: number;
  status: "asked" | "merged" | "refused";
  file?: string;
}

const mergeKey = (id: string) => `decision.merge:${id}`;

/** Ask the owner to replace `supersedes` with the drafted decision. Nothing changes until yes. */
export function requestMerge(ledger: Ledger, root: string, config: DocsConfig, input: { draft: string; supersedes: string[]; by: string }): MergeRequest {
  const all = readDecisions(root, config);
  for (const s of input.supersedes) if (!all.some((d) => d.name === s && d.status === "active")) throw new Error(`${s} is not an active decision.`);
  if (input.supersedes.length < 1) throw new Error("Name the decisions the draft replaces.");
  const draftPath = path.resolve(root, input.draft);
  if (!existsSync(draftPath)) throw new Error(`No draft at ${input.draft}. Write the merged decision there first (frontmatter description, topic; then # Title and the body).`);
  const text = readFileSync(draftPath, "utf8");
  const fm = frontmatter(text).fields;
  if (!fm.description || !fm.topic) throw new Error("The draft needs frontmatter `description:` and `topic:`.");
  const title = /^#\s+(.+)$/m.exec(text)?.[1] ?? "merged decision";
  const id = slugify(title).slice(0, 40) || `m${Date.now().toString(36)}`;
  const q = ledger.askQuestion({
    agent_id: `decision-merge:${id}`,
    kind: "confirm",
    text: `Replace ${input.supersedes.length} decision(s) (${input.supersedes.join(", ")}) with one: "${title}"? It says: ${fm.description}\nThe old ones are marked superseded and moved to the archive, not deleted.`,
    recommend: "approve",
    why: "One record per topic is easier to find, and the old ones stay in the archive.",
  });
  const r: MergeRequest = { id, draft: path.relative(root, draftPath).split(path.sep).join("/"), supersedes: input.supersedes, by: input.by, question: q.id, status: "asked" };
  ledger.setSetting(mergeKey(id), JSON.stringify(r));
  ledger.logEvent("decision.merge_requested", { ...r }, input.by);
  return r;
}

/** Carry out approved merges: write the new decision, mark the old ones superseded and archive them. */
export function applyMerges(ledger: Ledger, root: string, config: DocsConfig, now = new Date(), by?: string): MergeRequest[] {
  const out: MergeRequest[] = [];
  for (const q of ledger.listQuestions()) {
    if (!q.agent_id?.startsWith("decision-merge:") || q.status === "open") continue;
    const raw = ledger.getSetting(mergeKey(q.agent_id.slice("decision-merge:".length)));
    const r = raw ? (JSON.parse(raw) as MergeRequest) : undefined;
    if (!r || r.status !== "asked" || r.question !== q.id) continue;
    consumeAnswer(ledger, q);
    if (!isYes(q)) {
      ledger.setSetting(mergeKey(r.id), JSON.stringify({ ...r, status: "refused" }));
      continue;
    }
    const text = readFileSync(path.join(root, r.draft), "utf8");
    const title = (/^#\s+(.+)$/m.exec(text)?.[1] ?? r.id).replace(/^\d{4}-\d{2}-\d{2}:\s*/, "");
    const date = now.toISOString().slice(0, 10);
    let rel = `${config.decisions}/${date}-${slugify(title)}.md`;
    for (let n = 2; existsSync(path.join(root, rel)); n++) rel = `${config.decisions}/${date}-${slugify(title)}-${n}.md`;
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
    const name = path.basename(rel, ".md");
    setFields(path.join(root, rel), { status: "active", supersedes: r.supersedes.join(", ") });
    for (const s of r.supersedes) setFields(path.join(root, config.decisions, `${s}.md`), { status: "superseded", "superseded-by": name });
    moveToArchive(root, r.supersedes.map((s) => `${config.decisions}/${s}.md`), { reason: `superseded by ${rel}`, by: r.by }, now);
    moveToArchive(root, [r.draft], { reason: `the draft that became ${rel}`, by: r.by }, now);
    const next = { ...r, status: "merged" as const, file: rel };
    ledger.setSetting(mergeKey(r.id), JSON.stringify(next));
    ledger.logEvent("decision.merged", { file: rel, supersedes: r.supersedes, approved: { question: q.id, at: q.answered_at } }, by);
    out.push(next);
  }
  return out;
}

/** A first `topic:` and `status:` for decisions written before they existed: the title's main words. */
export function backfillTopics(root: string, config: DocsConfig): string[] {
  const changed: string[] = [];
  for (const d of readDecisions(root, config)) {
    if (d.topic && frontmatter(readFileSync(path.join(root, d.file), "utf8")).fields.status) continue;
    const topic = d.topic ?? (d.title.toLowerCase().replace(/\(.*?\)|\bpr \d+\b|\bpart \d+\b/g, "").replace(/[^a-z0-9 -]+/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w)).slice(0, 5).join(" ") || d.name);
    const file = path.join(root, d.file);
    if (!frontmatter(readFileSync(file, "utf8")).bodyLine) writeFileSync(file, `---\n---\n${readFileSync(file, "utf8")}`);
    setFields(file, { topic, status: d.status });
    changed.push(d.file);
  }
  return changed;
}
