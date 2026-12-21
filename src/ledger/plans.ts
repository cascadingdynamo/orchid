import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Task } from "./ledger.js";
import { DONE_WHEN_GUIDE, HIGH_RISK_MEANS, planPath } from "./gates.js";
import { ACCEPTANCE_GUIDE, SPEC_TEMPLATE, type TaskKind } from "./spec.js";
import { doneWhenLines, isDoneWhenHeading } from "./selfcheck.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { roadmapPath } from "../authority/owner-files.js";

/**
 * Draft plans (round 3 report). A roadmap task starts planned and needs a plan file before it
 * is ready, but nothing wrote one, so roadmap work never started. Orchid now drafts the plan
 * from the task's roadmap section when the task is added or promoted, and `orchid next` asks
 * for it to be checked. The draft marker keeps it from passing the plan gate in block mode
 * until someone has read it; warn mode lets it through and logs that.
 */

export const DRAFT_MARKER = "<!-- draft:";
const DRAFT_LINE = `${DRAFT_MARKER} Orchid wrote this from the roadmap. Check each section, set the risk, then delete this line. -->`;

/** The high-risk definition the plan template carries, as a comment under ## Risk. */
const highRiskComment = () => `<!-- ${HIGH_RISK_MEANS} -->`;

/**
 * The template's own comments, exactly as Orchid writes them: the draft line, the high-risk
 * definition and the criteria guides. The plan digest leaves out only these (#286 D3); any other comment is plan text.
 * A function, not a constant: gates.ts and spec.ts import each other's modules.
 */
export function templateComments(): string[] {
  return [DRAFT_LINE, highRiskComment(), DONE_WHEN_GUIDE, ACCEPTANCE_GUIDE];
}

export function isDraft(text: string): boolean {
  return text.includes(DRAFT_MARKER);
}

/**
 * Headings and references compared as plain text: Markdown marks (`code`, *em*, **strong**)
 * and repeated spaces don't count, so a heading with backticks matches its reference typed
 * either way (a large project's setup: "Task 9: Kit look page, then `InlineNumber` upgrade").
 */
