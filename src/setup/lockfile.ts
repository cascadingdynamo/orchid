import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The lockfiles Orchid knows: the install that reproduces each exactly (where Orchid drafts one),
 * how its package scripts run, and the hosts its package manager downloads from. One list, read by
 * the worktree setup, adopt's test command and the sandbox's network allowlist, so the three can't
 * drift apart (#250; the full ecosystem table is #252).
 */
export interface Lockfile {
  file: string;
  /** The exact install, for `worktreeSetup`. */
  install?: string;
  /** The package's test script run with this package manager. JS package managers only. */
  testScript?: string;
  hosts: string[];
}

const NPM = ["registry.npmjs.org"];
const PYPI = ["pypi.org", "files.pythonhosted.org"];
const CRATES = ["crates.io", "index.crates.io", "static.crates.io"];
const GO = ["proxy.golang.org", "sum.golang.org"];

export const LOCKFILES: readonly Lockfile[] = [
  { file: "package-lock.json", install: "npm ci", testScript: "npm test", hosts: NPM },
  { file: "npm-shrinkwrap.json", install: "npm ci", testScript: "npm test", hosts: NPM },
  { file: "pnpm-lock.yaml", install: "pnpm install --frozen-lockfile", testScript: "pnpm test", hosts: NPM },
  { file: "yarn.lock", install: "yarn install --frozen-lockfile", testScript: "yarn test", hosts: ["registry.yarnpkg.com", "registry.npmjs.org", "repo.yarnpkg.com"] },
  // `bun test` is bun's own test runner, not the package script.
  { file: "bun.lockb", install: "bun install --frozen-lockfile", testScript: "bun run test", hosts: NPM },
  { file: "bun.lock", install: "bun install --frozen-lockfile", testScript: "bun run test", hosts: NPM },
  { file: "requirements.txt", hosts: PYPI },
  { file: "poetry.lock", hosts: PYPI },
  { file: "uv.lock", hosts: PYPI },
  { file: "Pipfile.lock", hosts: PYPI },
  { file: "Cargo.lock", hosts: CRATES },
  { file: "go.sum", hosts: GO },
];

/** The manifests a new project has before its first install writes a lockfile, and their registry (#597). */
const MANIFESTS: readonly Pick<Lockfile, "file" | "hosts">[] = [
  { file: "package.json", hosts: NPM },
  { file: "pyproject.toml", hosts: PYPI },
  { file: "setup.py", hosts: PYPI },
  { file: "Pipfile", hosts: PYPI },
  { file: "Cargo.toml", hosts: CRATES },
  { file: "go.mod", hosts: GO },
];

/**
 * The registries the lockfiles and manifests at the top of `root` select. By name alone, never what
 * is in them: an agent writes these files, so they may only pick from the fixed lists above.
 */
export function registriesIn(root: string, exists: (p: string) => boolean = existsSync): string[] {
  return [...new Set([...LOCKFILES, ...MANIFESTS].filter((l) => exists(path.join(root, l.file))).flatMap((l) => l.hosts))];
}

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
