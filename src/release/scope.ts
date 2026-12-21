import { releaseBlock, roadmapPath } from "../authority/owner-files.js";
import { isAncestor } from "../git/gate-read.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { recordedLanding, workState } from "../streams/work-state.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import type { ReleaseConfig } from "./config.js";
import { parsePrerelease, splitVersion } from "./version.js";

/** One owner decision in the roadmap. Use task IDs or issue numbers so phase milestones stay independent. */
export interface Commitment {
  tag: string;
  id: string;
  status: "Required" | "Optional" | "Done" | "Deferred" | "Changed" | "Withdrawn";
  detail: string;
}

function releaseTag(tag: string, config: ReleaseConfig): boolean {
  if (!tag.startsWith(config.tagPrefix)) return false;
  const version = splitVersion(config.scheme, tag.slice(config.tagPrefix.length));
  return !!version && (!version.suffix || !!parsePrerelease(config.prerelease, version.suffix));
}

const byTagAndId = (a: Commitment, b: Commitment) => a.tag.localeCompare(b.tag) || a.id.localeCompare(b.id);

/** Follow only explicit destinations for this item. Any release can come first, but a loop leaves no destination. */
function checkDeferrals(rows: Commitment[], config: ReleaseConfig): void {
  const next = new Map<string, string>();
  for (const { tag, id, status, detail } of rows) {
    if (status === "Deferred" && releaseTag(detail, config)) next.set(`${tag} ${id}`, `${detail} ${id}`);
  }
  const checked = new Set<string>();
  for (const start of next.keys()) {
    const path = new Set<string>();
    for (let at: string | undefined = start; at && !checked.has(at); at = next.get(at)) {
      if (path.has(at)) throw new Error(`The roadmap defers ${at} in a circle. Give it a destination or account for it there.`);
      path.add(at);
    }
    for (const at of path) checked.add(at);
  }
}

