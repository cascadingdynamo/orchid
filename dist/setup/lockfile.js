import { existsSync } from "node:fs";
import path from "node:path";
const NPM = ["registry.npmjs.org"];
const PYPI = ["pypi.org", "files.pythonhosted.org"];
export const LOCKFILES = [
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
    { file: "Cargo.lock", hosts: ["crates.io", "index.crates.io", "static.crates.io"] },
    { file: "go.sum", hosts: ["proxy.golang.org", "sum.golang.org"] },
];
/** The known lockfiles present in `root`, in the list's order. */
export function lockfilesIn(root, exists = existsSync) {
    return LOCKFILES.filter((l) => exists(path.join(root, l.file)));
}
/**
 * The `worktreeSetup` that `orchid init` and `orchid adopt` draft: the install command for the
 * project's lockfile, or none. Without a lockfile there is nothing to reproduce, so no guess.
 */
export function setupFromLockfile(root) {
    const hit = lockfileIn(root);
    return hit ? [hit.command] : [];
}
/**
 * The project's lockfile and its install command, or undefined without one. With two that
 * install differently the first wins; `lockfileConflict` names them so the owner can choose.
 */
export function lockfileIn(root) {
    const hit = lockfilesIn(root).find((l) => l.install);
    return hit && { file: hit.file, command: hit.install, ...(hit.testScript ? { testScript: hit.testScript } : {}) };
}
/** Two or more lockfiles whose installs differ (a package-lock.json beside a yarn.lock), or undefined. */
export function lockfileConflict(root) {
    const installable = lockfilesIn(root).filter((l) => l.install);
    return new Set(installable.map((l) => l.install)).size > 1 ? installable.map((l) => l.file) : undefined;
}
/** "package-lock.json and yarn.lock", or "a, b and c": the conflict in one phrase. */
export const lockfileList = (files) => (files.length > 1 ? `${files.slice(0, -1).join(", ")} and ${files.at(-1)}` : (files[0] ?? ""));
