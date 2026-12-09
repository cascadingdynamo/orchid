import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Usage and shape of Claude Code sessions, read from their transcripts
 * (`~/.claude/projects/<folder>/<session>.jsonl`, one JSON object per line). This is the one usage
 * source both arms of a measurement share (#107): Orchid's own token counts cover the orchestrator
 * only, and a plain Claude Code session has no ledger.
 *
 * Only counts, timestamps and token numbers come out. No prompt, message, tool input or output is
 * copied into what this returns, so a summary can be stored and published.
 */

export interface TokenCounts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export interface TranscriptSummary {
  /** Files read, and files named that were not there. */
  files: number;
  missing: number;
  /** Non-empty lines, and those that were not a JSON object (skipped, never fatal). */
  lines: number;
  badLines: number;
  /** Earliest and latest timestamp on any line. */
  firstTs?: string;
  lastTs?: string;
  /**
   * Messages typed into a main session: user lines that are not tool results, meta lines,
   * compaction summaries, slash-command lines, task notifications, interruption markers or
   * subagent briefs.
   */
  userTurns: number;
  /** Main sessions with at least one typed message. */
  sessions: number;
  /** Typed messages after each main session's first (its prompt): the owner stepping in. */
  interventions: number;
  compactions: number;
  byModel: Record<string, TokenCounts>;
  /** The sessions themselves, and the subagents they started (sidechains). */
  main: TokenCounts;
  subagent: TokenCounts;
}

const zero = (): TokenCounts => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

function add(into: TokenCounts, t: TokenCounts): void {
  into.input += t.input;
  into.output += t.output;
  into.cacheWrite += t.cacheWrite;
  into.cacheRead += t.cacheRead;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function usageOf(message: Obj): TokenCounts | undefined {
  const u = message.usage;
  if (!isObj(u)) return undefined;
  return { input: num(u.input_tokens), output: num(u.output_tokens), cacheWrite: num(u.cache_creation_input_tokens), cacheRead: num(u.cache_read_input_tokens) };
}

/**
 * Claude Code writes its own lines as user lines: command output and caveats, slash-command
 * records, background-task notifications and the interruption marker. Nobody typed them.
 */
const GENERATED = /^\s*(<(local-command-stdout|local-command-stderr|local-command-caveat|command-name|command-message|command-args|task-notification)>|\[Request interrupted by user)/;

function typedByUser(line: Obj): boolean {
  if (line.isMeta === true || line.isCompactSummary === true || line.toolUseResult !== undefined) return false;
  const content = isObj(line.message) ? line.message.content : undefined;
  if (typeof content === "string") return !GENERATED.test(content);
  if (!Array.isArray(content) || !content.length || content.some((b) => isObj(b) && b.type === "tool_result")) return false;
  const first = content.find((b) => isObj(b) && b.type === "text");
  return !(isObj(first) && typeof first.text === "string" && GENERATED.test(first.text));
}

/** A file in a session's `subagents/` folder is subagent work even where its lines do not say so. */
function isSubagentFile(file: string): boolean {
  return path.dirname(file).split(/[\\/]/).includes("subagents");
}

export function summarizeTranscripts(files: string[]): TranscriptSummary {
  const s: TranscriptSummary = { files: 0, missing: 0, lines: 0, badLines: 0, userTurns: 0, sessions: 0, interventions: 0, compactions: 0, byModel: {}, main: zero(), subagent: zero() };
  // One assistant message is written as one line per content block, each repeating its usage, and
  // a resumed session can repeat earlier lines in a new file: keep the last usage seen for each
  // message id and request id, whatever file it is in, so a message is counted once.
  const messages = new Map<string, { model: string; sub: boolean; usage: TokenCounts }>();
  const turns = new Map<string, number>();
  let anonymous = 0;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      s.missing++;
      continue;
    }
    s.files++;
    const fileIsSub = isSubagentFile(file);
    for (const raw of text.split(LINE_BREAK)) {
      if (!raw.trim()) continue;
      s.lines++;
      let line: unknown;
      try {
        line = JSON.parse(raw);
      } catch {
        s.badLines++;
        continue;
      }
      if (!isObj(line)) {
        s.badLines++;
        continue;
      }
      const ts = typeof line.timestamp === "string" && !Number.isNaN(Date.parse(line.timestamp)) ? line.timestamp : undefined;
      if (ts && (!s.firstTs || ts < s.firstTs)) s.firstTs = ts;
      if (ts && (!s.lastTs || ts > s.lastTs)) s.lastTs = ts;
      const sub = fileIsSub || line.isSidechain === true;
      if (line.type === "system" && line.subtype === "compact_boundary") s.compactions++;
      else if (line.type === "user" && !sub && typedByUser(line)) {
        s.userTurns++;
        const session = typeof line.sessionId === "string" ? line.sessionId : `\0file:${file}`;
        turns.set(session, (turns.get(session) ?? 0) + 1);
      }
      else if (line.type === "assistant" && isObj(line.message)) {
        const usage = usageOf(line.message);
        if (!usage) continue;
        const model = typeof line.message.model === "string" ? line.message.model : "unknown";
        const request = typeof line.requestId === "string" ? line.requestId : "";
        const id = typeof line.message.id === "string" ? `${line.message.id}\0${request}` : `\0anon${anonymous++}`;
        messages.set(id, { model, sub, usage });
      }
    }
  }
  const byModel = new Map<string, TokenCounts>();
  for (const m of messages.values()) {
    if (!byModel.has(m.model)) byModel.set(m.model, zero());
    add(byModel.get(m.model)!, m.usage);
    add(m.sub ? s.subagent : s.main, m.usage);
  }
  // A plain object with no prototype: a model named "__proto__" or "constructor" is just a key.
  s.byModel = Object.assign(Object.create(null) as Record<string, TokenCounts>, Object.fromEntries(byModel));
  s.sessions = turns.size;
  s.interventions = [...turns.values()].reduce((a, n) => a + n - 1, 0);
  return s;
}

/** The folder name Claude Code keeps a working folder's sessions under: every other character becomes "-". */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const SESSION_ID = /^[A-Za-z0-9_-]+$/;

function jsonl(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** A session's own file and its subagents' files, if the session is in `dir`. */
function sessionFiles(dir: string, id: string): string[] {
  const own = path.join(dir, `${id}.jsonl`);
  return existsSync(own) ? [own, ...jsonl(path.join(dir, id, "subagents"))] : [];
}

/**
 * The transcripts of a run under `projectsDir` (Claude Code's `~/.claude/projects`; tests pass a
 * fixture folder): every session started in one of `cwds`, and the sessions named in `sessionIds`
 * wherever they ran (Orchid's agents work in their own worktrees). Each comes with its subagents.
 */
export function findTranscripts(projectsDir: string, options: { cwds?: string[]; sessionIds?: string[] }): string[] {
  const out = new Set<string>();
  for (const cwd of options.cwds ?? []) {
    const dir = path.join(projectsDir, projectSlug(cwd));
    for (const f of jsonl(dir)) for (const g of sessionFiles(dir, path.basename(f, ".jsonl"))) out.add(g);
  }
  const ids = (options.sessionIds ?? []).filter((id) => SESSION_ID.test(id));
  if (ids.length) {
    let dirs: string[] = [];
    try {
      dirs = readdirSync(projectsDir)
        .map((d) => path.join(projectsDir, d))
        .filter((d) => statSync(d).isDirectory());
    } catch {
      dirs = [];
    }
    for (const dir of dirs) for (const id of ids) for (const f of sessionFiles(dir, id)) out.add(f);
  }
  return [...out].sort();
}

/**
 * Whether any of `files` mentions one of `needles` (the hidden tests' folder or file names): a
 * sign the agent reached the hidden tests. Only the answer comes out, never the line.
 */
export function transcriptsMention(files: string[], needles: string[]): boolean {
  const wanted = needles.filter(Boolean);
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (wanted.some((n) => text.includes(n))) return true;
  }
  return false;
}
