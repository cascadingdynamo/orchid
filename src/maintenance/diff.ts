import { existsSync } from "node:fs";
import path from "node:path";
import { baseRefs } from "../git/refs.js";
import { addedLines, blobAt, changes, mergeBase, WORKTREE, type Checked } from "../git/gate-read.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/** What a branch changed since it left main: per file, the new-file line numbers it added or changed. */
export interface FileChange {
  file: string;
  added: boolean;
  /** 1-based line numbers in the new file. */
  lines: Set<number>;
  text: string[];
  before?: string[];
}

export const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|cs|cpp|c|h|vue|svelte|php|dart|lua|scala|sh)$/;
export const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;

/**
 * A file's lines at a commit: undefined when git confirms it has no such file there (or it is not
 * a regular file), not ok when git can't read it.
 */
export function fileAt(cwd: string, rev: string, file: string): Checked<string[] | undefined> {
  const entry = blobAt(cwd, rev, file);
  if (!entry.ok) return entry;
  return { ok: true, out: entry.out.kind === "file" ? entry.out.text.split(LINE_BREAK) : undefined };
}

/**
 * A finding for a review check that can't read what the branch changes (#307): the check says so,
 * in its own mode, rather than finding nothing.
 */
export function unreadableFinding(what: string, failure: { why: string; fix: string }): { kind: "unreadable"; file: string; line: number; message: string; fix: string; spot: string } {
  return { kind: "unreadable", file: "(branch)", line: 0, message: `${what}: ${failure.why}.`, fix: failure.fix, spot: failure.why };
}

/**
 * Code files the branch added or modified (tests included), with their changed lines, against the
 * checkout as it is. Undefined when there is no base to compare with; not ok when git can't read
 * what changed, so a check reading it never takes a failed diff for "no changes" (#307).
 */
export function branchChanges(cwd: string, base?: string): Checked<FileChange[]> | undefined {
  const from = mergeBase(cwd, baseRefs(base));
  if (!from.ok) return from;
  const b = from.out;
  if (!b) return undefined;
  const status = new Map<string, "A" | "M">();
  for (const s of ["A", "M"] as const) {
    const listed = changes(cwd, b, WORKTREE, s);
    if (!listed.ok) return listed;
    for (const f of listed.out) if (CODE_FILE.test(f)) status.set(f, s);
  }
  const files = [...status.keys()].filter((f) => existsSync(path.join(cwd, f)));
  const hunks = files.length ? addedLines(cwd, b, WORKTREE, files) : undefined;
  if (hunks && !hunks.ok) return hunks;
  const out: FileChange[] = [];
  for (const file of files) {
    const lines = new Set((hunks?.ok ? hunks.out.get(file) ?? [] : []).map((l) => l.line));
    let before: string[] | undefined;
    if (status.get(file) === "M") {
      const was = fileAt(cwd, b, file);
      if (!was.ok) return was;
      before = was.out;
    }
    out.push({ file, added: status.get(file) === "A", lines, text: readText(path.join(cwd, file)).split(LINE_BREAK), before });
  }
  return { ok: true, out };
}

/** A line that is only a comment, for the comment styles of common languages. */
export function commentText(line: string, file: string): string | undefined {
  const t = line.trim();
  const hash = /\.(py|rb|sh)$/.test(file);
  const m = hash ? /^#(?!!)\s?(.*)$/.exec(t) : /^(?:\/\/+|\/\*+|\*+(?!\/)|--)\s?(.*?)(?:\*\/)?$/.exec(t);
  if (!m) return undefined;
  if (!hash && t.startsWith("--") && !/\.(lua|sql)$/.test(file)) return undefined;
  return m[1]!.trim();
}

export const isComment = (line: string, file: string) => commentText(line, file) !== undefined;
