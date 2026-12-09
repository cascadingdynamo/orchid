import { trackedFiles } from "../git/gate-read.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ownsPath } from "../streams/next.js";
import type { DocFinding } from "./docs.js";
import type { DocArea, DocsConfig, DocHit } from "./docs-config.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * What a change in an area reaches, and what it doesn't (#100). An area of docs/doc-map.json (or
 * `docs.map`) may say `hits`: other areas or paths a change here also affects, each with a reason,
 * and `doesNotHit`: nearby areas it leaves alone. Briefs hand both to the worker and the blind
 * reviewer, so the one checks what its change reaches and the other doesn't wander.
 *
 * `orchid docs check` holds the names to the map: an unknown area or a missing path is wrong, like
 * a broken link. An area with neither list only gets advice: a project fills them in as it learns.
 */

export const MAP_FILE = "docs/doc-map.json";

interface MappedArea {
  area: DocArea;
  /** Where it is written: the doc map, or the config's `docs.map`. */
  file: string;
}

/** The areas written by hand (the config's and the doc map's), with where each is written. */
export function mappedAreas(root: string, config: DocsConfig): MappedArea[] {
  const out: MappedArea[] = config.map.map((area) => ({ area, file: "orchid.config.json" }));
  const mapFile = path.join(root, MAP_FILE);
  if (!existsSync(mapFile)) return out;
  try {
    const areas = (JSON.parse(readFileSync(mapFile, "utf8")) as { areas?: DocArea[] }).areas;
    if (Array.isArray(areas)) out.push(...areas.map((area) => ({ area, file: MAP_FILE })));
  } catch {
    // A broken map is reported by the reference check of the JSON's own consumers.
  }
  return out;
}

const target = (h: DocHit) => h.area ?? h.path ?? "";

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);

/** A well-formed hits entry: exactly one of area or path, as a string, and a reason. */
const goodHit = (h: unknown): h is DocHit => {
  if (!h || typeof h !== "object") return false;
  const { area, path: p, why } = h as Record<string, unknown>;
  return (typeof area === "string") !== (typeof p === "string") && (area === undefined || p === undefined) && typeof why === "string" && why.trim() !== "";
};

/**
 * An area as the briefs and the other checks may use it, or undefined for an entry that is not an
 * area. Malformed parts are dropped (a list that is not a list, entries of the wrong type), so a
 * hand-edited map never breaks a brief; checkHits reports them.
 */
export function cleanArea(raw: unknown): DocArea | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  if (typeof a.name !== "string" || !a.name.trim()) return undefined;
  const out: DocArea = { ...(raw as DocArea), code: strings(a.code), docs: strings(a.docs) };
  if (a.hits !== undefined) out.hits = Array.isArray(a.hits) ? a.hits.filter(goodHit) : [];
  if (a.doesNotHit !== undefined) out.doesNotHit = strings(a.doesNotHit);
  return out;
}

/** The line in `file` where the area is named, for the finding. */
function areaLine(root: string, file: string, name: string): number | undefined {
  try {
    const i = readText(path.join(root, file))
      .split(LINE_BREAK)
      .findIndex((l) => l.includes(`"name": "${name}"`) || l.includes(`"name":"${name}"`));
    return i < 0 ? undefined : i + 1;
  } catch {
    return undefined;
  }
}

/** Tracked files (or, outside git, files on disk) a path or glob names. */
function pathExists(root: string, tracked: string[], p: string): boolean {
  const clean = p.replace(/\/+$/, "");
  if (/[*?]/.test(clean)) return tracked.some((f) => ownsPath([clean], f));
  if (tracked.length) return tracked.some((f) => f === clean || f.startsWith(`${clean}/`));
  return existsSync(path.join(root, clean));
}

/**
 * Hits and doesNotHit hold real names: every area named is in the map and every path exists. An
 * area with neither list is advice. Areas from `orchid:covers` lines can't carry the lists and are
 * not asked to.
 */
