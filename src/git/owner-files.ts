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
  const st = lstatSync(file, { throwIfNoEntry: false });
  return !!st && !(st.isFile() && st.size === 0);
}

/** What git is told to ignore in `place`: the owner's files, and each placeholder whose real file isn't there. */
export function excludeLines(place: string): string[] {
  return [...OWNER_EXCLUDE_LINES, ...SANDBOX_PLACEHOLDERS.filter((f) => !isReal(path.join(place, f))).map((f) => `/${f}`)];
}

/** Whether a place's exclude file should keep `line`: every line but one for a placeholder that is a real file now. */
export const keepsExclude = (line: string, wanted: string[]) => wanted.includes(line) || !PLACEHOLDER_LINES.has(line);
