import { checkDecisions } from "./decisions.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownsPath } from "../streams/next.js";
import { docFiles, type DocFinding, type DocsConfig } from "./docs.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * Lean doc retrieval (Marc, 2026-12-05: lifecycle files must not become context dumps). An
 * agent should find the part it needs without loading whole explainers:
 *
 * - Every doc carries a one-line description (frontmatter `description:`, or an
 *   `<!-- orchid:description ... -->` line where frontmatter would show on GitHub), so the
 *   generated index lets a reader choose without opening files.
 * - `orchid docs find <topic>` returns only the matching sections, with their line ranges.
 * - Docs and decision notes tagged `areas:` are offered, as one line each, to a worker that
 *   edits code in that area; nothing else is injected.
 * - One decision per file, so a decision is fetched alone.
 * - Structure over limits: a long section without subheadings is flagged, not a long file.
 */

export interface Frontmatter {
  fields: Record<string, string>;
  /** The 0-based line where the body starts. */
  bodyLine: number;
}

export function frontmatter(text: string): Frontmatter {
  const lines = text.split(LINE_BREAK);
  if (lines[0] !== "---") return { fields: {}, bodyLine: 0 };
  const end = lines.indexOf("---", 1);
  if (end < 0) return { fields: {}, bodyLine: 0 };
  const fields: Record<string, string> = {};
  for (const l of lines.slice(1, end)) {
    const m = /^([\w-]+):\s*(.*)$/.exec(l);
    if (m) fields[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, "");
  }
  return { fields, bodyLine: end + 1 };
}

const DESCRIPTION_COMMENT = /<!--\s*orchid:description\s+(.+?)\s*-->/;
const AREAS_COMMENT = /<!--\s*orchid:areas\s+(.+?)\s*-->/;

export function docDescription(text: string): string | undefined {
  return frontmatter(text).fields.description || DESCRIPTION_COMMENT.exec(text)?.[1] || undefined;
}