export function checkHits(root: string, config: DocsConfig, names?: Set<string>): DocFinding[] {
  const mapped = mappedAreas(root, config);
  const known = names ?? new Set(mapped.flatMap((m) => cleanArea(m.area)?.name ?? []));
  // None outside a git checkout; in one, a list git can't give stops the check (#322).
  const listed = trackedFiles(root);
  if (!listed.ok && existsSync(path.join(root, ".git"))) throw new Error(`Orchid can't check the doc map: ${listed.why}. ${listed.fix}`);
  const tracked = listed.ok ? listed.out : [];
  const out: DocFinding[] = [];
  const silent = new Map<string, string[]>();
  for (const { area, file } of mapped) {
    if (!cleanArea(area)) {
      out.push({ check: "reference", file, message: `${JSON.stringify(area)} is not an area entry: each needs a "name", with "code" and "docs" lists.` });
      continue;
    }
    const line = areaLine(root, file, area.name);
    const add = (message: string) => out.push({ check: "reference", file, ...(line ? { line } : {}), message });
    for (const key of ["code", "docs"] as const) if (!Array.isArray(area[key]) || area[key].some((x) => typeof x !== "string")) add(`area "${area.name}": ${key} is a list of paths or globs.`);
    const hits = area.hits;
    const not = area.doesNotHit;
    if (area.foundation === true && !(Array.isArray(hits) && hits.length)) add(`area "${area.name}" is a shared foundation, so it lists hits: what a change to it reaches.`);
    if (hits === undefined && not === undefined) {
      silent.set(file, [...(silent.get(file) ?? []), area.name]);
      continue;
    }
    if (hits !== undefined && !Array.isArray(hits)) add(`area "${area.name}": hits is a list of { "area" or "path", "why" }.`);
    for (const h of Array.isArray(hits) ? hits : []) {
      if (!h || typeof h !== "object" || (h.area === undefined) === (h.path === undefined) || ![h.area, h.path].every((x) => x === undefined || typeof x === "string")) {
        add(`area "${area.name}": each hits entry names one of area or path (${JSON.stringify(h)}).`);
        continue;
      }
      if (typeof h.why !== "string" || !h.why.trim()) add(`area "${area.name}": hits "${target(h)}" needs a one-line reason ("why").`);
      if (h.area !== undefined && !known.has(h.area)) add(`area "${area.name}" hits "${h.area}", which is not an area in the map.`);
      if (h.path !== undefined && !pathExists(root, tracked, h.path)) add(`area "${area.name}" hits "${h.path}", which does not exist.`);
    }
    if (not !== undefined && !Array.isArray(not)) add(`area "${area.name}": doesNotHit is a list of area names.`);
    for (const n of Array.isArray(not) ? not : []) {
      if (typeof n !== "string") add(`area "${area.name}": doesNotHit holds area names, not ${JSON.stringify(n)}.`);
      else if (!known.has(n)) add(`area "${area.name}" does not hit "${n}", which is not an area in the map.`);
      else if (Array.isArray(hits) && hits.some((h) => h?.area === n)) add(`area "${area.name}" both hits and does not hit "${n}". Keep one.`);
    }
  }
  // One line per file, not per area: a new map starts with every area silent.
  for (const [file, names] of silent) {
    const list = names.map((n) => `"${n}"`).join(", ");
    out.push({ check: "reference", advice: true, file, message: `${names.length === 1 ? `area ${list} says` : `${names.length} areas say`} neither what a change there also affects (hits) nor what it leaves alone (doesNotHit)${names.length === 1 ? "" : `: ${list}`}. Add either list when you know it; briefs hand both to workers and reviewers.` });
  }
  return out;
}

/** The fixed part of a path or glob: everything before its first wildcard. */
const fixedPart = (p: string) => p.split(/[*?]/)[0]!;

const isGlob = (p: string) => /[*?]/.test(p);
/** `p` is `q`, or a folder holding it. */
const holds = (p: string, q: string) => p !== "" && (q === p || q.startsWith(p.endsWith("/") ? p : `${p}/`));

/** One path or glob reaches into another: a glob matches the path, one holds the other, or two globs share a folder. */
export function overlaps(a: string, b: string): boolean {
  if (ownsPath([a], b) || ownsPath([b], a)) return true;
  if (isGlob(a) && isGlob(b)) return holds(fixedPart(a), fixedPart(b)) || holds(fixedPart(b), fixedPart(a));
  if (isGlob(a)) return holds(b, fixedPart(a));
  if (isGlob(b)) return holds(a, fixedPart(b));
  return holds(a, b) || holds(b, a);
}

/** The areas whose code the files, folders or globs reach. */
export function touchedAreas(files: string[], areas: DocArea[]): DocArea[] {
  const clean = strings(files).map((f) => f.trim());
  return areas.flatMap((raw) => cleanArea(raw) ?? []).filter((a) => a.code.some((g) => clean.some((f) => overlaps(g, f))));
}

/**
 * The hits and doesNotHit of the touched areas, for a brief. `task`: one line per area for the
 * worker. `review`: "check these too" and "don't wander into these" for the blind reviewer, leaving
 * out an area the change itself touches. Areas with neither list add nothing.
 */
export function areaReachLines(areas: DocArea[], mode: "task" | "review"): string[] {
  const touched = areas.flatMap((raw) => cleanArea(raw) ?? []);
  const named = touched.filter((a) => a.hits?.length || a.doesNotHit?.length);
  if (!named.length) return [];
  if (mode === "task") {
    return [
      `What a change in this task's area${named.length > 1 ? "s" : ""} reaches, and what it doesn't (${MAP_FILE}):`,
      ...named.flatMap((a) => [
        `- ${a.name}:`,
        ...(a.hits ?? []).map((h) => `  - also hits ${target(h)}: ${h.why}`),
        ...(a.doesNotHit?.length ? [`  - does not hit: ${a.doesNotHit.join(", ")}`] : []),
      ]),
    ];
  }
  const inDiff = new Set(touched.map((a) => a.name));
  const check = named.flatMap((a) => (a.hits ?? []).map((h) => `- ${target(h)}: ${h.why} (a change in ${a.name} reaches it)`));
  const leave = named.flatMap((a) => {
    const out = (a.doesNotHit ?? []).filter((n) => !inDiff.has(n));
    return out.length ? [`- ${out.join(", ")} (a change in ${a.name} does not reach ${out.length === 1 ? "it" : "them"})`] : [];
  });
  return [
    ...(check.length ? ["## Check these too", "The diff's areas reach these, per the project's doc map. Check the change did not break them.", ...check, ""] : []),
    ...(leave.length ? ["## Don't wander into these", "Out of scope unless the diff touches them.", ...leave, ""] : []),
  ];
}

/** The brief lines for the files a task or a diff touches, from the project's own map. */
export function reachLines(root: string, config: DocsConfig, files: string[], mode: "task" | "review"): string[] {
  return areaReachLines(touchedAreas(files, mappedAreas(root, config).map((m) => m.area)), mode);
}
