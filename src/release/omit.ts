import { existsSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { orchidUserDir } from "../setup/env.js";

/**
 * Words the changelog and release notes never print. Old commit titles cannot be rewritten, so a
 * name in one is replaced where Orchid renders it: changelog entries, GitHub release notes and the
 * release PR body all come through `omitter`. The list is the user's, kept outside every repository
 * (release.json in Orchid's user folder), so the names it hides are never committed anywhere.
 */

/** What a matched word becomes. The entry stays; only the name goes. */
export const OMITTED = "another project";

/** Why `release.omit` is unusable, or undefined when it is a list of valid patterns. */
export function omitProblem(list: unknown, where: string): string | undefined {
  if (!Array.isArray(list)) return `${where} must be a list of words or regular expressions`;
  for (const p of list) {
    if (typeof p !== "string" || !p.trim()) return `${where} entries must be non-empty strings`;
    try {
      new RegExp(p, "iu");
    } catch (err) {
      return `${where}: "${p}" is not a valid regular expression (${(err as Error).message})`;
    }
    if (new RegExp(`(?:${p})`, "iu").test("")) return `${where}: "${p}" matches empty text, so it would match everywhere`;
  }
  return undefined;
}

/**
 * A function that replaces each listed word or pattern (case-insensitive, whole words only) with
 * "another project" and tidies what is left: "the X app" reads "another project app", and no
 * doubled spaces remain. With an empty list it returns the text unchanged.
 */
export function omitter(patterns: readonly string[]): (text: string) => string {
  if (!patterns.length) return (text) => text;
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${patterns.map((p) => `(?:${p})`).join("|")})(?![\\p{L}\\p{N}_])`, "giu");
  return (text) => {
    if (!re.test(text)) return text;
    re.lastIndex = 0;
    return text
      .replace(re, OMITTED)
      .replace(/\b(a|an|the)\s+another project\b/gi, (_all, article: string) => (article[0] === article[0]!.toUpperCase() ? "Another project" : OMITTED))
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+([,.;:!?)])/g, "$1");
  };
}

/** The user-level release settings file: ~/.config/orchid/release.json (see `orchidUserDir`). */
export function userReleaseFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(orchidUserDir(env), "release.json");
}

/** `changelog.omit` from the user-level release.json: [] when the file or key is absent; throws on a bad file. */
export function userOmitList(env: NodeJS.ProcessEnv = process.env): string[] {
  const file = userReleaseFile(env);
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readRegularFile(file, PROJECT_FILE_MAX));
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file} must hold a JSON object`);
  const list = (raw as { changelog?: { omit?: unknown } }).changelog?.omit;
  if (list === undefined) return [];
  const problem = omitProblem(list, `${file}: changelog.omit`);
  if (problem) throw new Error(problem);
  return list as string[];
}
