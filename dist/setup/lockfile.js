import { existsSync } from "node:fs";
import path from "node:path";
import { ECOSYSTEMS } from "../ecosystems.js";
export const LOCKFILES = ECOSYSTEMS.flatMap((e) => e.lockfiles.map((l) => ({
    file: l.file,
    ...(typeof l.install === "string" ? { install: l.install } : {}),
    ...(l.testScript ? { testScript: l.testScript } : {}),
    hosts: l.registries,
})));
/** An install command for messages that teach the `worktreeSetup` syntax. */
export const EXAMPLE_INSTALL = LOCKFILES.find((l) => l.install).install;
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
