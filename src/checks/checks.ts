import { baseRefs } from "../git/refs.js";
import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gateMode, type Enforcement, type OrchidConfig } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import { fileAt } from "../maintenance/diff.js";
import { GENERATED_OUTPUT } from "../maintenance/health-config.js";
import { catalogFiles } from "../reuse/catalog.js";
import { ownsPath } from "../streams/next.js";
import type { BoundaryRule, PatternRule } from "./rules.js";

export { DEFAULT_CHECKS, PATTERN_PRESETS, type BoundaryRule, type ChecksConfig, type PatternRule } from "./rules.js";

/**
 * Checks on what a branch adds (design: "make duplicates hard to land"). Three kinds, each
 * its own gate so each can move from warn to block on its own:
 * - patterns: project rules as regular expressions on added lines, such as "no raw hex
 *   colours outside the tokens file" or "no inline SVG outside the icons file";
 * - duplicates: a block of added code that already exists elsewhere;
 * - boundaries: imports a module may not make, and imports into another open stream's area.
 * Every rule can list opt-outs, each with a reason; an opt-out that no longer matches is
 * reported, so the list only shrinks.
 */

export interface Finding {
  gate: "patterns" | "duplicates" | "boundaries";
  rule: string;
  file: string;
  line: number;
  text: string;
  message: string;
  /** What the finding is about, without its line number: the same spot keeps the same fingerprint as lines move. */
  spot: string;
}

export interface CheckResult {
  findings: Finding[];
  /** Opt-outs that matched nothing and should be deleted. */
  stale: string[];
  files: string[];
  base?: string;
}

/** Added lines per file between the merge base and the working tree. */
export function addedLines(cwd: string, base?: string): { base?: string; added: Map<string, { line: number; text: string }[]> } {
  const git = (...args: string[]) => execGit(["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 50 * 1024 * 1024 });
  let mergeBase: string | undefined;
  for (const b of baseRefs(base)) {
    try {
      mergeBase = git("merge-base", "HEAD", b).trim();
      break;
    } catch {
      // Next.
    }
  }
  const added = new Map<string, { line: number; text: string }[]>();
  if (!mergeBase) return { added };
  const diff = git("diff", "--unified=0", "--no-color", "--no-ext-diff", mergeBase);
  let file: string | undefined;
  let lineNo = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      file = l.startsWith("+++ b/") ? l.slice(6) : undefined;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (!file || l.startsWith("---")) continue;
    if (l.startsWith("+")) {
      const list = added.get(file) ?? [];
      list.push({ line: lineNo, text: l.slice(1) });
      added.set(file, list);
      lineNo++;
    }
  }
  return { base: mergeBase, added };
}

const optOutKey = (file: string, text: string) => `${file}: ${text.trim()}`;

/** Pattern rules on some lines of one file. Used by the hook (on an edit) and by `orchid check`. */
export function patternFindings(rules: PatternRule[], file: string, lines: { line: number; text: string }[], used?: Set<string>): Finding[] {
  const out: Finding[] = [];
  for (const rule of rules) {
    if (rule.paths?.length && !ownsPath(rule.paths, file)) continue;
    if (rule.exclude?.length && ownsPath(rule.exclude, file)) continue;
    const re = new RegExp(rule.pattern);
    for (const l of lines) {
      if (!re.test(l.text)) continue;
      const key = optOutKey(file, l.text);
      if (rule.optOuts?.[key] !== undefined) {
        used?.add(`${rule.id}|${key}`);
        continue;
      }
      out.push({ gate: "patterns", rule: rule.id, file, line: l.line, text: l.text.trim(), message: rule.message, spot: l.text.trim() });
    }
  }
  return out;
}

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;(])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[\s;=(])require\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/;

/** Where an import points: a path from the root for a relative import, else the package name. */
export function importTarget(file: string, spec: string): string {
  if (!spec.startsWith(".")) return spec;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
}

