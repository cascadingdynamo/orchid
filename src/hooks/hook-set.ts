import { existsSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";

/**
 * The one definition of the hooks Orchid needs (#317, class 5: one rule written in several places).
 * Each required group is an event, a matcher and the `if` rules of its handlers. `orchid init` writes
 * exactly these into .claude/settings.json, the plugin's hooks.json carries the same groups (a test
 * holds it to them), the plugin's hook stands down only when the settings carry the group that
 * fired for this call, and `orchid doctor` fails on any group the settings lack. Before this, a
 * settings file from before the after-edit check (its post-tool-use group for Read only) made the
 * plugin's edit group stand down, so the check never ran on existing installs.
 */

export const HOOK_EVENTS = {
  "session-start": "SessionStart",
  "session-end": "SessionEnd",
  "pre-compact": "PreCompact",
  "post-compact": "PostCompact",
  "subagent-start": "SubagentStart",
  "subagent-stop": "SubagentStop",
  "pre-tool-use": "PreToolUse",
  "post-tool-use": "PostToolUse",
} as const;
export type HookName = keyof typeof HOOK_EVENTS;

export interface HookGroup {
  name: HookName;
  event: (typeof HOOK_EVENTS)[HookName];
  /** Claude Code's matcher (tool names); none for events without a tool. */
  matcher?: string;
  /** Claude Code's `if` rules, one handler each; none means one handler with no rule. */
  conditions?: string[];
  /** What the group is for, in a few words (for doctor). */
  purpose: string;
}

/** Picture file endings the post-tool-use hook looks at (src/ledger/agent-images.ts). */
// Lower case only: Claude Code matches `if` rules without regard to case, so PNG matches too, and a second rule would start a second hook.
const PICTURES = ["png", "jpg", "jpeg", "gif", "webp"];

export const EDIT_MATCHER = "Edit|Write|MultiEdit|NotebookEdit";

/**
 * Every group Orchid needs, in the order init writes them.
 *
 * - pre-tool-use, every tool: each call is a stream agent's heartbeat, and Bash needs the `orchid
 *   run` rule. The owner's replies ride on it too.
 * - post-tool-use, Read, with `if` rules: how agents open pictures. The rules (permission rule
 *   syntax; `//**` anchors at the filesystem root, so worktrees beside the project match, and
 *   Claude Code matches Windows paths in the same POSIX form) keep Node from starting for every read.
 * - post-tool-use, the edit tools, no `if` rule: the check after an edit of a protected file
 *   (src/authority/after-edit.ts). A path rule matches the name as written, and a link or another
 *   spelling of ROADMAP.md would slip past it.
 */
export const REQUIRED_HOOKS: readonly HookGroup[] = [
  { name: "session-start", event: "SessionStart", purpose: "the orchestrator's state at start" },
  { name: "session-end", event: "SessionEnd", purpose: "a session's end" },
  { name: "pre-compact", event: "PreCompact", purpose: "the checkpoint before compaction" },
  { name: "post-compact", event: "PostCompact", purpose: "the state after compaction" },
  { name: "subagent-start", event: "SubagentStart", purpose: "subagent tracking" },
  { name: "subagent-stop", event: "SubagentStop", purpose: "subagent tracking" },
  { name: "pre-tool-use", event: "PreToolUse", matcher: "*", purpose: "the checks before every tool call" },
  { name: "post-tool-use", event: "PostToolUse", matcher: "Read", conditions: PICTURES.map((e) => `Read(//**/*.${e})`), purpose: "pictures agents open" },
  { name: "post-tool-use", event: "PostToolUse", matcher: EDIT_MATCHER, purpose: "the check after an edit of a protected file" },
];

/** A group as it sits in a settings or hooks.json file. */
export interface SettingsGroup {
  matcher?: string;
  hooks?: { type?: string; command?: string; if?: string }[];
}
export type SettingsHooks = Record<string, SettingsGroup[] | undefined>;

/** No matcher, an empty one and `*` all match every tool. */
const sameMatcher = (a: string | undefined, b: string | undefined) => (!a || a === "*" ? "*" : a) === (!b || b === "*" ? "*" : b);

/** Whether a matcher matches a tool call, as Claude Code reads it: exact names, `|` lists, or a regular expression. */
export function matcherMatches(matcher: string | undefined, tool: string | undefined): boolean {
  if (!matcher || matcher === "*" || tool === undefined) return true;
  if (/^[\w|]+$/.test(matcher)) return matcher.split("|").includes(tool);
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}

/** Whether `command` runs Orchid's hook `name` from settings (the plugin's own handlers carry `--via plugin`). */
const runsHook = (command: unknown, name: HookName) => typeof command === "string" && new RegExp(`\\shook ${name}(\\s|$)`).test(command) && !command.includes("--via plugin");

/** Whether `hooks` carries the group: its event, the same matcher, and a handler for each of its `if` rules (none with no rule). */
export function hasGroup(hooks: SettingsHooks, g: HookGroup): boolean {
  return (hooks[g.event] ?? []).some((grp) => {
    if (!sameMatcher(grp.matcher, g.matcher)) return false;
    const handlers = (grp.hooks ?? []).filter((h) => runsHook(h.command, g.name));
    return (g.conditions ?? [undefined]).every((c) => handlers.some((h) => h.if === c));
  });
}

/** The hooks in a project's .claude/settings.json and settings.local.json; an unreadable file carries none. */
export function settingsHooks(root: string): SettingsHooks[] {
  const out: SettingsHooks[] = [];
  for (const file of ["settings.json", "settings.local.json"]) {
    const full = path.join(root, ".claude", file);
    if (!existsSync(full)) continue;
    try {
      const hooks = (JSON.parse(readRegularFile(full, PROJECT_FILE_MAX)) as { hooks?: SettingsHooks }).hooks;
      if (hooks && typeof hooks === "object") out.push(hooks);
    } catch {
      // An unreadable settings file runs no hooks either.
    }
  }
  return out;
}

/** Whether the project's settings carry the group (in either file). */
export function settingsHaveGroup(root: string, g: HookGroup): boolean {
  return settingsHooks(root).some((h) => hasGroup(h, g));
}

/** Whether the project's settings run any of Orchid's hooks (the settings-based install). */
export function settingsRunOrchid(root: string): boolean {
  return settingsHooks(root).some((h) => Object.values(h).some((groups) => (groups ?? []).some((grp) => (grp.hooks ?? []).some((x) => (Object.keys(HOOK_EVENTS) as HookName[]).some((n) => runsHook(x.command, n))))));
}

/** The required groups the project's settings lack. */
export function missingHookGroups(root: string): HookGroup[] {
  const all = settingsHooks(root);
  return REQUIRED_HOOKS.filter((g) => !all.some((h) => hasGroup(h, g)));
}

/** A group named for people: `post-tool-use (Edit|Write|MultiEdit|NotebookEdit)`. */
export const groupLabel = (g: HookGroup) => `${g.name}${g.matcher && g.matcher !== "*" ? ` (${g.matcher})` : ""}`;
