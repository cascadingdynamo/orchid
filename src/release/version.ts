import { LINE_BREAK } from "../text/lines.js";
/**
 * Version numbers computed from Conventional Commits, never typed by hand (a large project's decision
 * 0002, made configurable per project). A scheme is a template of tokens:
 *
 * | token                  | meaning                                                        |
 * |------------------------|----------------------------------------------------------------|
 * | {major} {minor} {patch} | semver numbers; a commit's bump raises one and zeroes those after |
 * | {YYYY} {YY} {MM} {0M} {DD} {0D} {WW} | the release date (calver)                        |
 * | {micro}                | a counter that restarts whenever the date part changes          |
 *
 * "semver" is `{major}.{minor}.{patch}` and "calver" is `{YYYY}.{0M}.{micro}`. Prerelease
 * suffixes (`-beta.2`) come from a separate template, so the core stays comparable.
 */

export type Bump = "major" | "minor" | "patch" | "none";
export const BUMPS: readonly Bump[] = ["major", "minor", "patch", "none"];
const RANK: Record<Bump, number> = { none: 0, patch: 1, minor: 2, major: 3 };

export const SCHEMES: Record<string, string> = { semver: "{major}.{minor}.{patch}", calver: "{YYYY}.{0M}.{micro}" };
const SEMVER_TOKENS = ["major", "minor", "patch"] as const;
const DATE_TOKENS = ["YYYY", "YY", "MM", "0M", "DD", "0D", "WW"] as const;
const TOKENS = new Set<string>([...SEMVER_TOKENS, ...DATE_TOKENS, "micro"]);

export interface BumpRules {
  /** Commit type to bump. Types not listed release nothing. */
  types: Record<string, Bump>;
  /** What a breaking change (`feat!:` or a `BREAKING CHANGE:` footer) does. */
  breaking: Bump;
  /** While {major} is 0, a major bump becomes this ("minor": a common pre-1.0 rule). */
  zeroMajor: "major" | "minor";
}

export interface ParsedCommit {
  sha: string;
  type: string;
  scope?: string;
  breaking: boolean;
  subject: string;
  /** Issues the message names: "#12", "Closes #12", "(#12)". */
  issues: number[];
}

const HEADER = /^([a-z]+)(?:\(([^)]+)\))?(!)?: (.+)$/;

