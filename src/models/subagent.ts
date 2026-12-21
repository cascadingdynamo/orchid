import { readdirSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import os from "node:os";
import path from "node:path";
import { claudeConfigDir } from "../setup/user-paths.js";
import type { OrchidConfig } from "../config.js";

/**
 * Keeping the orchestrator's subagents on its model while Orchid picks models per role (#256).
 *
 * Claude Code picks a subagent's model from the Agent call's `model`, then the agent definition's
 * `model` (a built-in such as claude-code-guide pins haiku, a plugin's agent may pin sonnet), then
 * CLAUDE_CODE_SUBAGENT_MODEL, then the parent's model. With CLAUDE_CODE_SUBAGENT_MODEL_FORCE on,
 * the call's model and the definition's are dropped, and with CLAUDE_CODE_SUBAGENT_MODEL unset the
 * subagent runs on the parent's model. The built-in Explore agent keeps a cap at opus even then,
 * unless CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP is on. Read in the bundled CLI of Agent SDK
 * 0.3.336 and run against it (docs/decisions/2026-12-08-models-per-role.md, "What was checked").
 *
 * Claude Code assigns a settings file's `env` over the environment it was started with, so a
 * settings file can undo this; settingsModelOverride finds that, and a spawn is refused meanwhile.
 */

const FORCE = "CLAUDE_CODE_SUBAGENT_MODEL_FORCE";
const EXPLORE_CAP_OFF = "CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP";
const SUBAGENT_MODEL = "CLAUDE_CODE_SUBAGENT_MODEL";
const WORKFLOW_MODEL = "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL";
/** Variables that must be on for subagents to inherit. */
const MUST_BE_ON = [FORCE, EXPLORE_CAP_OFF];
/** Variables that name a subagent model; unset or "inherit" leaves the parent's. */
const MUST_BE_UNSET = [SUBAGENT_MODEL, WORKFLOW_MODEL];

/** What goes into the orchestrator session's env: nothing without `models`. */
export function subagentModelEnv(config: Pick<OrchidConfig, "models">): Record<string, string | undefined> {
  if (!config.models) return {};
  return { [FORCE]: "1", [EXPLORE_CAP_OFF]: "1", [SUBAGENT_MODEL]: undefined, [WORKFLOW_MODEL]: undefined };
}

const isOn = (v: string) => /^(1|true|yes|on)$/i.test(v.trim());
const namesModel = (v: string) => v.trim() !== "" && v.trim().toLowerCase() !== "inherit";

/** The variable in `env` that would move a subagent off its parent's model, or undefined. */
function overrideIn(env: Record<string, unknown>, mustHaveOn: boolean): string | undefined {
  const upper = new Map(Object.entries(env).map(([k, v]) => [k.toUpperCase(), typeof v === "string" ? v : String(v)]));
  for (const k of MUST_BE_ON) {
    const v = upper.get(k);
    if (v === undefined ? mustHaveOn && k === FORCE : !isOn(v)) return k;
  }
  return MUST_BE_UNSET.find((k) => namesModel(upper.get(k) ?? ""));
}

/**
 * In a session's own environment (what a hook sees, settings applied): the variable that would let
 * a subagent run off the session's model, FORCE missing among them.
 */
export function envModelOverride(env: NodeJS.ProcessEnv): string | undefined {
  return overrideIn(env, true);
}

/** Where Claude Code reads managed settings on this platform. */
function managedDir(platform: NodeJS.Platform): string {
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  return "/etc/claude-code";
}

/** The settings files whose `env` Claude Code applies, for sessions in `dirs`. */
function settingsFiles(dirs: string[], env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string[] {
  const configDir = claudeConfigDir(env, home);
  const managed = managedDir(platform);
  let dropIns: string[] = [];
  try {
    dropIns = readdirSync(path.join(managed, "managed-settings.d")).filter((f) => f.endsWith(".json")).map((f) => path.join(managed, "managed-settings.d", f));
  } catch {
    // No drop-in folder.
  }
  return [
    path.join(configDir, "settings.json"),
    env.CLAUDE_CONFIG_DIR ? path.join(configDir, ".claude.json") : path.join(home, ".claude.json"),
    ...[...new Set(dirs)].flatMap((d) => [path.join(d, ".claude", "settings.json"), path.join(d, ".claude", "settings.local.json")]),
    path.join(managed, "managed-settings.json"),
    ...dropIns,
  ];
}

/** What `sandbox` in a settings file may say without letting a command out of Orchid's sandbox. */
const SANDBOX_KEPT: Record<string, (v: unknown) => boolean> = {
  enabled: (v) => v === true,
  failIfUnavailable: (v) => v === true,
  autoAllowBashIfSandboxed: () => true,
  allowUnsandboxedCommands: (v) => v === false,
  excludedCommands: (v) => Array.isArray(v) && v.length === 0,
  // Which hosts a command in the sandbox reaches.
  network: (v) => !!v && typeof v === "object" && Object.keys(v).every((k) => k === "allowedDomains" || k === "deniedDomains"),
};

/**
 * Each settings file that may run a session's commands outside the sandbox Orchid starts, or
 * widen it (`sandbox.excludedCommands: ["docker *"]`, merged over Orchid's own), and why; empty when none does. Claude
 * Code reads the files while a session runs, so this is asked before each command. A file that
 * can't be read, or a key not known to be harmless, counts.
 */
export function sandboxLoosened(dirs: string[], env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || env.USERPROFILE || os.homedir(), platform: NodeJS.Platform = process.platform): string[] {
  const why: string[] = [];
  const remote = path.join(claudeConfigDir(env, home), "remote-settings.json");
  for (const file of [...settingsFiles(dirs, env, home, platform).filter((f) => path.basename(f) !== ".claude.json"), remote]) {
    try {
      const sandbox = (JSON.parse(readRegularFile(file, PROJECT_FILE_MAX).replace(/^\uFEFF/, "")) as { sandbox?: unknown } | null)?.sandbox;
      if (sandbox === undefined) continue;
      if (!sandbox || typeof sandbox !== "object") {
        why.push(`${file} sets sandbox`);
        continue;
      }
      // Orchid's own `enabled: true` is above the user's, the project's and the local file, and below managed settings (SDK 0.3.336, applyFlagSettings).
      const managed = file === remote || file.startsWith(managedDir(platform));
      const key = Object.entries(sandbox).find(([k, v]) => !(k === "enabled" && !managed) && !(Object.hasOwn(SANDBOX_KEPT, k) && SANDBOX_KEPT[k]!(v)))?.[0];
      if (key) why.push(`${file} sets sandbox.${key}`);
    } catch (err) {
      if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) why.push(`${file} can't be read`);
    }
  }
  return why;
}

export interface SettingsOverride {
  key: string;
  file: string;
}

/**
 * The first settings file whose `env` would move a subagent off the session's model, and the
 * variable. `dirs` are the folders the session's project settings come from (its cwd, the project
 * root). A file that is missing or doesn't parse is skipped, as Claude Code skips it.
 */
export function settingsModelOverride(dirs: string[], env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || env.USERPROFILE || os.homedir(), platform: NodeJS.Platform = process.platform): SettingsOverride | undefined {
  for (const file of settingsFiles(dirs, env, home, platform)) {
    let vars: unknown;
    try {
      vars = (JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as { env?: unknown })?.env;
    } catch {
      continue;
    }
    if (!vars || typeof vars !== "object") continue;
    const key = overrideIn(vars as Record<string, unknown>, false);
    if (key) return { key, file };
  }
  return undefined;
}
