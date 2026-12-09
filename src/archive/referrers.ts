import { closeSync, lstatSync, openSync, readdirSync, readlinkSync, readSync } from "node:fs";
import path from "node:path";
import { execGit } from "../git/daemon-git.js";
import { LINE_BREAK, readText as readLfText } from "../text/lines.js";

/**
 * What in the repo points at a path about to be archived (#98). Archiving moves a file, and
 * anything that names its old place breaks without a word, so the approval card lists it first.
 *
 * Smallest form: one bounded pass over the project's files as git lists them (tracked, plus
 * untracked ones it doesn't ignore, so dist/ or .venv/ are skipped when ignored; a walk of the
 * folder when there is no git), never .git, node_modules, Orchid's own .orchid or the archive
 * folder, reading
 * - Markdown and HTML links in .md and .html files, resolved from the file that holds them;
 * - `./` and `../` paths in any text file, resolved from the file that holds them;
 * - symlinks whose target is the path;
 * - config files (JSON, YAML, TOML, .env-style, package.json scripts, CI workflows) that mention
 *   the path's repo-relative form or its file name.
 * Places Orchid cannot see (cron jobs, systemd units, other repos) are named on the card instead.
 */

export type ReferrerKind = "link" | "relative path" | "symlink" | "config";

export interface Referrer {
  /** The file that points at it, project-relative. */
  file: string;
  /** 1-based; none for a symlink. */
  line?: number;
  kind: ReferrerKind;
  /** Which of the archived paths it points at. */
  target: string;
  /** A config line that names only the file name, not the path: it may mean another file of that name. */
  byName?: boolean;
}

export interface Referrers {
  /** The first ones found, at most STORED. */
  list: Referrer[];
  /** How many were found in all. */
  total: number;
  /** How many files were read. */
  searched: number;
  /** The search stopped at its file or time limit, so there may be more. */
  truncated: boolean;
}

/** How far one search goes: files read and milliseconds spent. */
export interface ReferrerLimits {
  files: number;
  ms: number;
}

export const LIMITS: ReferrerLimits = { files: 20_000, ms: 2_000 };

const SKIP = new Set([".git", "node_modules", ".orchid"]);
const ARCHIVE = ".archive";
const MAX_BYTES = 1_000_000;
/** A file with a NUL byte in its first 8 KB is binary and not read. */
const SNIFF = 8192;
const STORED = 50;
/** How many the approval card lists; the rest are counted. */
export const SHOWN = 10;

const DOC = /\.(md|markdown|mdx|html?)$/i;
const CONFIG = /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|properties)$/i;
const isConfig = (rel: string) => CONFIG.test(rel) || /(^|\/)\.env(\.[^/]*)?$/.test(rel) || /(^|\/)[^/]*\.env$/.test(rel);

