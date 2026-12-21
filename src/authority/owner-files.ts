import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { StampCache, stampEntries } from "../fs/stamp-cache.js";
import { trustedConfig } from "./trusted-config.js";
import { toLf } from "../text/lines.js";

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

const RELEASE_START = "<!-- orchid:release -->";
const RELEASE_END = "<!-- /orchid:release -->";

/** Release decisions in the roadmap. Empty means absent, undefined means the markers disagree. */
export function releaseBlock(raw: string): string | undefined {
  const text = toLf(raw);
  const start = text.indexOf(RELEASE_START);
  const end = text.indexOf(RELEASE_END);
  if (start < 0 && end < 0) return "";
  if (start < 0 || end < start || start !== text.lastIndexOf(RELEASE_START) || end !== text.lastIndexOf(RELEASE_END)) return undefined;
  if (text[start + RELEASE_START.length] !== "\n" || text[end - 1] !== "\n") return undefined;
  return text.slice(start, end + RELEASE_END.length);
}

/** The owner-direction files, relative to a checkout with `/`. */
export interface OwnerFiles {
  /**
   * The roadmap files whose purpose section is the owner's: the configured one, and ROADMAP.md
   * at the top in every project (Orchid's own texts and `orchid adopt` name it), never fewer.
   */
  roadmaps: readonly string[];
}

/**
 * The config's `roadmap` value as one path: relative to the checkout with `/`, or, when the owner
 * wrote an absolute path, that path normalized. The default when it names none.
 */
export function roadmapRel(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") return DEFAULT_ROADMAP;
  if (path.isAbsolute(value)) return path.normalize(value);
  const rel = path.posix.normalize(value.split(path.sep).join("/"));
  return rel.startsWith("./") ? rel.slice(2) : rel;
}

/** THE path of the roadmap Orchid reads, for every reader: the config's `roadmap` from `root`. */
export function roadmapPath(root: string, config: { roadmap?: unknown }): string {
  return path.resolve(root, roadmapRel(config.roadmap));
}

/**
 * The owner-direction files a config names, for the checkout at `root` (#343). A roadmap the owner
 * put outside the project (their own config may say anything, test/daemon/confine.test.ts) is no
 * path in a checkout, so it is not on this list: see docs/decisions/2026-12-09-owner-direction-files-are-one-list.md.
 */
export function ownerFiles(config: { roadmap?: unknown } | undefined, root: string): OwnerFiles {
  const rel = path.relative(root, roadmapPath(root, config ?? {})).split(path.sep).join("/");
  const inside = rel !== "" && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel);
  return { roadmaps: [...new Set([...(inside ? [rel] : []), DEFAULT_ROADMAP])] };
}

/** The default list: a project with no config, or one Orchid can't read. */
export const DEFAULT_OWNER_FILES: OwnerFiles = { roadmaps: [DEFAULT_ROADMAP] };

const lists = new StampCache<OwnerFiles>("owner-direction files");

/**
 * The owner-direction files of the main checkout at `root`, from its config (only the owner
 * changes it there, and `roadmap` is an owner key in a worktree's): what every check of an agent's
 * write protects. Read again when the file changes; a config that is missing or not JSON gives
 * the default list, as Orchid's own readers would then read ROADMAP.md.
 */
export function ownerDirection(root: string): OwnerFiles {
  // While a watch over this checkout runs here, `roadmap` is the owner-approved one, never a
  // config rewritten between its looks (src/authority/trusted-config.ts).
  const trusted = trustedConfig(root);
  if (trusted) return ownerFiles(trusted.config, root);
  const file = path.join(root, CONFIG_NAME);
  return lists.get(root, () => stampEntries([file]), () => {
    let text: string;
    try {
      text = readRegularFile(file, PROJECT_FILE_MAX);
    } catch {
      return DEFAULT_OWNER_FILES;
    }
    try {
      const raw = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
      return raw && typeof raw === "object" && !Array.isArray(raw) ? ownerFiles(raw as { roadmap?: unknown }, root) : DEFAULT_OWNER_FILES;
    } catch {
      return DEFAULT_OWNER_FILES;
    }
  });
}
