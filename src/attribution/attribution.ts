import { baseRefs } from "../git/refs.js";
import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { writeProtected } from "../authority/protected-write.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Credit lines in commits, pull requests and releases, behind two switches (owner, 2026-12-05):
 * - `attribution.claude`: Claude Code's own lines (a Co-Authored-By trailer, "Generated with
 *   Claude Code", the claude.ai session link). Claude Code writes them, so Orchid steers them
 *   through the project's .claude/settings.json `attribution` key.
 * - `attribution.orchid`: the "via Orchid" line Orchid adds to PRs and releases it creates.
 * Both default to on. With one off, matching lines on a branch are flagged (gate `attribution`).
 */

export interface AttributionConfig {
  claude: boolean;
  orchid: boolean;
}

export const DEFAULT_ATTRIBUTION: AttributionConfig = { claude: true, orchid: true };

/** The line Orchid adds to the PRs and releases it creates while `attribution.orchid` is on. */
export const VIA_ORCHID = "via Orchid";

export function attributionConfig(raw: unknown, file = "orchid.config.json"): AttributionConfig {
  if (raw === undefined) return { ...DEFAULT_ATTRIBUTION };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: attribution must be {"claude": true|false, "orchid": true|false}`);
  const out = { ...DEFAULT_ATTRIBUTION, ...(raw as Partial<AttributionConfig>) };
  for (const key of ["claude", "orchid"] as const) {
    if (typeof out[key] !== "boolean") throw new Error(`${file}: attribution.${key} must be true or false`);
  }
  return out;
}

/** `text` with the "via Orchid" line at the end when the switch is on (once). */
export function withViaOrchid(text: string, a: Pick<AttributionConfig, "orchid">): string {
  if (!a.orchid || ORCHID_LINE.test(text)) return text;
  return text.trim() ? `${text.trimEnd()}\n\n${VIA_ORCHID}` : VIA_ORCHID;
}

// ---- Claude Code's setting --------------------------------------------------------------------

/**
 * What Claude Code's `attribution` key should hold: none of its lines when the switch is off
 * (empty strings and no session link, which Claude Code versions before `attribution: false`
 * also read), and no key at all when it is on, so Claude Code's own default applies.
 */
export function claudeAttributionSetting(a: Pick<AttributionConfig, "claude">): Record<string, unknown> | undefined {
  return a.claude ? undefined : { commit: "", pr: "", sessionUrl: false };
}

/** Claude Code settings with `attribution` set to match the switch; everything else is kept. */
export function applyClaudeAttribution(settings: Record<string, unknown>, a: Pick<AttributionConfig, "claude">): Record<string, unknown> {
  const want = claudeAttributionSetting(a);
  const { attribution: _drop, ...rest } = settings;
  return want ? { ...rest, attribution: want } : rest;
}

const SETTINGS = (root: string) => path.join(root, ".claude", "settings.json");

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** Write the project's .claude/settings.json `attribution` to match; true when the file changed. */
export function syncClaudeAttribution(root: string, a: Pick<AttributionConfig, "claude">): boolean {
  const file = SETTINGS(root);
  const before = readJson(file);
  const after = applyClaudeAttribution(before, a);
  if (JSON.stringify(after) === JSON.stringify(before)) return false;
  writeProtected(file, JSON.stringify(after, null, 2) + "\n", root);
  return true;
}

/** Why the project's .claude/settings.json does not match `attribution.claude`, or undefined. */
export function claudeAttributionProblem(root: string, a: Pick<AttributionConfig, "claude">): string | undefined {
  let settings: Record<string, unknown>;
  try {
    settings = readJson(SETTINGS(root));
  } catch {
    return ".claude/settings.json is not valid JSON";
  }
  const have = settings.attribution;
  const want = claudeAttributionSetting(a);
  if (!want) return have === undefined ? undefined : "attribution.claude is on, but .claude/settings.json sets Claude Code's attribution";
  const off = have === false || (typeof have === "object" && have !== null && (have as { commit?: unknown }).commit === "" && (have as { pr?: unknown }).pr === "");
  return off ? undefined : "attribution.claude is off, but .claude/settings.json lets Claude Code add its credit lines";
}

// ---- finding credit lines ---------------------------------------------------------------------

const CLAUDE_LINES = [/^\s*Co-Authored-By:.*(?:anthropic\.com|\bClaude\b)/i, /Generated with \[?Claude Code\]?/i, /^\s*Claude-Session:/i, /claude\.ai\/code\/session_/i];
const ORCHID_LINE = /^\s*via Orchid\s*$/im;

export interface CreditLine {
  /** Which switch the line belongs to. */
  switch: "claude" | "orchid";
  /** 1-based line number in the text. */
  line: number;
  text: string;
}

/** Credit lines in `text` whose switch is off. */
export function creditLines(text: string, a: AttributionConfig): CreditLine[] {
  const out: CreditLine[] = [];
  text.split(LINE_BREAK).forEach((l, i) => {
    if (!a.claude && CLAUDE_LINES.some((re) => re.test(l))) out.push({ switch: "claude", line: i + 1, text: l.trim() });
    else if (!a.orchid && new RegExp(ORCHID_LINE.source, "i").test(l)) out.push({ switch: "orchid", line: i + 1, text: l.trim() });
  });
  return out;
}

export interface CommitCreditLine extends CreditLine {
  commit: string;
  subject: string;
}

/** Credit lines whose switch is off in the commit messages the branch in `cwd` adds. */
export function branchCreditLines(cwd: string, a: AttributionConfig, base?: string): CommitCreditLine[] {
  if (a.claude && a.orchid) return [];
  const git = (...args: string[]) => {
    try {
      return execGit(["-C", cwd, ...args], { cwd: cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return "";
    }
  };
  const mergeBase = baseRefs(base).map((b) => git("merge-base", "HEAD", b).trim()).find(Boolean);
  if (!mergeBase) return [];
  const out: CommitCreditLine[] = [];
  for (const entry of git("log", "--format=%H%x00%B%x01", `${mergeBase}..HEAD`).split("\x01")) {
    const [sha, body] = entry.trim().split("\x00");
    if (!sha || body === undefined) continue;
    const subject = body.split(LINE_BREAK)[0]!.trim();
    for (const c of creditLines(body, a)) out.push({ ...c, commit: sha, subject });
  }
  return out;
}

/** The fix for a credit line, in one sentence. */
export function creditFix(c: Pick<CreditLine, "switch">): string {
  return c.switch === "claude"
    ? "attribution.claude is off: reword the commit without the line (git commit --amend, or a rebase before the PR). orchid init sets Claude Code's attribution setting so new commits leave it out."
    : "attribution.orchid is off: remove the line.";
}