/** The areas a doc is tagged for: `areas: release, setup` (or `[release, setup]`, or `all`). */
export function docTags(text: string): string[] {
  const raw = frontmatter(text).fields.areas ?? AREAS_COMMENT.exec(text)?.[1] ?? "";
  return raw
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

export interface Section {
  heading: string;
  level: number;
  /** 1-based, inclusive. */
  start: number;
  end: number;
  /** Lines before the first subheading. */
  ownLines: number;
}

/** Headings and their line ranges (fenced code is not a heading). Text before the first heading is "(top)". */
export function sections(text: string): Section[] {
  const lines = text.split(LINE_BREAK);
  const fm = frontmatter(text).bodyLine;
  const heads: { heading: string; level: number; line: number }[] = [];
  let fenced = false;
  lines.forEach((l, i) => {
    if (i < fm) return;
    if (/^\s*(```|~~~)/.test(l)) fenced = !fenced;
    const m = !fenced && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) heads.push({ heading: m[2]!, level: m[1]!.length, line: i + 1 });
  });
  const total = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  const out: Section[] = [];
  if (!heads.length || heads[0]!.line > fm + 1) {
    const end = (heads[0]?.line ?? total + 1) - 1;
    if (end > fm) out.push({ heading: "(top)", level: 0, start: fm + 1, end, ownLines: end - fm });
  }
  heads.forEach((h, i) => {
    const next = heads.slice(i + 1).find((x) => x.level <= h.level);
    const end = (next?.line ?? total + 1) - 1;
    const sub = heads[i + 1];
    const ownEnd = (sub && sub.line <= end ? sub.line : end + 1) - 1;
    out.push({ heading: h.heading, level: h.level, start: h.line, end, ownLines: ownEnd - h.line });
  });
  return out;
}

const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9][a-z0-9-]*/g) ?? [];
const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "it", "how", "what", "do", "does", "i", "with"]);

export interface FoundSection {
  file: string;
  heading: string;
  start: number;
  end: number;
  score: number;
  text: string;
}

/**
 * Sections that match a topic, best first. Words in the heading count most, then the doc's
 * description, then the section's own text. Only the section is returned, never the file.
 */
export function findSections(root: string, config: DocsConfig, topic: string, max = 3): FoundSection[] {
  const want = words(topic).filter((w) => !STOP.has(w));
  if (!want.length) return [];
  const out: FoundSection[] = [];
  for (const file of docFiles(root, [...config.scan, `${config.decisions}/**/*.md`])) {
    const text = readText(path.join(root, file));
    const lines = text.split(LINE_BREAK);
    const desc = words(docDescription(text) ?? "");
    const all = sections(text);
    for (const s of all) {
      // A subsection carries its parents' headings: "Presets" under "Versions and releases".
      const parents = all.filter((p) => p !== s && p.level < s.level && p.level > 0 && p.start <= s.start && p.end >= s.end);
      const heading = [...parents.flatMap((p) => words(p.heading)), ...words(s.heading)];
      const body = lines.slice(s.start - 1, s.end).join("\n");
      const bodyWords = words(body);
      let score = 0;
      for (const w of want) {
        const prefix = (x: string) => x === w || (w.length > 3 && x.startsWith(w));
        if (heading.some(prefix)) score += 5;
        if (desc.some(prefix)) score += 1;
        score += Math.min(3, bodyWords.filter(prefix).length) * 0.5;
      }
      // Every word should be somewhere; a section matching one word of three is weak.
      const covered = want.filter((w) => [...heading, ...bodyWords].some((x) => x === w || (w.length > 3 && x.startsWith(w)))).length;
      score *= covered / want.length;
      // Prefer the tightest section: a whole-file heading loses to the subsection it holds.
      score -= Math.min(3, (s.end - s.start) / 40);
      if (score > 0.5) out.push({ file, heading: s.heading, start: s.start, end: s.end, score, text: body });
    }
  }
  out.sort((a, b) => b.score - a.score || a.end - a.start - (b.end - b.start));
  // Drop a section that contains a better match already listed.
  const kept: FoundSection[] = [];
  for (const s of out) {
    if (kept.some((k) => k.file === s.file && k.start <= s.start && k.end >= s.end)) continue;
    if (kept.some((k) => k.file === s.file && s.start <= k.start && s.end >= k.end)) continue;
    kept.push(s);
    if (kept.length >= max) break;
  }
  return kept;
}

/** Structure findings: missing descriptions, long flat sections, several decisions in one file. */
export function checkStructure(root: string, config: DocsConfig): DocFinding[] {
  const out: DocFinding[] = [];
  for (const file of docFiles(root, config.scan)) {
    const text = readText(path.join(root, file));
    const generated = file.startsWith("docs/generated/");
    if (!generated && ownsPath(config.describe, file) && !docDescription(text)) {
      out.push({ check: "structure", file, message: 'no one-line description. Add frontmatter `description: ...` (or `<!-- orchid:description ... -->`), so the index and `orchid docs find` can choose it without opening it.' });
    }
    if (!ownsPath(config.history, file) || file.startsWith(`${config.decisions}/`)) {
      // Generated lists are rebuilt by code, so they don't count toward a section's length.
      const generated: [number, number][] = [];
      let open: number | undefined;
      text.split(LINE_BREAK).forEach((l, i) => {
        if (/^<!--\s*orchid:generated\s+[\w-]+\s*-->\s*$/.test(l)) open = i + 1;
        else if (/^<!--\s*\/orchid:generated\s*-->\s*$/.test(l) && open !== undefined) (generated.push([open, i + 1]), (open = undefined));
      });
      for (const s of sections(text)) {
        const own = s.ownLines - generated.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, s.start + s.ownLines) - Math.max(a, s.start) + 1), 0);
        if (own > config.sectionLines) {
          out.push({ check: "structure", advice: true, file, line: s.start, message: `the section "${s.heading}" runs ${own} lines with no subheading. Split it under subheadings so a reader can fetch only the part it needs.` });
        }
      }
    }
    const dated = text.split(LINE_BREAK).filter((l) => /^#{1,3}\s+\d{4}-\d{2}-\d{2}\b/.test(l));
    if (dated.length > 1 && (file.startsWith(`${config.decisions}/`) || /(^|\/)decisions\.md$/.test(file))) {
      out.push({ check: "structure", file, message: `${dated.length} decisions in one file. Keep one decision per file in ${config.decisions}/, so each is read alone (\`orchid adr add\` writes them that way).` });
    }
  }
  out.push(...checkDecisions(root, config));
  return out;
}

/** The doc index: one line per doc with its description. */
export function docIndex(root: string, config: DocsConfig, glob = "docs/**/*.md"): string {
  return docFiles(root, [glob])
    .filter((f) => !f.startsWith(`${config.decisions}/`) && !ownsPath(config.hubs, f))
    .map((f) => {
      const d = docDescription(readText(path.join(root, f)));
      return `- [${f.replace(/^docs\//, "")}](${f.replace(/^docs\//, "")})${d ? `: ${d}` : ""}`;
    })
    .join("\n");
}

export interface DecisionNote {
  file: string;
  date: string;
  title: string;
  description?: string;
  areas: string[];
}

export function decisionNotes(root: string, config: DocsConfig): DecisionNote[] {
  return docFiles(root, [`${config.decisions}/*.md`])
    .filter((f) => !/\/README\.md$/.test(f))
    .map((file) => {
      const text = readText(path.join(root, file));
      const fm = frontmatter(text).fields;
      const h = /^#\s+(.+)$/m.exec(text)?.[1] ?? path.basename(file, ".md");
      const date = fm.date ?? /^(\d{4}-\d{2}-\d{2})/.exec(path.basename(file))?.[1] ?? "";
      return { file, date, title: fm.title ?? h.replace(/^\d{4}-\d{2}-\d{2}:\s*/, ""), description: docDescription(text), areas: docTags(text) };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.file.localeCompare(b.file));
}

/** The decision index (`orchid decisions list`): read from the files each time, never committed (#329). */
export function decisionIndex(root: string, config: DocsConfig): string {
  return decisionNotes(root, config)
    .map((d) => `- ${d.date} [${d.title}](${path.posix.basename(d.file)})${d.description ? `: ${d.description}` : ""}${d.areas.length ? ` (${d.areas.join(", ")})` : ""}`)
    .join("\n");
}

/** Docs and decisions tagged for an area (or `all`), as one line each: path and description. */
export function areaGuidance(root: string, config: DocsConfig, areas: string[]): { file: string; description: string }[] {
  if (!areas.length) return [];
  const out: { file: string; description: string }[] = [];
  for (const file of docFiles(root, [...config.scan, `${config.decisions}/*.md`])) {
    const text = readText(path.join(root, file));
    const tags = docTags(text);
    if (!tags.length || !tags.some((t) => t === "all" || areas.includes(t))) continue;
    out.push({ file, description: docDescription(text) ?? "(no description)" });
  }
  return out;
}

export const slugify = (title: string) =>
  title
    .toLowerCase()
    .replace(/[`'"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);

/** A decision's topic as compared: lower case, words only. Defaults to the title. */
export const decisionTopic = (title: string, topic?: string) =>
  (topic ?? title)
    .toLowerCase()
    .replace(/[^a-z0-9 -]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Write a new decision note, one decision per file. Returns its path relative to root. */
export function writeDecision(root: string, config: DocsConfig, note: { title: string; description: string; body: string; areas?: string[]; date?: string; topic?: string; supersedes?: string[] }): string {
  const date = note.date ?? new Date().toISOString().slice(0, 10);
  const dir = path.join(root, config.decisions);
  mkdirSync(dir, { recursive: true });
  let rel = `${config.decisions}/${date}-${slugify(note.title)}.md`;
  for (let n = 2; existsSync(path.join(root, rel)); n++) rel = `${config.decisions}/${date}-${slugify(note.title)}-${n}.md`;
  const topic = decisionTopic(note.title, note.topic);
  const fm = ["---", `description: ${note.description.replace(/\n/g, " ")}`, `topic: ${topic}`, "status: active", ...(note.supersedes?.length ? [`supersedes: ${note.supersedes.join(", ")}`] : []), ...(note.areas?.length ? [`areas: ${note.areas.join(", ")}`] : []), "---", ""];
  writeFileSync(path.join(root, rel), `${fm.join("\n")}# ${date}: ${note.title}\n\n${note.body.trim()}\n`);
  return rel;
}

/** A whole-file read of a long doc: its sections, so the reader can fetch only what it needs. */
export function readAdvice(root: string, config: DocsConfig, file: string): { lines: number; map: string } | undefined {
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
  if (rel.startsWith("../") || !rel.endsWith(".md") || !ownsPath([...config.scan, `${config.decisions}/**/*.md`], rel)) return undefined;
  const full = path.join(root, rel);
  if (!existsSync(full)) return undefined;
  const text = readText(full);
  const count = text.split(LINE_BREAK).length;
  if (count <= config.readLines) return undefined;
  const desc = docDescription(text);
  const map = sections(text)
    .filter((s) => s.level <= 3)
    .slice(0, 40)
    .map((s) => `${"  ".repeat(Math.max(0, s.level - 1))}- ${s.heading} (lines ${s.start}-${s.end})`)
    .join("\n");
  return { lines: count, map: `${rel}${desc ? `: ${desc}` : ""}\n${map}` };
}
