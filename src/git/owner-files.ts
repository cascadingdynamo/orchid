import { lstatSync } from "node:fs";
import path from "node:path";

/** The owner's untracked Claude Code files a session in a place Orchid made reads from its cwd. */
export const OWNER_SESSION_FILES = [path.join(".claude", "settings.local.json"), "CLAUDE.local.md"];

/**
 * The exclude lines for OWNER_SESSION_FILES (git's form: from the top, `/` between folders): Orchid
 * copies them into every place it makes, so git there and in the place's mirror (src/git/daemon-git.ts
 * syncMirror, #537) never counts them as changes.
 */
const OWNER_EXCLUDE_LINES = OWNER_SESSION_FILES.map((f) => "/" + f.split(path.sep).join("/"));

/**
 * The paths Claude Code's sandbox keeps from being made in a session's folder (2.1.345, Linux): where
 * one isn't there, each command's sandbox puts a placeholder that git lists as an untracked file (#601).
 */
export const SANDBOX_PLACEHOLDERS = [
  ".bash_profile", ".bashrc", ".gitconfig", ".gitmodules", ".idea", ".mcp.json", ".profile", ".ripgreprc", ".vscode", ".zprofile", ".zshrc",
  ...["agents", "commands", "hooks", "launch.json", "loop.md", "output-styles", "routines", "scheduled_tasks.json", "skills", "workflows"].map((f) => `.claude/${f}`),
];
const PLACEHOLDER_LINES = new Set(SANDBOX_PLACEHOLDERS.map((f) => `/${f}`));

/** Something really there: while a command runs, a placeholder is an empty file outside the sandbox. */
function isReal(file: string): boolean {
  try {
    const st = lstatSync(file);
    return !(st.isFile() && st.size === 0);
  } catch (err) {
    // Not there, `.claude` being a file included. One that can't be looked at may be real, so it stays listed.
    return !["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
  }
}

/** What git is told to ignore in `place`: the owner's files and, with a sandbox, each placeholder whose real file isn't there. */
export function excludeLines(place: string, sandboxed = true): string[] {
  return [...OWNER_EXCLUDE_LINES, ...(sandboxed ? SANDBOX_PLACEHOLDERS : []).filter((f) => !isReal(path.join(place, f))).map((f) => `/${f}`)];
}

/** Whether an exclude line is one Orchid wrote for a placeholder. */
export const isPlaceholderLine = (line: string) => PLACEHOLDER_LINES.has(line);
