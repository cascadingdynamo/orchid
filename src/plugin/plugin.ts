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

/** A command for the owner to paste: `words` with each placeholder (a key of `values`, such as FOLDER) filled in. */
export interface OwnerCommand {
  words: string[];
  values: Record<string, string>;
}

/**
 * The one install procedure for a plugin, in order (#566). Orchid's own plugin needs its
 * marketplace added first: a project's extraKnownMarketplaces entry is ignored until the folder is
 * trusted, so "plugin install orchid@orchid" alone fails on a fresh machine. `marketplace` is where
 * Orchid's marketplace comes from: the GitHub repo, or the Orchid checkout for
 * `orchid init --plugin-source local`. Every printed install command and setup's runner come from here.
 */
export function pluginInstallSteps(plugin: string, marketplace = ORCHID_REPO): OwnerCommand[] {
  const install = { words: ["claude", "plugin", "install", "PLUGIN", "--scope", "project"], values: { PLUGIN: plugin } };
  return plugin === ORCHID_PLUGIN ? [{ words: ["claude", "plugin", "marketplace", "add", "FOLDER"], values: { FOLDER: marketplace } }, install] : [install];
}

/** A step's words with its values filled in, to run (not to print: that is ownerCommand). */
export function commandArgs(c: OwnerCommand): string[] {
  return c.words.map((w) => (Object.hasOwn(c.values, w) ? c.values[w]! : w));
}

/**
 * A value that pastes as itself in bash, PowerShell and cmd.exe alike, unquoted: no quote of any
 * kind (PowerShell also reads U+2018-U+201B as quotes), no space, `$`, `%`, `&`, `,` (a PowerShell
 * array: two arguments), backslash, control or non-ASCII character; it is one argument, and does not
 * start with `-` (an option), `@` (PowerShell splatting, `@env:X`) or `=` (zsh `=word` expansion).
 */
const PASTE_SAFE = /^(?![-@=])[A-Za-z0-9@_+=:./-]+$/;

/** `s` on one visible line: control, bidi and zero-width characters shown as \x.. / \u{..}. */
export function visibleText(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u061c]/g, (c) => {
    const n = c.charCodeAt(0);
    return n < 0x100 ? `\\x${n.toString(16).padStart(2, "0")}` : `\\u{${n.toString(16)}}`;
  });
}

/**
 * The one printer of commands for the owner to paste. Values can come from a cloned repo or a
 * session, and no quoting is safe in bash, PowerShell and cmd.exe at once, so a command is printed
 * only when every value is PASTE_SAFE. Otherwise it prints an instruction naming the command with
 * the placeholder left in and the value to put there, in "..." so it can't read as Orchid's own
 * words, with `"` and control characters escaped (\x..): a Windows path keeps single backslashes.
 * `inline` puts a pasteable command in backticks, for a sentence.
 */
export function ownerCommand(c: OwnerCommand, inline = false): string {
  const odd = Object.entries(c.values).filter(([, v]) => !PASTE_SAFE.test(v));
  if (!odd.length) {
    const line = commandArgs(c).join(" ");
    return inline ? `\`${line}\`` : line;
  }
  const template = c.words.map((w) => (odd.some(([k]) => k === w) ? w : Object.hasOwn(c.values, w) ? c.values[w]! : w)).join(" ");
  const fill = odd.map(([k, v]) => `${k} replaced by "${visibleText(v).replaceAll('"', "\\x22")}"`).join(" and ");
  return `${inline ? "" : "Run "}\`${template}\` with ${fill} (quoted the way your shell needs)${inline ? "" : "."}`;
}

/**
 * The install commands for `plugins`, one per step, in order. Callers print them separately, never
 * joined by a shell separator: Windows PowerShell 5.1 rejects `&&`, and `;` runs on after a failure.
 */
export function pluginInstallCommands(plugins: string[], marketplace?: string, inline = false): string[] {
  return plugins.flatMap((p) => pluginInstallSteps(p, marketplace)).map((c) => ownerCommand(c, inline));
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
