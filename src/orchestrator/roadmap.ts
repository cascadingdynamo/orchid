import type { Ledger } from "../ledger/ledger.js";
import { GENERATED_ROADMAP, plainHeading, roadmapSections } from "../ledger/plans.js";
import { doneWhenSection } from "../ledger/selfcheck.js";
import type { ReleaseConfig } from "../release/config.js";
import { releaseScope, rememberRequired, type Commitment } from "../release/scope.js";
import { LINE_BREAK } from "../text/lines.js";

interface Section {
  heading: string;
  criteria: string[];
}

interface Plan {
  sections?: Section[];
  scope: Commitment[];
}

const KEY = "roadmap.lastPlan";

function sections(text: string): Section[] {
  const out = roadmapSections(text).map(({ heading, body }) => {
    // An unread paragraph or a second sentence in an inline criterion still matters when edited.
    const parsed = doneWhenSection(body);
    const extra = body.split(LINE_BREAK).filter((l) => parsed.unread || /\bdone when\b.*[.!?]\s+\S/i.test(l));
    const criteria = [...parsed.lines, ...extra].map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean).sort();
    return { heading, criteria };
  });
  return out.sort((a, b) => a.heading.localeCompare(b.heading) || JSON.stringify(a.criteria).localeCompare(JSON.stringify(b.criteria)));
}

const sameCriteria = (a: Section, b: Section) => JSON.stringify(a.criteria) === JSON.stringify(b.criteria);
const stableId = (s: Section) => /#\d+\b|^(?:task\s+|[a-z]+-?)\d+\b/i.exec(plainHeading(s.heading))?.[0];

/** Match names before looking for a rename. Don't guess a replacement when the evidence is ambiguous. */
function changedSections(before: Section[], after: Section[]): string[] {
  const changes: string[] = [];
  const remaining = new Map<string, Section[]>();
  for (const s of after) {
    const name = plainHeading(s.heading);
    remaining.set(name, [...(remaining.get(name) ?? []), s]);
  }
  const missing: Section[] = [];
  for (const old of before) {
    const same = remaining.get(plainHeading(old.heading));
    if (!same?.length) {
      missing.push(old);
      continue;
    }
    const index = same.findIndex((s) => sameCriteria(old, s));
    const current = same.splice(Math.max(0, index), 1)[0]!;
    if (!sameCriteria(old, current)) changes.push(`Done when changed for “${current.heading}”.`);
  }
  const added = new Set([...remaining.values()].flat());
  for (const old of missing) {
    const id = stableId(old);
    const matches = [...added].filter((s) => id ? stableId(s) === id : old.criteria.length && sameCriteria(old, s));
    if (matches.length !== 1) {
      changes.push(`Removed or renamed section “${old.heading}”.`);
      continue;
    }
    const current = matches[0]!;
    added.delete(current);
    changes.push(`Renamed section “${old.heading}” to “${current.heading}”.`);
    if (!sameCriteria(old, current)) changes.push(`Done when changed for “${current.heading}”.`);
  }
  if (missing.length) {
    for (const s of added) changes.push(`Check new heading “${s.heading}” for a renamed task.`);
  }
  return changes;
}

function row(c: Commitment): string {
  return `${c.tag} · ${c.status} ${c.id}${c.detail ? ` — ${c.detail}` : ""}`;
}

/** Only a fresh session consumes a change notice. Printing a preview must leave it for that session. */
export function roadmapNotices(ledger: Ledger, roadmap: string, config: ReleaseConfig, preview = false): string[] {
  let scope: Commitment[];
  try {
    scope = releaseScope(roadmap, config);
  } catch (e) {
    return ["", "## Check the release scope with the owner", "", (e as Error).message];
  }
  rememberRequired(ledger, scope);
  const plan: Plan = { sections: roadmap.includes(GENERATED_ROADMAP) ? undefined : sections(roadmap), scope };
  const previous = ledger.getSetting(KEY);
  const next = JSON.stringify(plan);
  const out: string[] = [];
  if (previous && previous !== next) {
    const before = JSON.parse(previous) as Plan;
    const changes = before.sections && plan.sections ? changedSections(before.sections, plan.sections) : [];
    if (JSON.stringify(before.scope) !== JSON.stringify(scope)) {
      const current = new Set(scope.map(row));
      const replaced = before.scope.map(row).filter((r) => !current.has(r));
      changes.push("Release scope changed.", ...replaced.map((r) => `Previously listed ${r}.`));
    }
    if (changes.length) out.push("", "## Reconcile roadmap changes", "", "Compare these changes with existing tasks and their criteria before adding or starting work. Ask the owner about unclear changes. Keep one current plan and record decision history separately.", ...changes.map((c) => `- ${c}`));
  }
  if (previous !== next && (!preview || !previous)) ledger.setSetting(KEY, next);
  if (scope.length) out.push("", "## Release scope", "", "Only the owner changes these decisions. Account for every required item before its release. Optional work and independent releases can proceed separately.", ...scope.map((c) => `- ${row(c)}`));
  return out;
}
