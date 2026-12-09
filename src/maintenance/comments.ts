import { branchChanges, commentText, TEST_FILE, unreadableFinding, type FileChange } from "./diff.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Comment hygiene (Marc, 2026-12-05). Agents read stale comments and add their own, and each
 * pass leaves a larger, more confusing file for the next agent. The rule: a comment says why,
 * never what or when; history belongs in commits and decision notes. Checked in code:
 *
 * - change-log comments ("updated to fix", "previously", "added by Claude"), commented-out
 *   code, and TODOs with no issue link, in lines a branch adds (and in the text an agent is
 *   about to write, at the moment it writes it);
 * - stale comments: a branch changes a function's body but not the comment right above it;
 * - growth: an existing file's comment lines growing is flagged for a look (each should say why),
 *   and new code keeps its comment share under `comments.maxRatio`.
 */

export interface CommentFinding {
  kind: "changelog" | "commented-code" | "todo" | "stale" | "growth" | "unreadable";
  file: string;
  line: number;
  message: string;
  fix: string;
  /** The text the finding is about, so a change to it raises the warning again. */
  spot: string;
}

const CHANGELOG = [
  /\b(updated|changed|modified|fixed|tweaked|refactored|rewrote|moved|renamed)\b.{0,40}\b(to|so|for|because|since|from)\b/i,
  /\bpreviously\b|\bused to\b|\bno longer\b|\bnow (uses|does|returns|calls|handles)\b/i,
  /\b(added|generated|written|created|edited|changed)\s+by\s+(claude|an? (ai|agent|llm)|copilot|gpt|cursor|the (agent|assistant))\b/i,
  /^(new|old|changed|update|fix|added|removed)\s*[:-]/i,
  /\b(as of|since) (v?\d+\.\d+|\d{4}-\d{2}-\d{2})\b/i,
];

const CODE_LIKE = [
  /^(const|let|var|return|import|export|await|throw|yield)\b.*[;)}\]]?$/,
  /^(if|for|while|switch|catch)\s*\(.*\)\s*\{?$/,
  /^(def|class|function|async function|fn|func|pub fn)\s+\w+.*[:{(]$/,
  /^[\w.$[\]]+\s*(=|\+=|-=)\s*[^=].*;$/,
  /^[\w.$]+\(.*\);$/,
  /^[})\]];?$/,
];

const TODO = /\b(TODO|FIXME|XXX|HACK)\b/;
const LINKED = /#\d+|https?:\/\/|\b[A-Z][A-Z0-9]+-\d+\b|\bissue\s*\d+/i;

/** Problems in one comment line, whatever its context. */
export function commentProblem(text: string): Omit<CommentFinding, "file" | "line" | "spot"> | undefined {
  if (!text) return undefined;
  if (TODO.test(text) && !LINKED.test(text)) return { kind: "todo", message: `"${text.slice(0, 80)}" is a TODO with no issue link, so nobody will find it again.`, fix: "file it (orchid task add, or an issue) and put the link in the comment, or do it now." };
  if (CODE_LIKE.some((r) => r.test(text))) return { kind: "commented-code", message: `"${text.slice(0, 80)}" is commented-out code.`, fix: "delete it; git keeps the old version." };
  if (CHANGELOG.some((r) => r.test(text))) return { kind: "changelog", message: `"${text.slice(0, 80)}" says what changed or when, not why.`, fix: "say why the code is this way, or delete it; history goes in the commit message or a decision note." };
  return undefined;
}

/** Comment problems in text about to be written (an Edit's new_string, a Write's content). */
export function commentsInText(file: string, text: string, firstLine = 1): CommentFinding[] {
  const out: CommentFinding[] = [];
  text.split(LINE_BREAK).forEach((line, i) => {
    const c = commentText(line, file);
    const p = c !== undefined ? commentProblem(c) : undefined;
    if (p) out.push({ ...p, file, line: firstLine + i, spot: line.trim() });
  });
  return out;
}

const FUNCTION_START = [
  /^\s*(export\s+)?(default\s+)?(async\s+)?function\b/,
  /^\s*(export\s+)?(const|let)\s+\w+\s*=\s*(async\s*)?(\([^)]*\)|\w+)\s*(:\s*[^=]+)?=>/,
  /^\s*(public|private|protected|static|async|\s)*\s*[\w$]+\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*$/,
  /^\s*(async\s+)?def\s+\w+/,
  /^\s*(pub\s+)?fn\s+\w+/,
  /^\s*func\s+/,
];

