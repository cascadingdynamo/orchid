import { existsSync } from "node:fs";
import path from "node:path";
import { ECOSYSTEMS } from "../ecosystems.js";

/**
 * The lockfiles Orchid knows, from the ecosystem table (src/ecosystems.ts, #252): the install that
 * reproduces each exactly (where Orchid drafts one), how its package scripts run, and the hosts
 * its package manager downloads from. Read by the worktree setup, adopt's test command, the
 * evidence gate and the sandbox's network allowlist.
 */
export interface Lockfile {
  file: string;
  /** The exact install, for `worktreeSetup`; none where the table says the lockfile doesn't settle it. */
  install?: string;
  /** The package's test script run with this package manager. JS package managers only. */
  testScript?: string;
  hosts: string[];
}

export const LOCKFILES: readonly Lockfile[] = ECOSYSTEMS.flatMap((e) =>
  e.lockfiles.map((l) => ({
    file: l.file,
    ...(typeof l.install === "string" ? { install: l.install } : {}),
    ...(l.testScript ? { testScript: l.testScript } : {}),
    hosts: l.registries,
  })),
);

/** An install command for messages that teach the `worktreeSetup` syntax. */
export const EXAMPLE_INSTALL = LOCKFILES.find((l) => l.install)!.install!;

/** The known lockfiles present in `root`, in the list's order. */
export function lockfilesIn(root: string, exists: (p: string) => boolean = existsSync): Lockfile[] {
  return LOCKFILES.filter((l) => exists(path.join(root, l.file)));
}

/**
 * The `worktreeSetup` that `orchid init` and `orchid adopt` draft: the install command for the
 * project's lockfile, or none. Without a lockfile there is nothing to reproduce, so no guess.
 */
export function setupFromLockfile(root: string): string[] {
  const hit = lockfileIn(root);
  return hit ? [hit.command] : [];
}

/**
 * The project's lockfile and its install command, or undefined without one. With two that
 * install differently the first wins; `lockfileConflict` names them so the owner can choose.
 */
export function lockfileIn(root: string): { file: string; command: string; testScript?: string } | undefined {
  const hit = lockfilesIn(root).find((l) => l.install);
  return hit && { file: hit.file, command: hit.install!, ...(hit.testScript ? { testScript: hit.testScript } : {}) };
}

/** Two or more lockfiles whose installs differ (a package-lock.json beside a yarn.lock), or undefined. */
export function lockfileConflict(root: string): string[] | undefined {
  const installable = lockfilesIn(root).filter((l) => l.install);
  return new Set(installable.map((l) => l.install)).size > 1 ? installable.map((l) => l.file) : undefined;
}

/** "package-lock.json and yarn.lock", or "a, b and c": the conflict in one phrase. */
export const lockfileList = (files: string[]) => (files.length > 1 ? `${files.slice(0, -1).join(", ")} and ${files.at(-1)}` : (files[0] ?? ""));