/** A Conventional Commit, or undefined for merges and messages that are not one. */
export function parseCommit(sha: string, message: string): ParsedCommit | undefined {
  const lines = message.replace(/\r/g, "").split(LINE_BREAK);
  const subject = lines.find((l) => l.trim())?.trim() ?? "";
  if (/^Merge /.test(subject)) return undefined;
  const m = HEADER.exec(subject);
  if (!m) return undefined;
  const breaking = Boolean(m[3]) || lines.some((l) => /^BREAKING[ -]CHANGE: /.test(l));
  const issues = [...new Set([...message.matchAll(/(?:^|[\s(])#(\d+)\b/g)].map((x) => Number(x[1])))];
  return { sha, type: m[1]!, scope: m[2], breaking, subject: m[4]!.trim(), issues };
}

/** The largest bump the commits call for. */
export function bumpFor(commits: ParsedCommit[], rules: BumpRules): Bump {
  let out: Bump = "none";
  for (const c of commits) {
    const b = c.breaking && RANK[rules.breaking] > RANK[rules.types[c.type] ?? "none"] ? rules.breaking : (rules.types[c.type] ?? "none");
    if (RANK[b] > RANK[out]) out = b;
  }
  return out;
}

/** Commits that release something on their own. */
export function releasable(commits: ParsedCommit[], rules: BumpRules): ParsedCommit[] {
  return commits.filter((c) => (c.breaking && rules.breaking !== "none") || (rules.types[c.type] ?? "none") !== "none");
}

export function schemeTemplate(scheme: string): string {
  return SCHEMES[scheme] ?? scheme;
}

function tokens(template: string): string[] {
  return [...template.matchAll(/\{([A-Za-z0-9]+)\}/g)].map((m) => m[1]!);
}

/** Why a scheme template cannot work, or undefined. */
export function schemeProblem(scheme: string): string | undefined {
  const t = schemeTemplate(scheme);
  const list = tokens(t);
  const unknown = list.filter((x) => !TOKENS.has(x));
  if (unknown.length) return `unknown token(s) ${unknown.map((x) => `{${x}}`).join(", ")} in "${t}"; use {major} {minor} {patch} {micro} {YYYY} {YY} {MM} {0M} {DD} {0D} {WW}`;
  if (!list.length) return `"${t}" has no tokens`;
  if (new Set(list).size !== list.length) return `"${t}" repeats a token`;
  const semver = list.some((x) => (SEMVER_TOKENS as readonly string[]).includes(x));
  const date = list.some((x) => (DATE_TOKENS as readonly string[]).includes(x));
  if (!semver && !list.includes("micro")) return `"${t}" needs {major}, {minor}, {patch} or {micro}, or two releases in one period would get the same version`;
  if (date && semver) return `"${t}" mixes date and semver tokens; use one kind, with {micro} for calver`;
  if (/[{}]/.test(t.replace(/\{[A-Za-z0-9]+\}/g, ""))) return `"${t}" has a stray brace`;
  return undefined;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The token values of a version written in this scheme, or undefined when it does not fit. */
export function parseVersion(scheme: string, version: string): Record<string, number> | undefined {
  const t = schemeTemplate(scheme);
  const names: string[] = [];
  const source = t
    .split(/(\{[A-Za-z0-9]+\})/)
    .map((part) => {
      const m = /^\{([A-Za-z0-9]+)\}$/.exec(part);
      if (!m) return escape(part);
      names.push(m[1]!);
      return m[1] === "0M" || m[1] === "0D" ? "(\\d{2})" : m[1] === "YYYY" ? "(\\d{4})" : "(0|[1-9]\\d*)";
    })
    .join("");
  const m = new RegExp(`^${source}$`).exec(version);
  if (!m) return undefined;
  return Object.fromEntries(names.map((n, i) => [n, Number(m[i + 1])]));
}

function render(scheme: string, values: Record<string, number>): string {
  return schemeTemplate(scheme).replace(/\{([A-Za-z0-9]+)\}/g, (_, n: string) => {
    const v = values[n] ?? 0;
    return n === "0M" || n === "0D" ? String(v).padStart(2, "0") : String(v);
  });
}

/** ISO week number. */
function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - start.getTime()) / 86_400_000 + 1) / 7);
}

function dateValues(now: Date): Record<string, number> {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const d = now.getUTCDate();
  return { YYYY: y, YY: y % 100, MM: m, "0M": m, DD: d, "0D": d, WW: isoWeek(now) };
}

/**
 * The next version in `scheme` after `latest` (null: no release yet, so `initial`). Semver tokens
 * follow `bump` (zeroMajor applies while {major} is 0; a bump to a token the scheme lacks raises
 * the lowest one it has). Date tokens take `now`, and {micro} counts within a period.
 */
export function nextVersion(scheme: string, latest: string | null, bump: Bump, opts: { now: Date; initial: string; zeroMajor: "major" | "minor" }): string {
  const list = tokens(schemeTemplate(scheme));
  const dates = list.filter((x) => (DATE_TOKENS as readonly string[]).includes(x));
  if (dates.length) {
    const today = dateValues(opts.now);
    const prev = latest ? parseVersion(scheme, latest) : undefined;
    if (latest && !prev) throw new Error(`The latest version ${latest} does not fit the scheme "${schemeTemplate(scheme)}".`);
    const samePeriod = prev && dates.every((x) => prev[x] === today[x]);
    return render(scheme, { ...today, micro: samePeriod ? (prev.micro ?? 0) + 1 : 0 });
  }
  if (!latest) {
    if (!parseVersion(scheme, opts.initial)) throw new Error(`The initial version ${opts.initial} does not fit the scheme "${schemeTemplate(scheme)}".`);
    return opts.initial;
  }
  const prev = parseVersion(scheme, latest);
  if (!prev) throw new Error(`The latest version ${latest} does not fit the scheme "${schemeTemplate(scheme)}".`);
  if (bump === "none") throw new Error("Nothing to bump.");
  const has = SEMVER_TOKENS.filter((x) => list.includes(x));
  if (!has.length) return render(scheme, { ...prev, micro: (prev.micro ?? 0) + 1 });
  let want: Bump = bump;
  if (want === "major" && has.includes("major") && prev.major === 0 && opts.zeroMajor === "minor") want = "minor";
  let at = SEMVER_TOKENS.indexOf(want as (typeof SEMVER_TOKENS)[number]);
  if (!has.includes(SEMVER_TOKENS[at]!)) {
    const lower = has.filter((x) => SEMVER_TOKENS.indexOf(x) > at);
    at = SEMVER_TOKENS.indexOf((lower[0] ?? has.at(-1))!);
  }
  const next: Record<string, number> = { ...prev };
  SEMVER_TOKENS.forEach((name, i) => {
    if (!has.includes(name)) return;
    if (i === at) next[name] = (prev[name] ?? 0) + 1;
    else if (i > at) next[name] = 0;
  });
  if (list.includes("micro")) next.micro = 0;
  return render(scheme, next);
}

/** Compare two versions in the same scheme: negative, 0 or positive. */
export function compareVersions(scheme: string, a: string, b: string): number {
  const x = parseVersion(scheme, a);
  const y = parseVersion(scheme, b);
  if (!x || !y) return a.localeCompare(b);
  for (const n of tokens(schemeTemplate(scheme))) {
    const d = (x[n] ?? 0) - (y[n] ?? 0);
    if (d) return d;
  }
  return 0;
}

export interface PrereleaseConfig {
  /** Template appended to the version: {channel} and {n} (the count within that channel). */
  suffix: string;
  /** Channels `--pre` accepts. An empty list turns prereleases off. */
  channels: string[];
}

/** The prerelease suffix of `full` given its core `version`, as {channel, n}, or undefined. */
export function parsePrerelease(pre: PrereleaseConfig, suffix: string): { channel: string; n: number } | undefined {
  const parts = pre.suffix.split(/(\{channel\}|\{n\})/);
  const names: string[] = [];
  const source = parts
    .map((p) => {
      if (p === "{channel}") return names.push("channel"), "([A-Za-z][A-Za-z0-9]*)";
      if (p === "{n}") return names.push("n"), "(\\d+)";
      return escape(p);
    })
    .join("");
  const m = new RegExp(`^${source}$`).exec(suffix);
  if (!m) return undefined;
  const v = Object.fromEntries(names.map((n, i) => [n, m[i + 1]!]));
  return { channel: v.channel ?? "", n: Number(v.n ?? 1) };
}

export function renderPrerelease(pre: PrereleaseConfig, channel: string, n: number): string {
  return pre.suffix.replace("{channel}", channel).replace("{n}", String(n));
}

/** Split "1.2.0-beta.3" into the core and the suffix, by the scheme. */
export function splitVersion(scheme: string, full: string): { core: string; suffix: string } | undefined {
  for (let i = full.length; i > 0; i--) {
    if (parseVersion(scheme, full.slice(0, i))) return { core: full.slice(0, i), suffix: full.slice(i) };
  }
  return undefined;
}
