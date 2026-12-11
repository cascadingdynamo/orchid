import { baseRefs } from "../git/refs.js";
import { blobAt, changes, WORKTREE, commits, mergeBase as gateMergeBase, trackedFiles as gateTrackedFiles, type Checked } from "../git/gate-read.js";
import { existsSync, readdirSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { ownsPath, pathMatcher } from "../streams/next.js";
import { checkHits, cleanArea, mappedAreas } from "./hits.js";
import { checkStructure } from "./lean.js";
import { checkWalk } from "./walk.js";
import type { DocArea, DocsConfig } from "./docs-config.js";
import { GIT_OUTPUT, LINE_BREAK, readText, rewriteText, toLf } from "../text/lines.js";

export { DEFAULT_DOCS, docsConfig, type DocArea, type DocHit, type DocsConfig } from "./docs-config.js";

/**
 * Doc staleness and size, after a common `docs:check` and `docs:size` pair (Marc, 2026-12-04):
 *
 * - Areas say which docs cover which code (`docs.map` in the config, the
 *   `docs/doc-map.json`, or an `<!-- orchid:covers globs -->` line in the doc). A branch that
 *   changes covered code without touching one of its docs is flagged, unless a commit carries
 *   `Docs: unaffected — <reason>`. Over time, a doc is stale once its area's code has had
 *   `docs.staleAfterCommits` commits since the doc last changed or was verified
 *   (`<!-- orchid:verified YYYY-MM-DD -->`, written by `orchid docs verify`).
 * - References must exist: backticked repo paths, links and their anchors, `npm run` scripts,
 *   `orchid` commands, config keys, and `name()` symbols where the reuse catalog knows the code.
 * - Generated sections (`<!-- orchid:generated <name> -->` … `<!-- /orchid:generated -->`) are
 *   regenerated and compared; `orchid docs gen` rewrites them.
 * - An area's `hits` and `doesNotHit` name real areas and paths (src/docs/hits.ts, #100).
 * - Each area is a few reads from the entry file by links (src/docs/walk.ts, #101); advice.
 * - Size: structure over limits. Hubs (README, CLAUDE.md, docs/README.md)
 *   link to topic files and do not grow; docs no hub reaches are orphans; a doc that grew by a
 *   quarter on a branch is flagged with what to do (split, summarise into an index, archive
 *   what shipped). No fixed caps unless a project sets `docs.maxLines`. Size never blocks.
 */

export interface DocFinding {
  check: "touched" | "stale" | "reference" | "generated" | "size" | "orphan" | "structure";
  file: string;
  line?: number;
  message: string;
  /** Advice prints but never fails a check, the test, CI or a release (#140). Unset: the docs are wrong. */
  advice?: boolean;
}

/**
 * Only correctness fails: broken references, out-of-date generated sections, decision frontmatter
 * and topics, missing descriptions, and a project's own `docs.maxLines` caps. Size growth, long
 * sections, staleness, orphans and code touched without its docs are advice (#140).
 */
export const blockingDocFindings = (found: DocFinding[]) => found.filter((f) => !f.advice);

/**
 * Working notes (`docs.notes`: plans and stream notes under .orchid/) describe history and propose
 * commands that don't exist yet, and are untracked agent state CI and a fresh clone lack. What is
 * found there informs and never fails (#154). Only untracked files qualify: a tracked doc ships
 * with the repo, so its findings fail whatever the glob says.
 */
export function notesAsAdvice(root: string, config: DocsConfig, found: DocFinding[]): DocFinding[] {
  if (!found.some((f) => !f.advice && ownsPath(config.notes, f.file))) return found;
  const tracked = new Set(trackedFiles(root));
  return found.map((f) => (!f.advice && !tracked.has(f.file) && ownsPath(config.notes, f.file) ? { ...f, advice: true } : f));
}

export const formatDocFinding = (f: DocFinding) => `${f.file}${f.line ? `:${f.line}` : ""}: ${f.message}`;

export const IGNORE_LINE = "<!-- docs-check: ignore-next-line -->";
/** Before a fenced example of another project's setup: skip the whole block. */
export const IGNORE_BLOCK = "<!-- docs-check: ignore-next-block -->";
const COVERS = /<!--\s*orchid:covers\s+(.+?)\s*-->/;
const VERIFIED = /<!--\s*orchid:verified\s+(\d{4}-\d{2}-\d{2})\s*-->/;
const GENERATED = /<!--\s*orchid:generated\s+([\w-]+)\s*-->[\s\S]*?<!--\s*\/orchid:generated\s*-->/g;
const TRAILER = /^Docs: unaffected[ \t]*[—–-][ \t]*\S/m;

/**
 * Tracked files, those `keep` accepts. None outside a git checkout, where callers fall back to the
 * disk. In a checkout, a list git can't give stops the check with one plain line: an empty list
 * would check no docs at all and pass (#322).
 */
function trackedFiles(root: string, keep: (file: string) => boolean = () => true): string[] {
  const r = gateTrackedFiles(root);
  if (r.ok) return r.out.filter(keep);
  if (!existsSync(path.join(root, ".git"))) return [];
  throw new Error(`Orchid can't check the docs: ${r.why}. ${r.fix}`);
}

const lineCount = (text: string) => (text === "" ? 0 : toLf(text).replace(/\n$/, "").split(LINE_BREAK).length);

/** Whether `file` is a regular file: a path counted as a doc must be one, never a folder named like a doc. */
const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

/** Tracked files, plus Orchid's own untracked docs (.orchid is usually ignored); regular files only. */
export function docFiles(root: string, globs: string[]): string[] {
  const tracked = trackedFiles(root);
  const out = new Set(tracked.filter((f) => f.endsWith(".md") && ownsPath(globs, f) && isFile(path.join(root, f))));
  const orchid = path.join(root, ".orchid");
  for (const sub of ["streams", "plans"]) {
    const dir = path.join(orchid, sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const candidates = sub === "plans" ? [`.orchid/plans/${name}`] : [`.orchid/streams/${name}/NOTES.md`, `.orchid/streams/${name}/HANDOFF.md`];
      for (const c of candidates) if (c.endsWith(".md") && isFile(path.join(root, c)) && ownsPath(globs, c)) out.add(c);
    }
  }
  return [...out].sort();
}

/** Areas from the config, a project's docs/doc-map.json, and `orchid:covers` lines in docs. */
export function docAreas(root: string, config: DocsConfig): DocArea[] {
  const areas = mappedAreas(root, config).flatMap((m) => cleanArea(m.area) ?? []);
  for (const doc of docFiles(root, config.scan)) {
    const m = COVERS.exec(readText(path.join(root, doc)));
    if (m) areas.push({ name: doc, code: m[1]!.split(/[,\s]+/).filter(Boolean), docs: [doc] });
  }
  return areas;
}

/**
 * The base a branch left from: the remote's copy of the base branch (baseOf), then the local one.
 * The remote comes first because a local main can lag behind it, and a base that lags pulls
 * other people's commits (and their trailers) into the branch, so the check here would differ from CI.
 */
export function mergeBase(root: string, base: string): Checked<string | undefined> {
  return gateMergeBase(root, baseRefs(base));
}

/** The merge base for advice (sizes): none when git can't find it, which reports no growth rather than holding anything. */
const adviceBase = (root: string, base: string) => {
  const b = mergeBase(root, base);
  return b.ok ? b.out : undefined;
};

const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * Files changed by at least one commit on the branch that has no `Docs: unaffected` trailer.
 * A trailer speaks for the commit that carries it, so it excuses only that commit's files,
 * never the rest of the branch (#78).
 */
function unexcusedFiles(root: string, base: string): Set<string> | undefined {
  const out = new Set<string>();
  const log = commits(root, base, "HEAD", { files: true, noMerges: true });
  if (!log.ok) return undefined;
  for (const c of log.out) {
    if (TRAILER.test(c.body)) continue;
    for (const f of c.files) out.add(f);
  }
  return out;
}

/** Areas whose code the branch changed while none of their docs changed (a check-docs-touched rule). */
export function touchedWithoutDocs(root: string, areas: DocArea[], base: string): DocFinding[] {
  if (!areas.length) return [];
  const first = areas[0]!;
  // Not "nothing changed" or "all excused": a gate reading this fails closed and says why (#293, #308, #322).
  const cantTell = (why: string): DocFinding[] => [{ check: "touched", advice: true, file: first.docs[0] ?? first.name, message: `Orchid can't tell whether code changed without its docs: ${why}.` }];
  const from = mergeBase(root, base);
  if (!from.ok) return cantTell(from.why);
  const b = from.out;
  if (!b) return [];
  const listed = changes(root, b, "HEAD");
  if (!listed.ok) return cantTell(`git could not list the files this branch changes since ${b.slice(0, 7)}`);
  const changed = listed.out;
  const unexcused = unexcusedFiles(root, b);
  if (!unexcused) return cantTell(`git could not read the commits this branch made since ${b.slice(0, 7)}`);
  const out: DocFinding[] = [];
  for (const area of areas) {
    const code = changed.filter((f) => !TEST_FILE.test(f) && unexcused.has(f) && ownsPath(area.code, f));
    if (!code.length || changed.some((f) => ownsPath(area.docs, f))) continue;
    out.push({
      check: "touched",
      advice: true,
      file: area.docs[0] ?? area.name,
      message: `"${area.name}" code changed (${code.slice(0, 3).join(", ")}${code.length > 3 ? ", ..." : ""}) but none of its docs (${area.docs.join(", ")}). Update one, or add a commit trailer "Docs: unaffected — <reason>".`,
    });
  }
  return out;
}

/** Areas a set of changed files falls in, for a nudge before editing. */
export function areasFor(file: string, areas: DocArea[]): DocArea[] {
  return areas.filter((a) => ownsPath(a.code, file));
}

/** A commit and everything it descends from: what `git log <sha>..HEAD` leaves out. */
function withAncestors(sha: string | undefined, parents: Map<string, string[]>): Set<string> {
  const known = new Set<string>();
  const queue = sha ? [sha] : [];
  for (let c = queue.pop(); c !== undefined; c = queue.pop()) {
    if (known.has(c)) continue;
    known.add(c);
    queue.push(...(parents.get(c) ?? []));
  }
  return known;
}

/** Docs whose area's code moved on since the doc last changed or was verified. */
export function staleDocs(root: string, areas: DocArea[], config: DocsConfig): (DocFinding & { commits: number; area: string })[] {
  const out: (DocFinding & { commits: number; area: string })[] = [];
  const seen = new Set<string>();
  const tracked = trackedFiles(root);
  // The whole history in one read: a git per doc and area took most of the check's time.
  // Advice only: a log git can't read counts no commits rather than holding anything.
  const log = commits(root, undefined, "HEAD", { files: true, mergeFiles: true });
  const history = log.ok ? log.out : [];
  const parents = new Map(history.map((c) => [c.sha, c.parents]));
  for (const area of areas) {
    const inCode = pathMatcher(area.code);
    const touching = history.filter((c) => c.files.some(inCode));
    for (const doc of tracked.filter(pathMatcher(area.docs))) {
      if (seen.has(`${doc}\0${area.name}`)) continue;
      seen.add(`${doc}\0${area.name}`);
      const verified = VERIFIED.exec(readText(path.join(root, doc)))?.[1];
      const verifiedAt = verified ? Date.parse(`${verified}T23:59:59Z`) / 1000 : 0;
      const known = withAncestors(history.find((c) => c.files.includes(doc))?.sha, parents);
      const commitCount = touching.filter((c) => c.time > verifiedAt && !known.has(c.sha)).length;
      if (commitCount >= config.staleAfterCommits) {
        out.push({ check: "stale", advice: true, file: doc, area: area.name, commits: commitCount, message: `${commitCount} commits to "${area.name}" code since this doc last changed or was verified. Update it, then \`orchid docs verify ${doc}\`.` });
      }
    }
  }
  return out;
}

export interface ReferenceContext {
  /** `orchid` subcommands, as "task" or "task done". */
  commands?: Set<string>;
  /** Config keys as dotted paths ("health.metrics.fileLines.budget"). */
  configKeys?: Set<string>;
  /** Names the reuse catalog knows; `name()` references are checked against it. */
  symbols?: Set<string>;
}

interface Line {
  n: number;
  text: string;
  fenced: boolean;
}

function lines(text: string): Line[] {
  let fenced = false;
  return text.split(LINE_BREAK).map((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      return { n: i + 1, text: raw, fenced: true };
    }
    return { n: i + 1, text: raw, fenced };
  });
}

/** GitHub's heading anchor. */
export function slug(heading: string): string {
  return heading
    .trim()
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*+/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function anchors(text: string): Set<string> {
  const set = new Set<string>();
  const seen = new Map<string, number>();
  for (const l of lines(text)) {
    const m = l.fenced ? null : /^#{1,6}\s+(.*?)\s*#*$/.exec(l.text);
    if (!m?.[1]) continue;
    const base = slug(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    set.add(n === 0 ? base : `${base}-${n}`);
  }
  return set;
}

const EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|sh|ya?ml|toml|py|css|html)$/;

function looksLikePath(token: string): boolean {
  if (/[\s*<>{}$|()=,]|:\/\/|^[@~$-]|^node:|^\.\.\.|^#/.test(token)) return false;
  if (/^\d/.test(token)) return false;
  if (token.startsWith(".") && !token.includes("/")) return /^\.[\w-]+\.(ts|js|json|md|ya?ml)$/.test(token);
  // A bare file name may name a file in the reader's project, not this repo: only paths are checked.
  if (!token.includes("/")) return false;
  return /^[\w.@/-]+$/.test(token) && (EXT.test(token) || token.endsWith("/"));
}

function scripts(root: string): Set<string> {
  const names = new Set<string>();
  for (const p of trackedFiles(root, (f) => f === "package.json" || f.endsWith("/package.json"))) {
    try {
      for (const k of Object.keys((JSON.parse(readRegularFile(path.join(root, p), PROJECT_FILE_MAX)) as { scripts?: Record<string, string> }).scripts ?? {})) names.add(k);
    } catch {
      // Not JSON: skip.
    }
  }
  return names;
}

/** References in the docs that point at nothing. History is exempt. */
export function checkReferences(root: string, config: DocsConfig, ctx: ReferenceContext = {}): DocFinding[] {
  const out: DocFinding[] = [];
  const tracked = new Set(trackedFiles(root));
  const dirs = new Set<string>();
  for (const f of tracked) for (let d = path.posix.dirname(f); d !== "."; d = path.posix.dirname(d)) dirs.add(d);
  const exists = (rel: string) => {
    const n = path.posix.normalize(rel).replace(/\/+$/, "");
    return tracked.has(n) || dirs.has(n) || (tracked.size === 0 && existsSync(path.join(root, n))) || ownsPath(config.external, n) || ownsPath(config.external, `${n}/x`);
  };
  const npm = scripts(root);
  const anchorCache = new Map<string, Set<string>>();
  for (const doc of docFiles(root, config.scan)) {
    if (ownsPath(config.history, doc)) continue;
    const dir = path.posix.dirname(doc);
    let skip = false;
    let skipBlock: "waiting" | "inside" | undefined;
    for (const l of lines(readText(path.join(root, doc)))) {
      if (skipBlock) {
        if (/^\s*(```|~~~)/.test(l.text)) skipBlock = skipBlock === "waiting" ? "inside" : undefined;
        continue;
      }
      if (skip) {
        skip = false;
        continue;
      }
      if (l.text.includes(IGNORE_BLOCK)) {
        skipBlock = "waiting";
        continue;
      }
      if (l.text.includes(IGNORE_LINE)) {
        skip = true;
        continue;
      }
      const add = (message: string) => out.push({ check: "reference", file: doc, line: l.n, message });
      for (const m of l.text.matchAll(/npm run (?:-[\w-]+ )*([\w:.-]+)/g)) if (npm.size && !npm.has(m[1]!)) add(`unknown npm script \`${m[1]}\``);
      if (ctx.commands && (l.fenced || l.text.includes("`"))) {
        for (const m of l.text.matchAll(/(?:^|[\s`(])orchid ([a-z][\w-]*)(?: ([a-z][\w-]*))?/g)) {
          const one = m[1]!;
          const two = m[2] ? `${one} ${m[2]}` : undefined;
          if (!ctx.commands.has(one)) add(`unknown command \`orchid ${one}\``);
          else if (two && [...ctx.commands].some((c) => c.startsWith(`${one} `)) && !ctx.commands.has(two) && /^[a-z]+$/.test(m[2]!) && !/^(<|--)/.test(m[2]!)) {
            // Only subcommand-shaped words after a command that has subcommands.
            if (!looksLikeArgument(m[2]!)) add(`unknown command \`orchid ${two}\``);
          }
        }
      }
      if (l.fenced) continue;
      for (const m of l.text.matchAll(/`([^`]+)`/g)) {
        const token = m[1]!;
        if (looksLikePath(token)) {
          const clean = token.replace(/#.*$/, "").replace(/:\d+(-\d+)?$/, "");
          if (!exists(clean) && !exists(path.posix.join(dir, clean))) add(`path does not exist: \`${token}\``);
          continue;
        }
        if (ctx.configKeys && /^[a-z]\w*(\.[a-zA-Z]\w*)+$/.test(token)) {
          const top = token.split(".")[0]!;
          if ([...ctx.configKeys].some((k) => k === top) && !ctx.configKeys.has(token) && ![...ctx.configKeys].some((k) => token.startsWith(`${k}.`) && ctx.configKeys!.has(`${k}.*`))) add(`unknown config key \`${token}\``);
          continue;
        }
        const sym = /^([A-Za-z_$][\w$]*)\(\)$/.exec(token)?.[1];
        if (sym && ctx.symbols?.size && !ctx.symbols.has(sym)) add(`no symbol \`${sym}\` in the code (orchid catalog)`);
      }
      for (const m of l.text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const target = m[1]!;
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("<")) continue;
        const [p = "", anchor] = target.split("#");
        const resolved = p === "" ? doc : p.startsWith("/") ? p.slice(1) : path.posix.join(dir, p);
        if (p !== "" && !exists(resolved)) {
          add(`broken link: ${target}`);
          continue;
        }
        if (anchor && resolved.endsWith(".md") && existsSync(path.join(root, resolved))) {
          const a = anchorCache.get(resolved) ?? anchors(readText(path.join(root, resolved)));
          anchorCache.set(resolved, a);
          if (!a.has(anchor.toLowerCase())) add(`broken link, no heading for #${anchor}: ${target}`);
        }
      }
    }
  }
  return notesAsAdvice(root, config, out);
}

const looksLikeArgument = (w: string) => /^(a|an|the|to|for|with|and|or|on|in|is|it|then|run|again|first|once|its|their|that|this|now|when|after|before)$/.test(w);

/** Whether a doc is the same here as at the base, in one read, so only the changed ones are read there. None when git can't say. */
function sameAsBase(root: string, base: string | undefined): (doc: string) => boolean {
  const listed = base ? changes(root, base, WORKTREE) : undefined;
  if (!listed?.ok) return () => false;
  const changed = new Set(listed.out);
  const tracked = new Set(trackedFiles(root));
  return (doc) => tracked.has(doc) && !changed.has(doc);
}

/** How far a doc grew on this branch, and whether that is worth a word. */
function growth(root: string, doc: string, base: string | undefined, same: (doc: string) => boolean, config: DocsConfig): { now: number; before?: number; flagged: boolean } {
  const now = lineCount(readText(path.join(root, doc)));
  // A doc new on this branch has no size before: no growth to report. Advice only: one git can't
  // read is reported the same way rather than holding anything.
  const was = base && !same(doc) ? blobAt(root, base, doc, "base") : undefined;
  const before = same(doc) ? now : was?.ok && was.out.kind === "file" ? lineCount(was.out.text) : undefined;
  const flagged = before !== undefined && now - before >= config.growthMinLines && (now - before) / Math.max(before, 1) > config.growth;
  return { now, before, flagged };
}

/**
 * Size: structure over limits. Nothing has a fixed length by default. A hub that
 * grew on this branch should have gained a topic file instead; any other doc that grew by more
 * than a quarter is worth a look (split, summarise into an index, or archive what shipped).
 * A project can still set hard caps in `docs.maxLines`.
 */
export function checkSizes(root: string, config: DocsConfig, base: string): DocFinding[] {
  const out: DocFinding[] = [];
  const b = adviceBase(root, base);
  const same = sameAsBase(root, b);
  for (const doc of docFiles(root, config.scan)) {
    if (ownsPath(config.history, doc)) continue;
    const g = growth(root, doc, b, same, config);
    if (g.flagged) {
      const pct = Math.round(((g.now - g.before!) / g.before!) * 100);
      out.push({
        check: "size",
        advice: true,
        file: doc,
        message: ownsPath(config.hubs, doc)
          ? `grew ${pct}% on this branch (${g.before} → ${g.now} lines). It is a hub: hubs link, they do not grow. Move the new part into a topic file (docs/guide/<topic>.md), link it from here and map it.`
          : `grew ${pct}% on this branch (${g.before} → ${g.now} lines). Split it by topic, summarise into an index, or archive what has shipped.`,
      });
    }
    const cap = Object.entries(config.maxLines).find(([glob]) => ownsPath([glob], doc))?.[1];
    if (cap !== undefined && g.now > cap) out.push({ check: "size", file: doc, message: `${g.now} lines, over this project's cap of ${cap} (docs.maxLines).` });
  }
  return out;
}

/** Docs under docs/ that no hub reaches by links, or that no area maps (an orphan check). */
export function checkOrphans(root: string, config: DocsConfig, areas: DocArea[]): DocFinding[] {
  const hubs = docFiles(root, config.hubs);
  const reached = new Set(hubs);
  const queue = [...hubs];
  for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
    const dir = path.posix.dirname(f);
    for (const l of lines(readText(path.join(root, f)))) {
      if (l.fenced) continue;
      const targets = [...[...l.text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]!), ...[...l.text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)];
      for (const t of targets) {
        const p = t.replace(/#.*$/, "");
        if (!p.endsWith(".md") || /[\s*<>:]/.test(p)) continue;
        for (const cand of [path.posix.join(dir, p), p]) {
          if (existsSync(path.join(root, cand)) && !reached.has(cand)) {
            reached.add(cand);
            queue.push(cand);
            break;
          }
        }
      }
    }
  }
  const mapped = areas.flatMap((a) => a.docs);
  const out: DocFinding[] = [];
  for (const doc of trackedFiles(root, (f) => f.startsWith("docs/") && f.endsWith(".md"))) {
    if (ownsPath(config.hubs, doc) || ownsPath(config.history, doc) || doc.startsWith("docs/generated/")) continue;
    if (!reached.has(doc)) out.push({ check: "orphan", advice: true, file: doc, message: "no hub links to it. Link it from a hub, merge it into another doc, or delete it." });
    else if (areas.length && !ownsPath(mapped, doc)) out.push({ check: "orphan", advice: true, file: doc, message: "no area maps it (docs.map or docs/doc-map.json). Map it, merge it, or delete it." });
  }
  return out;
}

/** Lines, growth since the base, the largest doc, and staleness, as a table (like a docs:size script). Informational. */
export function sizeReport(root: string, config: DocsConfig, areas: DocArea[], base: string): string {
  const b = adviceBase(root, base);
  const stale = new Map<string, number>();
  for (const s of staleDocs(root, areas, { ...config, staleAfterCommits: 0 })) stale.set(s.file, Math.max(stale.get(s.file) ?? 0, s.commits));
  const same = sameAsBase(root, b);
  const docs = docFiles(root, config.scan).map((doc) => ({ doc, ...growth(root, doc, b, same, config) }));
  const largest = Math.max(0, ...docs.map((d) => d.now));
  const rows = docs.map((d) => {
    const flags = [d.now === largest && largest > 0 ? "largest" : "", d.flagged ? `grew >${Math.round(config.growth * 100)}%` : "", ownsPath(config.hubs, d.doc) ? "hub" : "", (stale.get(d.doc) ?? 0) >= config.staleAfterCommits ? "stale" : ""].filter(Boolean).join(", ");
    return `| ${d.doc} | ${d.now} | ${d.before ?? "new"} | ${d.before === undefined ? "-" : `${d.now - d.before >= 0 ? "+" : ""}${d.now - d.before}`} | ${flags || "-"} | ${stale.get(d.doc) ?? "-"} |`;
  });
  return ["| Doc | Lines | At base | Change | Flags | Commits since verified |", "|---|---|---|---|---|---|", ...rows, "", "Informational: size never blocks."].join("\n");
}

export type Generators = Record<string, () => string>;

/** Generated sections that differ from what their generator makes now. */
export function checkGenerated(root: string, config: DocsConfig, generators: Generators): DocFinding[] {
  const out: DocFinding[] = [];
  for (const doc of docFiles(root, config.scan)) {
    const text = readText(path.join(root, doc));
    for (const m of text.matchAll(GENERATED)) {
      const gen = generators[m[1]!];
      const line = text.slice(0, m.index).split(LINE_BREAK).length;
      if (!gen) out.push({ check: "generated", file: doc, line, message: `no generator named "${m[1]}" (known: ${Object.keys(generators).join(", ")})` });
      else if (m[0] !== section(m[1]!, gen())) out.push({ check: "generated", file: doc, line, message: `the "${m[1]}" section is out of date. Run \`orchid docs gen\`.` });
    }
  }
  return out;
}

const section = (name: string, body: string) => `<!-- orchid:generated ${name} -->\n${body.trim()}\n<!-- /orchid:generated -->`;

/** Rewrite every generated section; returns the files changed. */
export function regenerate(root: string, config: DocsConfig, generators: Generators): string[] {
  const changed: string[] = [];
  for (const doc of docFiles(root, config.scan)) {
    // Written back with the doc's own line ending: a CRLF checkout stays CRLF (#165).
    const wrote = rewriteText(path.join(root, doc), (text) => text.replace(GENERATED, (whole, name: string) => (generators[name] ? section(name, generators[name]()) : whole)));
    if (wrote) changed.push(doc);
  }
  return changed;
}

/** Mark a doc as checked against its code today. */
export function markVerified(root: string, doc: string, today = new Date().toISOString().slice(0, 10)): void {
  const file = path.resolve(root, doc);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`No doc ${doc}.`);
  const marker = `<!-- orchid:verified ${today} -->`;
  rewriteText(file, (text) => (VERIFIED.test(text) ? text.replace(VERIFIED, marker) : `${text.replace(/\n*$/, "\n")}\n${marker}\n`));
}

export interface DocsCheck {
  findings: DocFinding[];
}

/** Every docs check that needs no generators: touched (against a base), stale, references, size. */
export function checkDocs(root: string, config: DocsConfig, ctx: ReferenceContext & { base: string; generators?: Generators }): DocFinding[] {
  const areas = docAreas(root, config);
  return notesAsAdvice(root, config, [
    ...touchedWithoutDocs(root, areas, ctx.base),
    ...staleDocs(root, areas, config).map(({ check, file, message, advice }) => ({ check, file, message, advice })),
    ...checkReferences(root, config, ctx),
    ...(ctx.generators ? checkGenerated(root, config, ctx.generators) : []),
    ...checkOrphans(root, config, areas),
    ...checkHits(root, config, new Set(areas.map((a) => a.name))),
    ...checkWalk(root, config),
    ...checkSizes(root, config, ctx.base),
    ...checkStructure(root, config),
  ]);
}