/** Read only the marked list. A typo in it must never turn a requirement into an empty list. */
export function releaseScope(roadmap: string, config: ReleaseConfig): Commitment[] {
  const block = releaseBlock(roadmap);
  if (block === undefined) throw new Error("Check the roadmap's release scope. Use one <!-- orchid:release --> and one <!-- /orchid:release --> on separate lines.");
  if (!block) return [];
  const rows: Commitment[] = [];
  const seen = new Set<string>();
  let tag: string | undefined;
  for (const raw of block.split(LINE_BREAK).slice(1, -1)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^\*\*Release (\S+)\*\*$/.exec(line);
    if (heading) {
      tag = heading[1]!;
      if (!releaseTag(tag, config)) throw new Error(`The roadmap's release tag ${tag} does not fit the project's release settings. Include the tag prefix.`);
      continue;
    }
    const row = /^- (Required|Optional|Done|Deferred|Changed|Withdrawn)\s+(#[1-9]\d*|[\w.-]+)(?:\s+[—-]\s+(.+))?$/.exec(line);
    if (!tag || !row) throw new Error(`Check the roadmap's release scope at “${line}”. Use **Release <tag>** followed by entries such as “- Required G1”.`);
    const status = row[1] as Commitment["status"];
    const id = row[2]!;
    const detail = row[3]?.trim() ?? "";
    const key = `${tag} ${id}`;
    if (seen.has(key)) throw new Error(`The roadmap lists ${id} twice for ${tag}. Keep one current decision.`);
    seen.add(key);
    if (status === "Done" && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(detail)) throw new Error(`Give the full landing commit after “Done ${id} — ” for ${tag}.`);
    if (status === "Deferred" && (!detail || detail === tag || /^(?:later|tbd|unknown)$/i.test(detail))) throw new Error(`Say where ${id} goes after “Deferred ${id} — ” for ${tag}.`);
    if ((status === "Changed" || status === "Withdrawn") && !detail) throw new Error(`Give the owner's decision after “${status} ${id} — ” for ${tag}.`);
    rows.push({ tag, id, status, detail });
  }
  checkDeferrals(rows, config);
  // When several releases defer the same item, name the same source regardless of plan order.
  rows.sort(byTagAndId);
  // An explicit destination tag makes this its requirement too, even in a fresh checkout.
  // A named phase or backlog remains a destination in the plan, independent of release order.
  for (const { tag, id, status, detail } of rows) {
    if (status !== "Deferred" || !releaseTag(detail, config)) continue;
    const next = `${detail} ${id}`;
    if (!seen.has(next)) {
      rows.push({ tag: detail, id, status: "Required", detail: `Deferred from ${tag}` });
      seen.add(next);
    } else if (rows.some((r) => r.tag === detail && r.id === id && r.status === "Optional")) {
      throw new Error(`${id} was deferred to ${detail}. Account for it there before making it optional.`);
    }
  }
  return rows.sort(byTagAndId);
}

const key = (tag: string) => `release.required:${tag}`;

function required(ledger: Ledger, tag: string): string[] {
  return JSON.parse(ledger.getSetting(key(tag)) ?? "[]") as string[];
}

/** Remember obligations only. The owner decisions accounting for them always come from the current plan. */
export function rememberRequired(ledger: Ledger, rows: Commitment[]): void {
  const byTag = new Map<string, Set<string>>();
  for (const { tag, id, status } of rows) {
    if (status !== "Required" && status !== "Done") continue;
    if (!byTag.has(tag)) byTag.set(tag, new Set());
    byTag.get(tag)!.add(id);
  }
  for (const [tag, ids] of byTag) {
    ledger.db.transaction(() => {
      const before = required(ledger, tag);
      const all = new Set([...before, ...ids]);
      if (all.size > before.length) ledger.setSetting(key(tag), JSON.stringify([...all].sort()));
    }).immediate();
  }
}

/** A release checks only its own tag, including requirements it has seen that disappeared or became optional. */
export function scopeProblem(
  project: { root: string; roadmap?: string; config: ReleaseConfig; ledger?: Ledger; dryRun?: boolean },
  tag: string,
  target = "HEAD",
): string | undefined {
  const { root, ledger } = project;
  let text = "";
  try {
    text = readText(roadmapPath(root, project));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const rows = releaseScope(text, project.config);
  if (ledger && !project.dryRun) rememberRequired(ledger, rows);
  const current = new Map(rows.filter((r) => r.tag === tag).map((r) => [r.id, r]));
  const ids = new Set(ledger ? required(ledger, tag) : []);
  for (const row of current.values()) if (row.status === "Required" || row.status === "Done") ids.add(row.id);
  const open: string[] = [];
  // A landed task may have arrived after a release PR was cut. Check each available
  // commit against what would actually ship, even when the owner named a commit too.
  const checked = new Map<string, string | undefined>();
  const checkCommit = (id: string, commit: string) => {
    if (!checked.has(commit)) {
      const landed = isAncestor(root, commit, target);
      checked.set(commit, !landed.ok ? landed.why : landed.out ? undefined : `commit ${commit.slice(0, 10)} is absent from this release`);
    }
    const problem = checked.get(commit);
    if (problem) open.push(`${id} — ${problem}`);
  };
  const issues = new Map<string, Task[]>();
  if (ledger && [...ids].some((id) => id.startsWith("#"))) {
    for (const task of ledger.listTasks()) {
      const id = `#${task.issue}`;
      if (ids.has(id)) issues.set(id, [...(issues.get(id) ?? []), task]);
    }
  }
  for (const id of ids) {
    const row = current.get(id);
    if (row && ["Deferred", "Changed", "Withdrawn"].includes(row.status)) continue;
    const task = !id.startsWith("#") && ledger?.getTask(id);
    const matches = task ? [task] : issues.get(id) ?? [];
    const named = row?.status === "Done" ? row.detail : undefined;
    if (named) checkCommit(id, named);
    else if (!matches.length) open.push(`${id} — no matching task${row?.detail ? ` (${row.detail})` : ""}`);
    for (const t of matches) {
      const state = workState(ledger!, t);
      const label = t.id === id ? id : `${id} (${t.id})`;
      if (state !== "landed" && state !== "verified") open.push(`${label} — ${t.title} (${state ?? t.status})`);
      else {
        const commit = recordedLanding(ledger!, t.id)?.commit;
        if (commit && commit !== named) checkCommit(label, commit);
      }
    }
  }
  if (!open.length) return undefined;
  return [`Required work still open for ${tag}`, ...open.map((s) => `- ${s}`), "Land this work or ask the owner to account for each item in the roadmap as Deferred (where), Changed (what changed) or Withdrawn (why). For work without a matching task the owner can use Done with the full landing commit."].join("\n");
}
