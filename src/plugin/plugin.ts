import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Every file under `dir`, relative, sorted. */
function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full));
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