/** `[text](target)`, `![alt](target)`, `[ref]: target`, `href="target"`, `src="target"`. */
const LINKS = [/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, /^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/g, /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi];
/** A `./` or `../` path in any text. */
const RELATIVE = /(?:^|[\s"'`(=,:[])(\.\.?\/[^\s"'`),;\]]+)/g;

const slash = (p: string) => p.split(path.sep).join("/");

/** Whether `rel` is one of the archived paths or inside one; that path, or undefined. */
function hit(rel: string, targets: string[]): string | undefined {
  return targets.find((t) => rel === t || rel.startsWith(`${t}/`));
}

/** A link's target as a project-relative path, or undefined for a URL or an anchor. */
function resolveLink(from: string, link: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("#") || link.startsWith("//")) return undefined;
  let bare = link.replace(/[?#].*$/, "");
  try {
    bare = decodeURIComponent(bare);
  } catch {
    // Not percent-encoded as it claims: keep it as written.
  }
  if (!bare) return undefined;
  const joined = bare.startsWith("/") ? path.posix.normalize(bare.slice(1)) : path.posix.join(path.posix.dirname(from), bare);
  return joined.startsWith("../") ? undefined : joined.replace(/\/$/, "");
}

/** The name, or the repo-relative path, as a whole word on the line: `setup.md` but not `setups.md`. */
function mentions(line: string, needle: string): boolean {
  for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
    const before = line[at - 1];
    const after = line[at + needle.length];
    if ((before === undefined || !/[\w.-]/.test(before)) && (after === undefined || !/[\w-]/.test(after) || (after === "." && !/\w/.test(line[at + needle.length + 1] ?? "")))) return true;
  }
  return false;
}

function referrersIn(rel: string, text: string, targets: string[]): Referrer[] {
  const out: Referrer[] = [];
  const doc = DOC.test(rel);
  const config = isConfig(rel);
  const lines = text.split(LINE_BREAK);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const at = (kind: ReferrerKind, target: string) => out.push({ file: rel, line: i + 1, kind, target });
    let found: string | undefined;
    if (doc) {
      for (const re of LINKS) {
        for (const m of line.matchAll(re)) {
          const to = resolveLink(rel, m[1]!);
          found = to === undefined ? undefined : hit(to, targets);
          if (found) break;
        }
        if (found) break;
      }
      if (found) {
        at("link", found);
        continue;
      }
    }
    for (const m of line.matchAll(RELATIVE)) {
      const to = path.posix.join(path.posix.dirname(rel), m[1]!.replace(/[.:]+$/, "")).replace(/\/$/, "");
      found = to.startsWith("../") ? undefined : hit(to, targets);
      if (found) break;
    }
    if (found) {
      at("relative path", found);
      continue;
    }
    if (config) {
      found = targets.find((t) => mentions(line, t));
      if (found) at("config", found);
      else {
        found = targets.find((t) => mentions(line, path.posix.basename(t)));
        if (found) out.push({ file: rel, line: i + 1, kind: "config", target: found, byName: true });
      }
    }
  }
  return out;
}

/** The project's files, project-relative: git's tracked and not-ignored untracked files, or a walk without git. */
function projectFiles(root: string): string[] {
  try {
    const out = execGit(["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
    return [...new Set(out.split("\0").filter(Boolean))].sort();
  } catch {
    const files: string[] = [];
    const walk = (dir: string) => {
      let names: string[];
      try {
        names = readdirSync(path.join(root, dir)).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (SKIP.has(name) || files.length >= 200_000) continue;
        const rel = dir ? `${dir}/${name}` : name;
        let dirent = false;
        try {
          dirent = lstatSync(path.join(root, rel)).isDirectory();
        } catch {
          continue;
        }
        if (dirent) walk(rel);
        else files.push(rel);
      }
    };
    walk("");
    return files;
  }
}

/** The text of a file, or undefined when it is binary (a NUL in its first 8 KB) or unreadable. */
function readText(full: string): string | undefined {
  try {
    const fd = openSync(full, "r");
    try {
      const head = Buffer.alloc(SNIFF);
      const n = readSync(fd, head, 0, SNIFF, 0);
      if (head.subarray(0, n).includes(0)) return undefined;
    } finally {
      closeSync(fd);
    }
    return readLfText(full);
  } catch {
    return undefined;
  }
}

/**
 * Everything in the project at `root` that points at one of `paths` (project-relative, as
 * checkPaths returns them). Bounded: files under 1 MB, at most `limits.files` of them and for at
 * most `limits.ms`; past either the result is `truncated`. The first 50 referrers are kept with
 * the total count.
 */
export function findReferrers(root: string, paths: string[], limits: ReferrerLimits = LIMITS): Referrers {
  const targets = paths.map((p) => slash(p).replace(/\/$/, ""));
  const list: Referrer[] = [];
  let total = 0;
  let searched = 0;
  let truncated = false;
  const add = (r: Referrer) => {
    total++;
    if (list.length < STORED) list.push(r);
  };
  const deadline = Date.now() + limits.ms;
  for (const rel of projectFiles(root)) {
    const parts = rel.split("/");
    if (parts.some((p) => SKIP.has(p)) || parts[0] === ARCHIVE || hit(rel, targets)) continue;
    if (searched >= limits.files || Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const full = path.join(root, rel);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue; // tracked but gone from disk
    }
    if (st.isSymbolicLink()) {
      let link: string;
      try {
        link = slash(readlinkSync(full));
      } catch {
        continue;
      }
      const to = path.isAbsolute(link) ? slash(path.relative(root, link)) : path.posix.join(path.posix.dirname(rel), link);
      const found = to.startsWith("../") ? undefined : hit(to.replace(/\/$/, ""), targets);
      if (found) add({ file: rel, kind: "symlink", target: found });
      continue;
    }
    if (!st.isFile() || st.size > MAX_BYTES) continue;
    searched++;
    const text = readText(full);
    if (text === undefined) continue;
    for (const r of referrersIn(rel, text, targets)) add(r);
  }
  return { list, total, searched, truncated };
}

/**
 * The approval card's lines: what points at the paths (at most SHOWN, then a count of the rest),
 * or that nothing in the repo does; then, always, the places Orchid cannot look.
 */
export function referrersText(found: Referrers, several = false): string {
  const it = several ? "them" : "it";
  const outside = `Orchid can't see cron jobs, systemd units or other repos; check those for ${it} yourself.`;
  const partial = found.truncated ? [`Searched the first ${found.searched.toLocaleString("en-US")} files only; there may be more references.`] : [];
  if (!found.total) return [...(found.truncated ? [] : ["No references found in the repo."]), ...partial, outside].join("\n");
  const head = found.total === 1 ? `1 place in the repo points at ${it} and breaks when ${it} moves:` : `${found.total} places in the repo point at ${it} and break when ${it} moves:`;
  const rows = found.list.slice(0, SHOWN).map((r) => `- ${code(r.file)}${r.line ? `:${r.line}` : ""} (${r.kind}${r.byName ? ", by file name only" : ""}${several ? ` to ${code(r.target)}` : ""})`);
  const rest = found.total - rows.length;
  return [head, ...rows, ...(rest > 0 ? [`and ${rest} more`] : []), ...partial, outside].join("\n");
}

/** A path in backticks, so Discord shows it as written: Markdown in a file name is not read as Markdown. */
const code = (p: string) => `\`${p.replace(/`/g, "'")}\``;
