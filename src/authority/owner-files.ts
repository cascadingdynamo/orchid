import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * The files Orchid reads as the owner's direction, as one list (#343, #317 class 5: one rule in
 * several places). The roadmap is wherever the config's `roadmap` key says; every reader of it
 * (roadmapPath) and every check of an agent's write (src/authority/paths.ts, bash.ts) takes it
 * from here, so what Orchid plans from and what it protects can't name two different files.
 * Before, the readers used the configured path and the protected list hard-coded ROADMAP.md, so a
 * project with `"roadmap": "docs/ROADMAP.md"` left its roadmap open to an agent's shell.
 *
 * Nothing here imports the config module: it imports the protected paths, so the config file is
 * read as raw JSON, through the same reading of `roadmap` (roadmapRel) the loaded config gets.
 */

/** Where the roadmap is when the config names none, and the name protected in every project. */
export const DEFAULT_ROADMAP = "ROADMAP.md";
/** The config file, at the top of a checkout. */
export const CONFIG_NAME = "orchid.config.json";

/** The owner-direction files, relative to a checkout with `/`. */
export interface OwnerFiles {
  /**
   * The roadmap files whose purpose section is the owner's: the configured one, and ROADMAP.md
   * at the top in every project (Orchid's own texts and `orchid adopt` name it), never fewer.
   */
  roadmaps: readonly string[];
}

/** The config's `roadmap` value as a path relative to the checkout, with `/`: the default when it names none. */
export function roadmapRel(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") return DEFAULT_ROADMAP;
  const rel = path.posix.normalize(value.split(path.sep).join("/"));
  return rel.startsWith("./") ? rel.slice(2) : rel;
}

/**
 * Why the config's `roadmap` value can't be the roadmap, or undefined: it must be a path inside
 * the checkout, relative to its top. An absolute or escaping path would be read from one place and
 * protected (by its path in a checkout) at none.
 */
export function roadmapProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") return "roadmap must name a file, such as ROADMAP.md or docs/ROADMAP.md";
  const rel = roadmapRel(value);
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || rel === "." || rel === ".." || rel.startsWith("../")) {
    return `roadmap (${value}) must be a file inside the project, written relative to its top, such as docs/ROADMAP.md`;
  }
  return undefined;
}

/** THE path of the roadmap Orchid reads, for every reader: the config's `roadmap` under `root`. */
export function roadmapPath(root: string, config: { roadmap?: unknown }): string {
  return path.join(root, roadmapRel(config.roadmap));
}

/** The owner-direction files a config names (#343). */
export function ownerFiles(config: { roadmap?: unknown } | undefined): OwnerFiles {
  // A value loadConfig refuses is read by no one (Orchid stops on it): the default list.
  const configured = roadmapProblem(config?.roadmap) ? DEFAULT_ROADMAP : roadmapRel(config?.roadmap);
  return { roadmaps: [...new Set([configured, DEFAULT_ROADMAP])] };
}

/** The default list: a project with no config, or one Orchid can't read. */
export const DEFAULT_OWNER_FILES: OwnerFiles = ownerFiles(undefined);

const cache = new Map<string, { stamp: string; files: OwnerFiles }>();

/**
 * The owner-direction files of the main checkout at `root`, from its config (only the owner
 * changes it there, and `roadmap` is an owner key in a worktree's): what every check of an agent's
 * write protects. Read again when the file changes; a config that is missing or not JSON gives
 * the default list, as Orchid's own readers would then read ROADMAP.md.
 */
export function ownerDirection(root: string): OwnerFiles {
  const file = path.join(root, CONFIG_NAME);
  let stamp: string;
  try {
    const s = statSync(file);
    stamp = `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return DEFAULT_OWNER_FILES;
  }
  const known = cache.get(root);
  if (known && known.stamp === stamp) return known.files;
  let files = DEFAULT_OWNER_FILES;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) files = ownerFiles(raw as { roadmap?: unknown });
  } catch {
    // Not JSON: the default list.
  }
  cache.set(root, { stamp, files });
  return files;
}
