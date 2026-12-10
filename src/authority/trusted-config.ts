import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * The config as the owner approved it, for every reader in the daemon's process (#343 review).
 *
 * While a supervisor runs, a program an agent runs (node, python) can rewrite orchid.config.json
 * past every hook; the authority watch finds it and puts the owner keys back on its next look.
 * Until then, anything in the daemon's process that read the config from disk acted on the forged
 * keys: the watch put the roadmap's section back into the file the forged `roadmap` named (and
 * then thought it done), and the approvals pass wrote the owner's answer there. The class: a
 * decision about what to protect, restore or write with the owner's authority taken from the
 * config on disk, which may be forged, instead of from the owner-approved baseline.
 *
 * So the watch registers its baseline here while it runs, and the readers of the config file
 * (loadConfig, projectBase, ownerDirection) take the owner keys from it: the owner's own config
 * when Orchid started, or as it landed on the base branch since. Keys that are not the owner's
 * are still read from disk. Outside a running watch (the owner's terminal with Orchid stopped, an
 * agent's own process) nothing is registered and the file on disk is read as before.
 *
 * Nothing here imports another module of Orchid's: the config module and the protected paths
 * both read it.
 */

/** The owner-approved config: its raw JSON, or undefined when the baseline could not be read (every owner key then unset). */
export interface TrustedConfig {
  config: Record<string, unknown> | undefined;
}

const baselines = new Map<string, () => TrustedConfig | undefined>();

function keys(root: string): string[] {
  const out = [path.resolve(root)];
  try {
    const real = realpathSync(root);
    if (!out.includes(real)) out.push(real);
  } catch {
    // Not there (yet): the plain path only.
  }
  return out;
}

/** Register the owner-approved config for the checkout at `root`; returns the function that takes it away again. */
export function trustConfigOf(root: string, baseline: () => TrustedConfig | undefined): () => void {
  const at = keys(root);
  for (const k of at) baselines.set(k, baseline);
  return () => {
    for (const k of at) if (baselines.get(k) === baseline) baselines.delete(k);
  };
}

/** The owner-approved config for `root` while a watch over it runs in this process; undefined when none does. */
export function trustedConfig(root: string): TrustedConfig | undefined {
  for (const k of keys(root)) {
    const get = baselines.get(k);
    if (get) return get();
  }
  return undefined;
}
