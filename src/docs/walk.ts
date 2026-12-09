import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { ownsPath } from "../streams/next.js";
import type { DocFinding } from "./docs.js";
import type { DocsConfig } from "./docs-config.js";
import { cleanArea, mappedAreas } from "./hits.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * The cold-agent walk (#101), static: no model calls. A fresh agent starts at the entry file
 * (CLAUDE.md, else README.md) and follows what the docs point at: Markdown links and backticked
 * paths. For each doc-map area, the walk finds the shortest chain of reads from the entry to one
 * of the area's docs or code files; the count is the number of files read, the entry included.
 * Only files count as reads, so a folder named in a doc is not followed, and only Markdown files
 * are read for further links. An area more than `WALK_READS` reads away, or not reachable at all,
 * gets advice naming the count and the chain: the docs should link to it sooner.
 *
 * It reads only what is in the repo: a path is followed only if its real path (symlinks resolved)
 * stays under the repo's real root, Markdown over `MAX_BYTES` is not read for links, and the walk
 * stops after `MAX_FILES` files, with advice saying so.
 */

export const WALK_READS = 3;
export const ENTRY_FILES = ["CLAUDE.md", "README.md"];
export const MAX_BYTES = 1024 * 1024;
export const MAX_FILES = 5000;

export interface WalkOptions {
  /** Stop after this many files (default `MAX_FILES`). */
  maxFiles?: number;
}

export interface WalkResult {
  entry?: string;
  walks: AreaWalk[];
  /** The file cap was hit before the walk ran out of links. */
  stopped: boolean;
}

export interface AreaWalk {
  area: string;
  /** Where the area is written (the doc map or the config). */
  file: string;
  /** The files read, entry first; empty when no chain reaches the area. */
  chain: string[];
}

/** The repo's real root, symlinks resolved. */
const realRoot = (root: string) => {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
};

