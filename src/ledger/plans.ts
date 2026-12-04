import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Task } from "./ledger.js";
import { planPath } from "./gates.js";

/**
 * Draft plans (round 3 report). A roadmap task starts planned and needs a plan file before it
 * is ready, but nothing wrote one, so roadmap work never started. Orchid now drafts the plan
 * from the task's roadmap section when the task is added or promoted, and `orchid next` asks
 * for it to be checked. The draft marker keeps it from passing the plan gate in block mode
 * until someone has read it; warn mode lets it through and logs that.
 */

export const DRAFT_MARKER = "<!-- draft:";
const DRAFT_LINE = `${DRAFT_MARKER} Orchid wrote this from the roadmap. Check each section, set the risk, then delete this line. -->`;

export function isDraft(text: string): boolean {
  return text.includes(DRAFT_MARKER);
}

/** The text under the roadmap heading that names `ref`, up to the next heading of the same or a higher level. */
export function roadmapSection(roadmap: string, ref: string): string | undefined {
  const lines = roadmap.split(/\r?\n/);
  const want = ref.trim().toLowerCase();
  if (!want) return undefined;
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.toLowerCase().includes(want));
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
    .split("\n")
    .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
    .filter((l) => /\b(done when|done criterion|done:|tests?\b|verified|passes)\b/i.test(l))
    .slice(0, 5);
}

/** Paths the section mentions in backticks, for the files list. */
function pathHints(section: string): string[] {
  return [...new Set([...section.matchAll(/`([\w./-]+\/[\w./-]*|[\w-]+\.[a-z]{1,5})`/g)].map((m) => m[1]!))].slice(0, 10);
}

export function draftPlanText(task: Task, roadmap?: string): string {
  const section = task.roadmap_ref && roadmap ? roadmapSection(roadmap, task.roadmap_ref) : undefined;
  const tests = section ? testHints(section) : [];
  const files = section ? pathHints(section) : [];
  return [
    DRAFT_LINE,
    `# ${task.id}: ${task.title}`,
    "",
    "## Scope",
    section ? `From the roadmap (${task.roadmap_ref}):\n\n${section}` : `${task.title}.${task.roadmap_ref ? ` (Roadmap: ${task.roadmap_ref}; no matching heading was found.)` : ""}`,
    "",
    "## Risk",
    "medium. This is Orchid's guess: change it if the task is riskier or safer, and say why.",
    "",
    "## Test plan",
    ...(tests.length ? tests.map((t) => `- ${t}`) : []),
    `- Run with \`orchid run test --task ${task.id} -- <test command>\`.`,
    "",
    "## Files",
    files.length ? files.map((f) => `- ${f}`).join("\n") : "- To be named while checking this plan.",
    "",
  ].join("\n");
}

/** Write a draft plan for the task unless it has a plan already. Returns the path and whether it wrote one. */
export function draftPlan(orchidDir: string, root: string, roadmapFile: string, task: Task): { path: string; created: boolean } {
  const file = planPath(orchidDir, task.id);
  if (existsSync(file)) return { path: file, created: false };
  let roadmap: string | undefined;
  try {
    roadmap = readFileSync(path.resolve(root, roadmapFile), "utf8");
  } catch {
    roadmap = undefined;
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, draftPlanText(task, roadmap));
    return { path: file, created: true };
  } catch {
    return { path: file, created: false };
  }
}
