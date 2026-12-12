import { repoRelative } from "../git/worktrees.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { samePlace } from "../authority/real-path.js";
import { matcherMatches, REQUIRED_HOOKS, settingsHaveGroup } from "../hooks/hook-set.js";
import path from "node:path";

/** Every file under `dir`, relative, sorted. */
function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(repoRelative(base, full));
  }
  return out;
}

/** A hash of the plugin folder's files and contents: it changes when the plugin does. */
export function pluginFingerprint(dir: string): string {
  const h = createHash("sha256");
  for (const rel of walk(dir)) {
    h.update(rel + "\0");
    h.update(readFileSync(path.join(dir, rel)));
  }
  return h.digest("hex").slice(0, 16);
}

/** Orchid's plugin as Claude Code installs it: name@marketplace. */
export const ORCHID_PLUGIN = "orchid@orchid";

/** The GitHub repository that is Orchid's plugin marketplace. */
export const ORCHID_REPO = "cascadingdynamo/orchid";

/**
 * The one install procedure for a plugin, as `claude` arguments in order (#566). Orchid's own
 * plugin needs its marketplace added first: a project's extraKnownMarketplaces entry is ignored
 * until the folder is trusted, so "plugin install orchid@orchid" alone fails on a fresh machine.
 * `marketplace` is where Orchid's marketplace comes from: the GitHub repo, or the Orchid checkout
 * for `orchid init --plugin-source local`. Every printed install command and setup's runner come from here.
 */
export function pluginInstallSteps(plugin: string, marketplace = ORCHID_REPO): string[][] {
  const install = ["plugin", "install", plugin, "--scope", "project"];
  return plugin === ORCHID_PLUGIN ? [["plugin", "marketplace", "add", marketplace], install] : [install];
}

/**
 * One step as a command to paste. An argument outside a plain set (a checkout path with a space or
 * `$`) is single-quoted, literal in POSIX shells and PowerShell alike. One containing `'` has no
 * quoting that pastes the same in both, so no command is printed for it: the line says what to type.
 */
export function claudeCommand(args: string[]): string {
  const awkward = args.find((a) => a.includes("'"));
  if (awkward !== undefined) return `${claudeCommand(args.map((a) => (a === awkward ? "FOLDER" : a)))}, with FOLDER replaced by ${awkward} quoted for your shell (it has a ' in it, so Orchid can't print one command that pastes in every shell)`;
  return `claude ${args.map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `'${a}'`)).join(" ")}`;
}

/**
 * The install commands for `plugins`, one per step, in order. Callers print them separately, never
 * joined by a shell separator: Windows PowerShell 5.1 rejects `&&`, and `;` runs on after a failure.
 */
export function pluginInstallCommands(plugins: string[], marketplace?: string): string[] {
  return plugins.flatMap((p) => pluginInstallSteps(p, marketplace)).map(claudeCommand);
}

const same = samePlace;

/**
 * A hook from the plugin is a duplicate, and does nothing, when the project's settings already
 * carry the group that fired for this call (the same event and matcher, src/hooks/hook-set.ts: for
 * a tool hook, every required group whose matcher matches `tool`), or when the supervisor loaded
 * its own copy of the plugin (ORCHID_PLUGIN_DIR) and this call comes from another copy (one
 * installed from the marketplace). Matched by group, not by hook name: settings with an older
 * post-tool-use group (Read only) must not stand down the plugin's group for the edit tools.
 */
export function pluginHookDuplicate(name: string, root: string, env: NodeJS.ProcessEnv, pluginRoot?: string, tool?: string): boolean {
  const groups = REQUIRED_HOOKS.filter((g) => g.name === name && matcherMatches(g.matcher, tool));
  if (groups.length > 0 && groups.every((g) => settingsHaveGroup(root, g))) return true;
  const own = env.ORCHID_PLUGIN_DIR;
  return Boolean(own && pluginRoot && !same(own, pluginRoot));
}