/** A regular file whose real path stays inside the repo (a symlink out of it is not followed). */
function inRepoFile(real: string, root: string, rel: string): boolean {
  try {
    const resolved = realpathSync(path.join(root, rel));
    const inside = path.relative(real, resolved);
    if (!inside || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return false;
    return statSync(resolved).isFile();
  } catch {
    return false;
  }
}

/** Percent-decoding that leaves a bad sequence as written. */
function decode(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

const outside = (rel: string) => rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel);

/** Link targets on a line: `[t](target)`, `[t](<target>)`, and either with a "title" after it. */
const LINK = /\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

/** The files a Markdown file points at: its links and backticked paths that name a file in the repo. */
export function pointsAt(root: string, file: string, real = realRoot(root)): string[] {
  const dir = path.posix.dirname(file);
  const out: string[] = [];
  let fenced = false;
  for (const line of readText(path.join(root, file)).split(LINE_BREAK)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const links = [...line.matchAll(LINK)].map((m) => (m[1] ?? m[2])!).filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t) && !t.startsWith("#"));
    const ticked = [...line.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]!);
    for (const raw of [...links.map((l) => l.replace(/[?#].*$/, "")), ...ticked.map((t) => t.replace(/#.*$/, ""))]) {
      const plain = raw.replace(/:\d+(-\d+)?$/, "");
      for (const p of [...new Set([plain, decode(plain)])]) {
        if (!p || /[*?<>{}$|]/.test(p)) continue;
        const candidates = p.startsWith("/") ? [path.posix.normalize(p.slice(1))] : [path.posix.normalize(path.posix.join(dir, p)), path.posix.normalize(p)];
        const hit = candidates.find((c) => !outside(c) && inRepoFile(real, root, c));
        if (hit) {
          if (!out.includes(hit)) out.push(hit);
          break;
        }
      }
    }
  }
  return out;
}

/** The entry file a fresh agent reads first: CLAUDE.md, else README.md (in the repo, not a symlink out of it). */
export function entryFile(root: string, real = realRoot(root)): string | undefined {
  return ENTRY_FILES.find((f) => inRepoFile(real, root, f));
}

const tooBig = (root: string, rel: string) => {
  try {
    return statSync(path.join(root, rel)).size > MAX_BYTES;
  } catch {
    return true;
  }
};

/** The shortest chain of reads from the entry file to each mapped area (breadth first), and whether the file cap stopped the walk. */
export function walk(root: string, config: DocsConfig, opts: WalkOptions = {}): WalkResult {
  const areas = mappedAreas(root, config).flatMap(({ area, file }) => {
    const a = cleanArea(area);
    return a ? [{ area: a, file }] : [];
  });
  const real = realRoot(root);
  const entry = entryFile(root, real);
  if (!entry) return { walks: areas.map(({ area, file }) => ({ area: area.name, file, chain: [] })), stopped: false };
  const max = opts.maxFiles ?? MAX_FILES;
  const parent = new Map<string, string | undefined>([[entry, undefined]]);
  const order: string[] = [];
  let stopped = false;
  for (let queue = [entry]; queue.length && !stopped; ) {
    const next: string[] = [];
    for (const f of queue) {
      if (order.length >= max) {
        stopped = true;
        break;
      }
      order.push(f);
      if (!f.endsWith(".md") || tooBig(root, f)) continue;
      for (const t of pointsAt(root, f, real)) {
        if (parent.has(t)) continue;
        parent.set(t, f);
        next.push(t);
      }
    }
    queue = next;
  }
  const chainTo = (f: string) => {
    const chain: string[] = [];
    for (let at: string | undefined = f; at !== undefined; at = parent.get(at)) chain.unshift(at);
    return chain;
  };
  const walks = areas.map(({ area, file }) => {
    const first = order.find((f) => ownsPath(area.docs, f) || ownsPath(area.code, f));
    return { area: area.name, file, chain: first ? chainTo(first) : [] };
  });
  return { entry, walks, stopped };
}

/** Each mapped area's shortest chain of reads from the entry file. */
export function walkAreas(root: string, config: DocsConfig, opts: WalkOptions = {}): AreaWalk[] {
  return walk(root, config, opts).walks;
}

/**
 * Advice for each area more than `WALK_READS` reads from the entry file, with its chain, and one
 * line per map file naming the areas no chain reaches.
 */
export function checkWalk(root: string, config: DocsConfig, opts: WalkOptions = {}): DocFinding[] {
  const { entry, walks, stopped } = walk(root, config, opts);
  if (!entry) return [];
  const deep: DocFinding[] = walks
    .filter((w) => w.chain.length > WALK_READS)
    .map((w) => ({
      check: "structure",
      advice: true,
      file: w.file,
      message: `area "${w.area}" is ${w.chain.length} reads from ${entry} (${w.chain.join(" → ")}). Link one of its docs from a doc fewer reads in, so a fresh agent finds it in ${WALK_READS} or fewer.`,
    }));
  const lost = new Map<string, string[]>();
  for (const w of walks) if (!w.chain.length) lost.set(w.file, [...(lost.get(w.file) ?? []), w.area]);
  const unreached: DocFinding[] = [...lost].map(([file, names]) => ({
    check: "structure",
    advice: true,
    file,
    message: `${names.length === 1 ? "area" : `${names.length} areas`} ${names.map((n) => `"${n}"`).join(", ")} can't be reached from ${entry} by links or backticked paths. Link their docs from ${entry} or a doc it links to (\`orchid docs walk\` shows every area's reads).`,
  }));
  const cap: DocFinding[] = stopped
    ? [{ check: "structure", advice: true, file: entry, message: `the walk from ${entry} stopped after ${opts.maxFiles ?? MAX_FILES} files, so areas past them may be closer than reported.` }]
    : [];
  return [...cap, ...deep, ...unreached];
}

/** Every area's count and chain, for `orchid docs walk`. */
export function walkReport(root: string, config: DocsConfig): string {
  const { entry, walks, stopped } = walk(root, config);
  if (!entry) return `No ${ENTRY_FILES.join(" or ")} to start from.`;
  if (!walks.length) return "No doc-map areas to walk to.";
  return [...walks
    .map((w) =>
      w.chain.length
        ? `${w.area}: ${w.chain.length} read${w.chain.length === 1 ? "" : "s"} (${w.chain.join(" → ")})${w.chain.length > WALK_READS ? `, over ${WALK_READS}` : ""}`
        : `${w.area}: not reachable from ${entry}`,
    ), ...(stopped ? [`(stopped after ${MAX_FILES} files)`] : [])]
    .join("\n");
}
