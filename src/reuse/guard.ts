import { existsSync, statSync } from "node:fs";
import type { GateEventPayload } from "../ledger/gate-names.js";
import path from "node:path";
import { gateMode, type OrchidConfig } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import { ownsPath } from "../streams/next.js";
import { buildCatalog, type Catalog, loadCatalog, saveCatalog, similar } from "./catalog.js";

/**
 * Search before create. A new file in a protected folder (shared components, icons,
 * styles) needs a note first saying what the agent checked and why none of it fits.
 * In warn mode the write goes ahead with the suggestions added to the agent's context;
 * in block mode it is refused until `orchid reuse justify` records the note.
 */

export interface GuardVerdict {
  /** Refuse the tool call with this reason. */
  deny?: string;
  /** Let it through, with this added to the agent's context. */
  context?: string;
}

/** The checkout a file belongs to: the folder holding the nearest `.git`. */
export function checkoutRoot(file: string, fallback: string): string {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return fallback;
    dir = up;
  }
}

export function relPath(file: string, root: string): string {
  const abs = path.resolve(root, file);
  return path.relative(checkoutRoot(abs, root), abs).split(path.sep).join("/");
}

export const justifyKey = (rel: string) => `reuse.justified:${rel}`;

/** The catalog, built on first use and rebuilt when it is more than an hour old. */
export function currentCatalog(root: string, orchidDir: string, config: OrchidConfig, now = Date.now()): Catalog {
  const cached = loadCatalog(orchidDir);
  if (cached && now - Date.parse(cached.built_at) < 3_600_000) return cached;
  const fresh = buildCatalog(root, config.reuse, new Date(now));
  try {
    saveCatalog(orchidDir, fresh);
  } catch {
    // Read-only: use it without saving.
  }
  return fresh;
}

export function searchBeforeCreate(
  ledger: Ledger,
  config: OrchidConfig,
  paths: { root: string; dir: string },
  file: string,
  agent?: string,
): GuardVerdict {
  const mode = gateMode(config, "reuse");
  if (mode === "off" || !config.reuse.protected.length || !file) return {};
  const abs = path.resolve(paths.root, file);
  try {
    if (existsSync(abs) && statSync(abs).isFile()) return {}; // editing, not creating
  } catch {
    return {};
  }
  const rel = relPath(abs, paths.root);
  if (!ownsPath(config.reuse.protected, rel)) return {};
  if (ledger.getSetting(justifyKey(rel))) return {};

  const catalog = currentCatalog(paths.root, paths.dir, config);
  const like = similar(catalog, path.basename(rel), 8);
  const area = config.reuse.protected.find((g) => ownsPath([g], rel));
  const list = like.length ? like.map((e) => `  - ${e.name} (${e.kind}, ${e.file}:${e.line})`).join("\n") : "  (nothing with a similar name; check with orchid catalog --query <words>)";
  const how = `${config.hookCommand} reuse justify ${rel} --checked "<names you looked at>" --reason "<why none of them fits>"`;
  const message =
    `Orchid: ${rel} would be a new file in a shared area (${area}). Reuse what exists before writing your own. Similar:\n${list}\n` +
    `If none fits, record what you checked, then write the file again: ${how}`;
  const event = { rule: "search_before_create", gate: "reuse", file: rel, agent: agent ?? null, similar: like.map((e) => e.name) } satisfies GateEventPayload;
  if (mode === "block") {
    ledger.logEvent("gate.blocked", event, "hook");
    return { deny: message };
  }
  ledger.logEvent("gate.would_block", event, "hook");
  return { context: message.replace("then write the file again", "for the record (block mode will require it)") };
}

/**
 * Record what was checked before creating `rel`. The checked names must be in the catalog
 * (or be existing files), so the note reflects a real search.
 */
export function justify(
  ledger: Ledger,
  config: OrchidConfig,
  paths: { root: string; dir: string },
  file: string,
  checked: string[],
  reason: string,
  actor: string,
): { rel: string; unknown: string[] } {
  // "file#--token" records a note for one new design token in that file.
  const hash = file.lastIndexOf("#");
  const token = hash > 0 && file.slice(hash + 1).startsWith("--") ? file.slice(hash + 1) : undefined;
  const rel = relPath(token ? file.slice(0, hash) : file, paths.root) + (token ? `#${token}` : "");
  if (!reason.trim()) throw new Error("Say why none of the existing pieces fits (--reason).");
  if (!checked.length) throw new Error("Name what you checked (--checked), from orchid catalog.");
  const catalog = currentCatalog(paths.root, paths.dir, config);
  const known = new Set(catalog.entries.flatMap((e) => [e.name, e.file]));
  const unknown = checked.filter((c) => !known.has(c) && !existsSync(path.resolve(paths.root, c)));
  if (unknown.length === checked.length) {
    throw new Error(`None of ${checked.join(", ")} is in the catalog or is a file. Look with: ${config.hookCommand} catalog --query <words>`);
  }
  ledger.setSetting(justifyKey(rel), JSON.stringify({ checked, reason, by: actor, at: new Date().toISOString() }));
  ledger.logEvent("reuse.justified", { file: rel, checked, reason }, actor);
  return { rel, unknown };
}
