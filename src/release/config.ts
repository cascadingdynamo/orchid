import { UNRESOLVED_BASE } from "../git/base-branch.js";
import { BUMPS, schemeProblem, type Bump, type BumpRules, type PrereleaseConfig } from "./version.js";

/**
 * How a project versions its releases (`release` in orchid.config.json): a preset plus any
 * overrides. Every key is optional; what is left out comes from the preset.
 */

/** A file that holds the version: a path (JSON "version", or TOML `version = "..."`), or a path with a regex whose first group is the version. */
export type VersionFile = string | { path: string; pattern: string };

export interface ChangelogConfig {
  file: string;
  /** "grouped": a heading per section; "flat": one list with the section as a prefix. */
  format: "grouped" | "flat";
  /** Heading for each release: {version}, {tag} and {date} (YYYY-MM-DD). */
  heading: string;
  /** Commit type to section title, in order. "breaking" names the section for breaking changes. Types not listed are left out. */
  sections: Record<string, string>;
  /** Add the short commit hash to each line. */
  hashes: boolean;
}

export interface ReleaseConfig {
  /**
   * Versioning on or off. On by default for new projects; `orchid adopt` drafts it off, since an
   * existing project already has its own way to release. Off: no releases, no milestone
   * proposals, no versioning standard. `release next` and `release check` still answer.
   */
  enabled: boolean;
  preset: string;
  /** "semver", "calver", or a template such as "{major}.{minor}" or "{YY}.{MM}.{micro}". */
  scheme: string;
  /** The first version, when there is no release tag yet (semver-style schemes only). */
  initial: string;
  tagPrefix: string;
  types: BumpRules["types"];
  breaking: Bump;
  zeroMajor: BumpRules["zeroMajor"];
  prerelease: PrereleaseConfig;
  /** Mark the GitHub release as a prerelease: "auto" for a channel or a 0.x version. */
  githubPrerelease: "auto" | "always" | "never";
  /** "auto": package.json, package-lock.json, pyproject.toml, Cargo.toml where they exist. A list replaces it: name every file that holds the version. [] keeps the version in tags only. */
  files: "auto" | VersionFile[];
  changelog: ChangelogConfig | false;
  /** The branch releases are cut from. */
  branch: string;
  remote: string;
  push: boolean;
  /** Create the GitHub release (needs github.repo and gh). */
  publish: boolean;
  /** Commands that must pass before a release, such as "npm test". */
  checks: string[];
  /** Refuse to release with stale docs, broken references or out-of-date generated sections. */
  requireFreshDocs: boolean;
  /** When every task in a milestone has landed on main (or was dropped), ask the owner whether to release. */
  proposeOnMilestone: boolean;
  /** The release commit's message: {version} and {tag}. */
  commitMessage: string;
}

const SEMVER_TYPES: Record<string, Bump> = { feat: "minor", fix: "patch", perf: "patch" };

const BASE: ReleaseConfig = {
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
export const RELEASE_PRESETS: Record<string, Partial<ReleaseConfig>> = {
  /** Semver from commits; the version lives in package.json and package-lock.json (or pyproject.toml, Cargo.toml) and the tag. */
  semver: {},
  /** The tag is the only version, files stay untouched, prereleases carry numbers only. */
  "tags-only": { files: [], prerelease: { suffix: "-{n}", channels: ["build"] } },
  /** Calendar versions, 2026.12.0, then 2026.12.1 in the same month. Any releasable commit releases. */
  calver: { scheme: "calver", tagPrefix: "", types: { feat: "patch", fix: "patch", perf: "patch" }, breaking: "patch" },
  /** Strict semver from the start: breaking changes bump the major even at 0.x. */
  "semver-strict": { zeroMajor: "major" },
};

export const DEFAULT_RELEASE: ReleaseConfig = BASE;

export function releaseConfig(raw: Partial<ReleaseConfig> | undefined, where = "release"): ReleaseConfig {
  const preset = raw?.preset ?? "semver";
  const base = RELEASE_PRESETS[preset];
  if (!base) throw new Error(`${where}.preset must be one of ${Object.keys(RELEASE_PRESETS).join(", ")}`);
  const merged: ReleaseConfig = { ...BASE, ...base, ...(raw ?? {}), preset };
  merged.prerelease = { ...BASE.prerelease, ...base.prerelease, ...(raw?.prerelease ?? {}) };
  if (raw?.changelog === false) merged.changelog = false;
  else {
    const c = { ...(BASE.changelog as ChangelogConfig), ...(base.changelog || {}), ...(raw?.changelog || {}) };
    merged.changelog = c;
    if (!["grouped", "flat"].includes(c.format)) throw new Error(`${where}.changelog.format must be grouped or flat`);
  }
  const problem = schemeProblem(merged.scheme);
  if (problem) throw new Error(`${where}.scheme: ${problem}`);
  for (const [type, bump] of Object.entries(merged.types)) {
    if (!BUMPS.includes(bump)) throw new Error(`${where}.types.${type} must be one of ${BUMPS.join(", ")}`);
  }
  if (typeof merged.enabled !== "boolean") throw new Error(`${where}.enabled must be true or false`);
  if (!BUMPS.includes(merged.breaking)) throw new Error(`${where}.breaking must be one of ${BUMPS.join(", ")}`);
  if (!["major", "minor"].includes(merged.zeroMajor)) throw new Error(`${where}.zeroMajor must be major or minor`);
  if (!["auto", "always", "never"].includes(merged.githubPrerelease)) throw new Error(`${where}.githubPrerelease must be auto, always or never`);
  if (merged.files !== "auto" && !Array.isArray(merged.files)) throw new Error(`${where}.files must be "auto" or a list`);
  if (Array.isArray(merged.files)) {
    for (const f of merged.files) {
      if (typeof f === "string") continue;
      if (!f || typeof f.path !== "string" || typeof f.pattern !== "string") throw new Error(`${where}.files entries are a path or {"path", "pattern"}`);
      let re: RegExp;
      try {
        re = new RegExp(f.pattern, "m");
      } catch {
        throw new Error(`${where}.files: "${f.pattern}" is not a valid regular expression`);
      }
      if (new RegExp(`${re.source}|`).exec("")!.length < 2) throw new Error(`${where}.files: "${f.pattern}" needs a capture group around the version`);
    }
  }
  if (!merged.prerelease.suffix.includes("{n}")) throw new Error(`${where}.prerelease.suffix needs {n}, so prereleases of one version differ`);
  if (!Array.isArray(merged.checks)) throw new Error(`${where}.checks must be a list of commands`);
  if (/\s/.test(merged.tagPrefix)) throw new Error(`${where}.tagPrefix cannot hold spaces`);
  return merged;
}