export function plainHeading(text: string): string {
  return text.replace(/[`*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Whether plain text `text` names plain reference `ref`. A number at either end of the
 * reference is a whole token, so `#9` is not found in `(#94)` and `#1` not in `#10` (#113).
 */
export function namesRef(text: string, ref: string): boolean {
  const digit = /\d/;
  for (let i = text.indexOf(ref); i >= 0; i = text.indexOf(ref, i + 1)) {
    const before = digit.test(ref[0]!) && digit.test(text[i - 1] ?? "");
    const after = digit.test(ref[ref.length - 1]!) && digit.test(text[i + ref.length] ?? "");
    if (!before && !after) return true;
  }
  return false;
}

/** The text under the roadmap heading that names `ref`, up to the next heading of the same or a higher level. */
export function roadmapSection(roadmap: string, ref: string): string | undefined {
  const lines = roadmap.split(LINE_BREAK);
  const want = plainHeading(ref);
  if (!want) return undefined;
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && namesRef(plainHeading(l), want));
  if (start < 0) return undefined;
  const level = /^(#+)/.exec(lines[start]!)![1]!.length;
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const h = /^(#+)\s/.exec(l);
    if (h && h[1]!.length <= level) break;
    body.push(l);
  }
  const text = body.join("\n").trim();
  return text || undefined;
}

/** Lines of the section that read like a done criterion or a test, for the test plan. */
function testHints(section: string): string[] {
  return section
    .split(LINE_BREAK)
    .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
    .filter((l) => /\b(done when|done criterion|done:|tests?\b|verified|passes)\b/i.test(l))
    .slice(0, 5);
}

/** Paths the section mentions in backticks, for the files list. */
function pathHints(section: string): string[] {
  return [...new Set([...section.matchAll(/`([\w./-]+\/[\w./-]*|[\w-]+\.[a-z]{1,5})`/g)].map((m) => m[1]!))].slice(0, 10);
}

/** A path in plan prose: one with a folder, or a file name whose last dot starts its extension (`vitest.config.ts`). */
const PATH_TOKEN = /[\w.@-]+(?:\/[\w.@*-]*)+|[\w-]+(?:\.[\w-]+)*\.[A-Za-z0-9]{1,5}\b/g;

/** The text of a plan's `## Files` section, if it has one. */
export const filesSection = (plan: string): string | undefined => /^#{1,3}\s+files\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/im.exec(plan)?.[1];

/**
 * The paths a plan's `## Files` section names, wherever they sit in a line: annotated
 * (`- src/a.ts (why)`), several on one line, or backticked, which is taken whole as written
 * when it reads as a file (`Makefile`, not `spawn`). The one reader of a plan's Files (#317 class 5): streams, the spec gate and a
 * task's reach all read Files through it.
 */
export function filesInPlan(plan: string): string[] {
  const section = filesSection(plan);
  if (section === undefined) return [];
  // A backticked name counts whole when it reads as a file: a folder, a dot, or a capital (`Makefile`), not `spawn`.
  const ticked = [...section.matchAll(/`([^`\s]+)`/g)].map((t) => t[1]!).filter((t) => /[/.]|^[A-Z]/.test(t));
  const rest = section.replace(/`[^`\s]+`/g, " ");
  return [...new Set([...ticked, ...[...rest.matchAll(PATH_TOKEN)].map((x) => x[0])].map((p) => p.replace(/^\.\//, "")))];
}

/** What a task touches: its stream's paths and the files its plan names. */
export function taskFiles(orchidDir: string, root: string, task: Task, owned: string[] = []): string[] {
  const plan = path.resolve(root, task.plan_path ?? planPath(orchidDir, task.id));
  return [...owned, ...(existsSync(plan) ? filesInPlan(readText(plan)) : [])];
}

export function draftPlanText(task: Task, roadmap?: string, kind: TaskKind = "normal"): string {
  const section = task.roadmap_ref && roadmap ? roadmapSection(roadmap, task.roadmap_ref) : undefined;
  const tests = section ? testHints(section) : [];
  const files = section ? pathHints(section) : [];
  return [
    DRAFT_LINE,
    `# ${task.id}: ${task.title}`,
    "",
    "## Scope",
    section ? `From the roadmap (${task.roadmap_ref}):\n\n${section}` : `${task.title}${task.roadmap_ref ? `\n\n(Roadmap: ${task.roadmap_ref}; no matching heading was found.)` : ""}`,
    "",
    "## Done when",
    DONE_WHEN_GUIDE,
    ...doneWhenLines(section).map((line) => `- ${line}`),
    "",
    "## Risk",
    "medium. This is Orchid's guess: change it if the task is riskier or safer, and say why.",
    highRiskComment(),
    "",
    "## Test plan",
    ...(tests.length ? tests.map((t) => `- ${t}`) : []),
    `- Run with \`orchid run test --task ${task.id} -- <test command>\`.`,
    "",
    "## Files",
    files.length ? files.map((f) => `- ${f}`).join("\n") : "- To be named while checking this plan.",
    "",
    ...(kind === "feature" || kind === "foundation" ? [SPEC_TEMPLATE, ...(kind === "foundation" ? ["## Unblocks", "The features or tasks this makes easier, and how.", ""] : [])] : []),
  ].join("\n");
}

/** Write a draft plan for the task unless it has a plan already. Returns the path and whether it wrote one. */
export function draftPlan(orchidDir: string, root: string, roadmapFile: string, task: Task, kind: TaskKind = "normal"): { path: string; created: boolean } {
  const file = planPath(orchidDir, task.id);
  if (existsSync(file)) return { path: file, created: false };
  let roadmap: string | undefined;
  try {
    roadmap = readText(roadmapPath(root, { roadmap: roadmapFile }));
  } catch {
    roadmap = undefined;
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, draftPlanText(task, roadmap, kind));
    return { path: file, created: true };
  } catch {
    return { path: file, created: false };
  }
}

/** Each phase or task, with just its own text. Moving a child must not change its parent's criteria. */
export function roadmapSections(roadmap: string): { heading: string; body: string; leaf: boolean }[] {
  const lines = roadmap.split(LINE_BREAK);
  // A Done when subheading belongs to the task above it. It is never a separate task to add.
  const heads = lines.map((l, i) => ({ i, m: /^(#{2,6})\s+(.+?)\s*#*\s*$/.exec(l) })).filter((h) => h.m && !isDoneWhenHeading(h.m[2]!));
  return heads.map((h, k) => {
    const level = h.m![1]!.length;
    const next = heads[k + 1];
    const end = next ? next.i : lines.length;
    const leaf = !next || next.m![1]!.length <= level;
    return { heading: h.m![2]!, body: lines.slice(h.i + 1, end).join("\n").trim(), leaf };
  });
}

/** Headings of level 2 or deeper with no deeper heading under them: the roadmap's units of work. */
export function roadmapLeaves(roadmap: string): { heading: string; body: string }[] {
  return roadmapSections(roadmap).filter((s) => s.leaf).map(({ heading, body }) => ({ heading, body }));
}

const DONE_MARK = /(✅|\[x\]|\(done\)|^status:\s*done\b|^done\.?$)/im;

/**
 * Roadmap sections that no task refers to and that are not marked done. A fresh ledger with a
 * roadmap is not "done"; it has not been read yet (round 3: `next` said "the roadmap may be done").
 */
export function roadmapGaps(roadmap: string, tasks: Pick<Task, "roadmap_ref" | "title">[], taskHeading?: string): string[] {
  // A plan-shaped roadmap has prose sections too ("How this plan runs"); taskHeading picks the work units.
  const only = taskHeading ? new RegExp(taskHeading, "i") : undefined;
  const refs = tasks.map((t) => plainHeading(t.roadmap_ref ?? "")).filter(Boolean);
  const norm = plainHeading;
  return roadmapLeaves(roadmap)
    .filter((s) => !only || only.test(s.heading))
    .filter((s) => !DONE_MARK.test(s.heading) && !DONE_MARK.test(s.body.split(LINE_BREAK)[0] ?? ""))
    .filter((s) => {
      const h = norm(s.heading);
      return !refs.some((r) => namesRef(h, r) || namesRef(r, h));
    })
    .map((s) => s.heading);
}

/** The phase a roadmap reference belongs to: the level-2 heading above (or at) the heading naming it. */
export function roadmapPhase(roadmap: string, ref: string): string | undefined {
  const want = plainHeading(ref);
  if (!want) return undefined;
  const lines = roadmap.split(LINE_BREAK);
  let phase: string | undefined;
  for (const l of lines) {
    const h = /^(#{2,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (!h) continue;
    if (h[1]!.length === 2) phase = h[2]!;
    if (namesRef(plainHeading(h[2]!), want)) return phase;
  }
  return undefined;
}

/** A generated ROADMAP.md (from `orchid roadmap render`) is a view; it is never read for gaps. */
export const GENERATED_ROADMAP = "<!-- orchid: generated roadmap";
