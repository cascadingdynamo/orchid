import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { mergeBase } from "../docs/docs.js";
import { GIT_OUTPUT, LINE_BREAK, readText } from "../text/lines.js";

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

const git = (cwd: string, ...args: string[]) => {
  try {
    return execGit(["-C", cwd, ...args], { cwd: cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 100 * 1024 * 1024 });
  } catch {
    return undefined;
  }
};

/** A file's lines at a commit, or undefined when it did not exist there. */
export function fileAt(cwd: string, rev: string, file: string): string[] | undefined {
  return git(cwd, "show", `${rev}:${file}`)?.split(LINE_BREAK);
}

/** Code files the branch added or modified (tests included), with their changed lines. */
export function branchChanges(cwd: string, base?: string): FileChange[] | undefined {
  const b = mergeBase(cwd, base);
  if (!b) return undefined;
  const status = new Map<string, string>();
  for (const line of (git(cwd, "diff", "--name-status", "--no-renames", "--diff-filter=AM", b) ?? "").split(GIT_OUTPUT)) {
    const [s, f] = line.split("\t");
    if (s && f && CODE_FILE.test(f)) status.set(f, s);
  }
  const out: FileChange[] = [];
  for (const [file, s] of status) {
    if (!existsSync(path.join(cwd, file))) continue;
    const lines = new Set<number>();
    for (const m of (git(cwd, "diff", "-U0", b, "--", file) ?? "").matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let i = 0; i < count; i++) lines.add(start + i);
    }
    const before = s === "M" ? fileAt(cwd, b, file) : undefined;
    out.push({ file, added: s === "A", lines, text: readText(path.join(cwd, file)).split(LINE_BREAK), before });
  }
  return out;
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