/** The function a line sits in: the nearest declaration above it, if any (by indentation). */
function enclosingFunction(text: string[], line: number): number | undefined {
  const indent = (s: string) => /^\s*/.exec(s)![0].length;
  const at = text[line - 1] ?? "";
  for (let i = line - 2; i >= 0 && line - i < 400; i--) {
    const l = text[i]!;
    if (FUNCTION_START.some((r) => r.test(l)) && indent(l) < Math.max(1, indent(at))) return i + 1;
  }
  return undefined;
}

/** The comment block directly above a line: its line numbers, top first. */
function commentAbove(text: string[], line: number, file: string): number[] {
  const out: number[] = [];
  for (let i = line - 2; i >= 0; i--) {
    const l = text[i]!;
    if (commentText(l, file) === undefined && !/^\s*\*\/\s*$/.test(l)) break;
    out.unshift(i + 1);
  }
  return out;
}

export function staleComments(c: FileChange): CommentFinding[] {
  if (c.added) return [];
  const out: CommentFinding[] = [];
  const seen = new Set<number>();
  for (const l of [...c.lines].sort((a, b) => a - b)) {
    if (commentText(c.text[l - 1] ?? "", c.file) !== undefined) continue;
    const fn = enclosingFunction(c.text, l);
    if (fn === undefined || seen.has(fn) || c.lines.has(fn)) continue;
    seen.add(fn);
    const block = commentAbove(c.text, fn, c.file);
    if (!block.length || block.some((b) => c.lines.has(b))) continue;
    const comment = block.map((b) => c.text[b - 1]!.trim()).join(" ");
    out.push({
      kind: "stale",
      file: c.file,
      line: block[0]!,
      message: `the body of \`${c.text[fn - 1]!.trim().slice(0, 60)}\` changed but the comment above it did not: "${comment.slice(0, 100)}".`,
      fix: "check the comment still holds: update it, delete it, or confirm it with a reason.",
      spot: comment + "\0" + [...c.lines].filter((x) => x > fn).slice(0, 20).map((x) => c.text[x - 1]).join("\n"),
    });
  }
  return out;
}

const countComments = (lines: string[], file: string) => lines.filter((l) => commentText(l, file) !== undefined && commentText(l, file) !== "").length;

export function commentGrowth(c: FileChange, maxRatio: number): CommentFinding | undefined {
  if (TEST_FILE.test(c.file)) return undefined;
  const now = countComments(c.text, c.file);
  if (c.before) {
    const was = countComments(c.before, c.file);
    if (now > was) return { kind: "growth", file: c.file, line: 1, message: `comments grew from ${was} to ${now} lines: check each says why.`, fix: "keep the comments that say why, and cut the rest (what the code does is in the code).", spot: `${c.file}:${now}` };
    return undefined;
  }
  const code = c.text.filter((l) => l.trim() && commentText(l, c.file) === undefined).length;
  if (code >= 10 && now / (now + code) > maxRatio) {
    return { kind: "growth", file: c.file, line: 1, message: `comments grew to ${now} of ${now + code} lines, over the ${Math.round(maxRatio * 100)}% budget for new code.`, fix: "check each says why; keep those, and cut the rest.", spot: `${c.file}:${now}` };
  }
  return undefined;
}

/** Every comment finding on a branch. */
export function commentFindings(cwd: string, maxRatio: number, base?: string): CommentFinding[] {
  const changes = branchChanges(cwd, base);
  if (!changes) return [];
  if (!changes.ok) return [unreadableFinding("Orchid can't check this branch's comments", changes)];
  const out: CommentFinding[] = [];
  for (const c of changes.out) {
    for (const l of [...c.lines].sort((a, b) => a - b)) {
      const text = commentText(c.text[l - 1] ?? "", c.file);
      const p = text !== undefined ? commentProblem(text) : undefined;
      if (p) out.push({ ...p, file: c.file, line: l, spot: c.text[l - 1]!.trim() });
    }
    out.push(...staleComments(c));
    const g = commentGrowth(c, maxRatio);
    if (g) out.push(g);
  }
  return out;
}
