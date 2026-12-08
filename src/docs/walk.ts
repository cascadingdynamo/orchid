import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ownsPath } from "../streams/next.js";
import type { DocFinding } from "./docs.js";
import type { DocsConfig } from "./docs-config.js";
import { mappedAreas } from "./hits.js";

/**
 * The cold-agent walk (#101), static: no model calls. A fresh agent starts at the entry file
 * (CLAUDE.md, else README.md) and follows what the docs point at: Markdown links and backticked
 * paths. For each doc-map area, the walk finds the shortest chain of reads from the entry to one
 * of the area's docs or code files; the count is the number of files read, the entry included.
 * Only files count as reads, so a folder named in a doc is not followed, and only Markdown files
 * are read for further links. An area more than `WALK_READS` reads away, or not reachable at all,
 * gets advice naming the count and the chain: the docs should link to it sooner.
 */

export const WALK_READS = 3;
export const ENTRY_FILES = ["CLAUDE.md", "README.md"];

export interface AreaWalk {
  area: string;
  /** Where the area is written (the doc map or the config). */
  file: string;
  /** The files read, entry first; empty when no chain reaches the area. */
  chain: string[];
}

const isFile = (root: string, rel: string) => {
  try {
    return statSync(path.join(root, rel)).isFile();
  } catch {
    return false;
  }
};

/** The files a Markdown file points at: its links and backticked paths that name a file here. */
export function pointsAt(root: string, file: string): string[] {
  const dir = path.posix.dirname(file);
  const out: string[] = [];
  let fenced = false;
  for (const line of readFileSync(path.join(root, file), "utf8").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const links = [...line.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t) && !t.startsWith("#"));
    const ticked = [...line.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]!);
    for (const raw of [...links, ...ticked]) {
      const p = raw.replace(/#.*$/, "").replace(/:\d+(-\d+)?$/, "").replace(/^<|>$/g, "");
      if (!p || /[*?<>{}$|]/.test(p)) continue;
      const candidates = p.startsWith("/") ? [p.slice(1)] : [path.posix.normalize(path.posix.join(dir, p)), path.posix.normalize(p)];
      const hit = candidates.find((c) => !c.startsWith("..") && isFile(root, c));
      if (hit && !out.includes(hit)) out.push(hit);
    }
  }
  return out;
}

/** The entry file a fresh agent reads first: CLAUDE.md, else README.md. */
export function entryFile(root: string): string | undefined {
  return ENTRY_FILES.find((f) => existsSync(path.join(root, f)));
}

/** Each mapped area's shortest chain of reads from the entry file (breadth first). */
export function walkAreas(root: string, config: DocsConfig): AreaWalk[] {
  const areas = mappedAreas(root, config);
  const entry = entryFile(root);
  if (!entry) return areas.map(({ area, file }) => ({ area: area.name, file, chain: [] }));
  const parent = new Map<string, string | undefined>([[entry, undefined]]);
  const order: string[] = [];
  for (let queue = [entry]; queue.length; ) {
    const next: string[] = [];
    for (const f of queue) {
      order.push(f);
      if (!f.endsWith(".md")) continue;
      for (const t of pointsAt(root, f)) {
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
  return areas.map(({ area, file }) => {
    const first = order.find((f) => ownsPath(area.docs ?? [], f) || ownsPath(area.code ?? [], f));
    return { area: area.name, file, chain: first ? chainTo(first) : [] };
  });
}

/**
 * Advice for each area more than `WALK_READS` reads from the entry file, with its chain, and one
 * line per map file naming the areas no chain reaches.
 */
export function checkWalk(root: string, config: DocsConfig): DocFinding[] {
  const entry = entryFile(root);
  if (!entry) return [];
  const walks = walkAreas(root, config);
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
  return [...deep, ...unreached];
}

/** Every area's count and chain, for `orchid docs walk`. */
export function walkReport(root: string, config: DocsConfig): string {
  const entry = entryFile(root);
  if (!entry) return `No ${ENTRY_FILES.join(" or ")} to start from.`;
  const walks = walkAreas(root, config);
  if (!walks.length) return "No doc-map areas to walk to.";
  return walks
    .map((w) =>
      w.chain.length
        ? `${w.area}: ${w.chain.length} read${w.chain.length === 1 ? "" : "s"} (${w.chain.join(" → ")})${w.chain.length > WALK_READS ? `, over ${WALK_READS}` : ""}`
        : `${w.area}: not reachable from ${entry}`,
    )
    .join("\n");
}