const matchesTarget = (globs: string[], target: string) =>
  globs.some((g) => (/[/*]/.test(g) ? ownsPath([g], target) || ownsPath([g], `${target}.ts`) || ownsPath([g], `${target}/index.ts`) : target === g || target.startsWith(`${g}/`)));

export function boundaryFindings(
  rules: BoundaryRule[],
  streams: { id: string; owned: string[] }[],
  file: string,
  lines: { line: number; text: string }[],
  used?: Set<string>,
): Finding[] {
  const out: Finding[] = [];
  const own = streams.find((s) => s.owned.length && ownsPath(s.owned, file));
  for (const l of lines) {
    const m = IMPORT_RE.exec(l.text);
    const spec = m?.[1] ?? m?.[2] ?? m?.[3] ?? m?.[4];
    if (!spec) continue;
    const target = importTarget(file, spec);
    for (const rule of rules) {
      if (!ownsPath(rule.from, file) || !matchesTarget(rule.to, target) || (rule.allow && matchesTarget(rule.allow, target))) continue;
      const key = optOutKey(file, l.text);
      if (rule.optOuts?.[key] !== undefined) {
        used?.add(`${rule.id}|${key}`);
        continue;
      }
      out.push({ gate: "boundaries", rule: rule.id, file, line: l.line, text: l.text.trim(), message: rule.message, spot: l.text.trim() });
    }
    if (own && spec.startsWith(".")) {
      const other = streams.find((s) => s.id !== own.id && s.owned.length && matchesTarget(s.owned, target));
      if (other) {
        out.push({
          gate: "boundaries",
          rule: "cross-stream",
          file,
          line: l.line,
          text: l.text.trim(),
          message: `This reaches into stream ${other.id}'s area from stream ${own.id}. Use its public entry, or ask the ${other.id} stream for what you need.`,
          spot: l.text.trim(),
        });
      }
    }
  }
  return out;
}

/** A line as the duplicate scan sees it: no indentation, comments or trivial lines. */
function dupKey(line: string): string | undefined {
  const t = line.trim().replace(/\s+/g, " ");
  if (!t || /^(\/\/|\/\*|\*|#)/.test(t) || /^[{}()[\];,]+$/.test(t) || /^(import|export \{|export \*|from |\} from)/.test(t)) return undefined;
  return t;
}

function windows(lines: { line: number; text: string }[], size: number): { hash: string; line: number }[] {
  const kept = lines.map((l) => ({ line: l.line, key: dupKey(l.text) })).filter((l): l is { line: number; key: string } => !!l.key);
  const out: { hash: string; line: number }[] = [];
  for (let i = 0; i + size <= kept.length; i++) {
    const chunk = kept.slice(i, i + size).map((k) => k.key);
    out.push({ hash: createHash("sha1").update(chunk.join("\n")).digest("hex"), line: kept[i]!.line });
  }
  return out;
}

const generated = (file: string) => ownsPath([...GENERATED_OUTPUT], file);

/**
 * Blocks of added code that match code already elsewhere in the project. `before` gives a
 * file's text at the merge base: a block that file already had is not a copy the branch made
 * (re-indenting or moving code shows up as added lines), so it is not flagged.
 */
export function duplicateFindings(root: string, config: OrchidConfig, added: Map<string, { line: number; text: string }[]>, before: (file: string) => string[] | undefined = () => undefined): Finding[] {
  const size = config.checks.duplicateMinLines;
  if (!size) return [];
  const addedSet = new Map<string, Set<number>>();
  for (const [f, ls] of added) addedSet.set(f, new Set(ls.map((l) => l.line)));
  // Index every window of existing code that is not itself part of the change.
  const index = new Map<string, { file: string; line: number }>();
  for (const file of catalogFiles(root, config.reuse.catalog)) {
    if (/\.(svg)$/.test(file) || generated(file)) continue;
    let text: string;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    const mine = addedSet.get(file);
    const lines = text.split("\n").map((t, i) => ({ line: i + 1, text: t })).filter((l) => !mine?.has(l.line));
    for (const w of windows(lines, size)) if (!index.has(w.hash)) index.set(w.hash, { file, line: w.line });
  }
  const out: Finding[] = [];
  for (const [file, ls] of added) {
    if (generated(file)) continue;
    const old = before(file);
    const had = new Set(old ? windows(old.map((text, i) => ({ line: i + 1, text })), size).map((w) => w.hash) : []);
    let lastReported = -Infinity;
    for (const w of windows(ls, size)) {
      const hit = index.get(w.hash);
      if (!hit || had.has(w.hash) || w.line < lastReported + size) continue;
      lastReported = w.line;
      out.push({
        gate: "duplicates",
        rule: "duplicate",
        file,
        line: w.line,
        text: `${size}+ lines`,
        message: `These lines repeat ${hit.file}:${hit.line}. Reuse or extract that code instead of copying it.`,
        spot: w.hash,
      });
    }
  }
  return out;
}

/** Run every check on what the branch in `cwd` adds. */
export function runChecks(cwd: string, config: OrchidConfig, streams: { id: string; owned: string[] }[], base?: string): CheckResult {
  const { base: mergeBase, added: all } = addedLines(cwd, base);
  // Build output (Orchid commits its own dist/) mirrors the source; checking it repeats every finding.
  const added = new Map([...all].filter(([file]) => !generated(file)));
  const used = new Set<string>();
  const findings: Finding[] = [];
  for (const [file, lines] of added) {
    if (!existsSync(path.join(cwd, file))) continue;
    findings.push(...patternFindings(config.checks.patterns, file, lines, used));
    findings.push(...boundaryFindings(config.checks.boundaries, streams, file, lines, used));
  }
  findings.push(...duplicateFindings(cwd, config, added, (file) => (mergeBase ? fileAt(cwd, mergeBase, file) : undefined)));
  // Opt-outs only shrink: one that matches nothing any more is reported.
  const stale: string[] = [];
  for (const rule of [...config.checks.patterns, ...config.checks.boundaries]) {
    for (const key of Object.keys(rule.optOuts ?? {})) {
      const [file] = key.split(": ");
      if (!added.has(file!)) continue; // only judge files this branch touched
      const lineText = key.slice(file!.length + 2);
      const stillThere = (() => {
        try {
          return readFileSync(path.join(cwd, file!), "utf8").split("\n").some((l) => l.trim() === lineText);
        } catch {
          return false;
        }
      })();
      if (!stillThere && !used.has(`${rule.id}|${key}`)) stale.push(`${rule.id}: ${key}`);
    }
  }
  return { findings, stale, files: [...added.keys()], base: mergeBase };
}

/** The same finding on later runs (lines may have moved) has the same fingerprint. */
export const findingFingerprint = (f: Finding) => createHash("sha1").update([f.gate, f.rule, f.file, f.spot].join("\0")).digest("hex").slice(0, 12);

/**
 * Log each finding under its gate's mode; true when any gate in block mode has findings. A
 * refusal is logged every time, but what warn mode would have refused is logged once per task
 * and finding: the first real run logged the same 365 findings on every `orchid check`.
 */
export function enforceFindings(ledger: Ledger, config: OrchidConfig, findings: Finding[], actor: string, task?: string): { blocked: boolean; modes: Record<string, Enforcement> } {
  const modes: Record<string, Enforcement> = {};
  let blocked = false;
  for (const f of findings) {
    const mode = (modes[f.gate] ??= gateMode(config, f.gate));
    if (mode === "off") continue;
    const fingerprint = findingFingerprint(f);
    const event = { gate: f.gate, rule: f.rule, file: f.file, line: f.line, task: task ?? null, fingerprint };
    if (mode === "block") {
      blocked = true;
      ledger.logEvent("gate.blocked", event, actor);
      continue;
    }
    const seen = `finding.seen:${task ?? "-"}:${fingerprint}`;
    if (ledger.getSetting(seen)) continue;
    ledger.setSetting(seen, "1");
    ledger.logEvent("gate.would_block", event, actor);
  }
  return { blocked, modes };
}

export function formatFindings(findings: Finding[]): string {
  return findings.map((f) => `${f.file}:${f.line} [${f.gate}/${f.rule}] ${f.message}${f.gate === "duplicates" ? "" : `\n    ${f.text.slice(0, 160)}`}`).join("\n");
}

/** The text a Write, Edit or MultiEdit call adds, as lines (line 0 when the position is unknown). */
export function editedLines(tool: string, input: Record<string, unknown>): { line: number; text: string }[] {
  const split = (t: unknown, numbered: boolean) => (typeof t === "string" ? t.split("\n").map((text, i) => ({ line: numbered ? i + 1 : 0, text })) : []);
  if (tool === "Write") return split(input.content, true);
  if (tool === "Edit") return split(input.new_string, false);
  if (tool === "MultiEdit" && Array.isArray(input.edits)) return input.edits.flatMap((e: { new_string?: unknown }) => split(e?.new_string, false));
  return [];
}

/**
 * The pattern rules on a single edit, for the PreToolUse hook: catch a raw colour or an inline
 * SVG as it is written, not at the end of the task.
 */
export function checkEdit(
  ledger: Ledger,
  config: OrchidConfig,
  rel: string,
  tool: string,
  input: Record<string, unknown>,
  agent?: string,
): { deny?: string; context?: string } {
  const mode = gateMode(config, "patterns");
  if (mode === "off" || !config.checks.patterns.length || !rel) return {};
  const findings = patternFindings(config.checks.patterns, rel, editedLines(tool, input));
  if (!findings.length) return {};
  const text = findings
    .slice(0, 5)
    .map((f) => `- ${f.rule}: ${f.message}${f.line ? ` (line ${f.line})` : ""}\n    ${f.text.slice(0, 120)}`)
    .join("\n");
  const message = `Orchid: this ${tool.toLowerCase()} breaks the project's rules for ${rel}:\n${text}`;
  for (const f of findings) {
    ledger.logEvent(mode === "block" ? "gate.blocked" : "gate.would_block", { gate: "patterns", rule: f.rule, file: rel, agent: agent ?? null, source: "edit" }, "hook");
  }
  if (mode === "block") return { deny: `${message}\nWrite it with the shared tokens and components, or ask the owner for an opt-out with a reason.` };
  return { context: `${message}\nPlease fix it now (block mode will refuse it).` };
}
