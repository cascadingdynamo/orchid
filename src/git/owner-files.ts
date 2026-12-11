import path from "node:path";

/** The owner's untracked Claude Code files a session in a place Orchid made reads from its cwd. */
export const OWNER_SESSION_FILES = [path.join(".claude", "settings.local.json"), "CLAUDE.local.md"];

/**
 * The exclude lines for OWNER_SESSION_FILES (git's form: from the top, `/` between folders): Orchid
 * copies them into every place it makes, so git there and in the place's mirror (src/git/daemon-git.ts
 * syncMirror, #537) never counts them as changes.
 */
export const OWNER_EXCLUDE_LINES = OWNER_SESSION_FILES.map((f) => "/" + f.split(path.sep).join("/"));
