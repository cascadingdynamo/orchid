import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The lockfiles Orchid knows, and the install that reproduces each exactly. The first one present
 * wins, so a project that keeps both a package-lock and a yarn.lock gets npm.
 */
const LOCKFILES: [file: string, command: string][] = [
  ["package-lock.json", "npm ci"],
  ["npm-shrinkwrap.json", "npm ci"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
];

/**
 * The `worktreeSetup` that `orchid init` and `orchid adopt` draft: the install command for the
 * project's lockfile, or none. Without a lockfile there is nothing to reproduce, so no guess.
 */
export function setupFromLockfile(root: string): string[] {
  const hit = lockfileIn(root);
  return hit ? [hit.command] : [];
}

/** The project's lockfile and its install command, or undefined without one. */
export function lockfileIn(root: string): { file: string; command: string } | undefined {
  const hit = LOCKFILES.find(([file]) => existsSync(path.join(root, file)));
  return hit && { file: hit[0], command: hit[1] };
}
