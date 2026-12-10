import { UNRESOLVED_BASE } from "../git/base-branch.js";
import { BUMPS, schemeProblem } from "./version.js";
const SEMVER_TYPES = { feat: "minor", fix: "patch", perf: "patch" };
const BASE = {
    enabled: true,
    preset: "semver",
    scheme: "semver",
    initial: "0.1.0",
    tagPrefix: "v",
    types: SEMVER_TYPES,
    breaking: "major",
    zeroMajor: "minor",
    prerelease: { suffix: "-{channel}.{n}", channels: ["alpha", "beta", "rc"] },
    githubPrerelease: "auto",
    files: "auto",
    changelog: {
        file: "CHANGELOG.md",
        format: "grouped",
        heading: "## {version} - {date}",
        sections: { breaking: "Breaking", feat: "Added", fix: "Fixed", perf: "Performance" },
        hashes: true,
    },
    // The base branch: loadConfig fills it from the one resolver when the owner names none (#497).
    branch: UNRESOLVED_BASE,
    remote: "origin",
    push: true,
    publish: true,
    checks: [],
    requireFreshDocs: true,
    proposeOnMilestone: true,
    commitMessage: "chore(release): {tag}",
};
/** Starting points. A project picks one with `preset` and overrides any key. */
export const RELEASE_PRESETS = {
    /** Semver from commits; the version lives in package.json and package-lock.json (or pyproject.toml, Cargo.toml) and the tag. */
    semver: {},
    /** The tag is the only version, files stay untouched, prereleases carry numbers only. */
    "tags-only": { files: [], prerelease: { suffix: "-{n}", channels: ["build"] } },
    /** Calendar versions, 2026.12.0, then 2026.12.1 in the same month. Any releasable commit releases. */
    calver: { scheme: "calver", tagPrefix: "", types: { feat: "patch", fix: "patch", perf: "patch" }, breaking: "patch" },
    /** Strict semver from the start: breaking changes bump the major even at 0.x. */
    "semver-strict": { zeroMajor: "major" },
};
export const DEFAULT_RELEASE = BASE;
export function releaseConfig(raw, where = "release") {
    const preset = raw?.preset ?? "semver";
    const base = RELEASE_PRESETS[preset];
    if (!base)
        throw new Error(`${where}.preset must be one of ${Object.keys(RELEASE_PRESETS).join(", ")}`);
    const merged = { ...BASE, ...base, ...(raw ?? {}), preset };
    merged.prerelease = { ...BASE.prerelease, ...base.prerelease, ...(raw?.prerelease ?? {}) };
    if (raw?.changelog === false)
        merged.changelog = false;
    else {
        const c = { ...BASE.changelog, ...(base.changelog || {}), ...(raw?.changelog || {}) };
        merged.changelog = c;
        if (!["grouped", "flat"].includes(c.format))
            throw new Error(`${where}.changelog.format must be grouped or flat`);
    }
    const problem = schemeProblem(merged.scheme);
    if (problem)
        throw new Error(`${where}.scheme: ${problem}`);
    for (const [type, bump] of Object.entries(merged.types)) {
        if (!BUMPS.includes(bump))
            throw new Error(`${where}.types.${type} must be one of ${BUMPS.join(", ")}`);
    }
    if (typeof merged.enabled !== "boolean")
        throw new Error(`${where}.enabled must be true or false`);
    if (!BUMPS.includes(merged.breaking))
        throw new Error(`${where}.breaking must be one of ${BUMPS.join(", ")}`);
    if (!["major", "minor"].includes(merged.zeroMajor))
        throw new Error(`${where}.zeroMajor must be major or minor`);
    if (!["auto", "always", "never"].includes(merged.githubPrerelease))
        throw new Error(`${where}.githubPrerelease must be auto, always or never`);
    if (merged.files !== "auto" && !Array.isArray(merged.files))
        throw new Error(`${where}.files must be "auto" or a list`);
    if (Array.isArray(merged.files)) {
        for (const f of merged.files) {
            if (typeof f === "string")
                continue;
            if (!f || typeof f.path !== "string" || typeof f.pattern !== "string")
                throw new Error(`${where}.files entries are a path or {"path", "pattern"}`);
            let re;
            try {
                re = new RegExp(f.pattern, "m");
            }
            catch {
                throw new Error(`${where}.files: "${f.pattern}" is not a valid regular expression`);
            }
            if (new RegExp(`${re.source}|`).exec("").length < 2)
                throw new Error(`${where}.files: "${f.pattern}" needs a capture group around the version`);
        }
    }
    if (!merged.prerelease.suffix.includes("{n}"))
        throw new Error(`${where}.prerelease.suffix needs {n}, so prereleases of one version differ`);
    if (!Array.isArray(merged.checks))
        throw new Error(`${where}.checks must be a list of commands`);
    if (/\s/.test(merged.tagPrefix))
        throw new Error(`${where}.tagPrefix cannot hold spaces`);
    return merged;
}
