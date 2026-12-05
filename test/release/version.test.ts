import { describe, expect, it } from "vitest";
import { releaseConfig } from "../../src/release/config.js";
import { bumpFor, compareVersions, nextVersion, parseCommit, parsePrerelease, parseVersion, releasable, renderPrerelease, schemeProblem, splitVersion, type ParsedCommit } from "../../src/release/version.js";

const rules = { types: { feat: "minor", fix: "patch", perf: "patch" } as const, breaking: "major" as const, zeroMajor: "minor" as const };
const commits = (...msgs: string[]) => msgs.map((m, i) => parseCommit(`sha${i}`, m)).filter(Boolean) as ParsedCommit[];
const at = (iso: string) => ({ now: new Date(iso), initial: "0.1.0", zeroMajor: "minor" as const });

describe("commit parsing", () => {
  it("reads type, scope, breaking marks and issue numbers", () => {
    expect(parseCommit("a", "feat(cli)!: drop --foo (#12)\n\nCloses #14")).toMatchObject({ type: "feat", scope: "cli", breaking: true, subject: "drop --foo (#12)", issues: [12, 14] });
    expect(parseCommit("a", "chore: tidy\n\nBREAKING CHANGE: config moved")?.breaking).toBe(true);
    expect(parseCommit("a", "Merge pull request #3 from x/y")).toBeUndefined();
    expect(parseCommit("a", "added stuff")).toBeUndefined();
  });

  it("takes the largest bump; types not mapped release nothing", () => {
    expect(bumpFor(commits("docs: a", "test: b", "chore: c"), rules)).toBe("none");
    expect(bumpFor(commits("docs: a", "fix: b"), rules)).toBe("patch");
    expect(bumpFor(commits("fix: b", "feat: c"), rules)).toBe("minor");
    expect(bumpFor(commits("feat: c", "chore!: d"), rules)).toBe("major");
    expect(bumpFor(commits("fix: a"), { ...rules, types: { fix: "minor" } })).toBe("minor");
    expect(releasable(commits("docs: a", "fix: b", "refactor!: c"), rules).map((c) => c.subject)).toEqual(["b", "c"]);
  });
});

describe("semver", () => {
  it("bumps and zeroes the numbers after it", () => {
    expect(nextVersion("semver", "1.2.3", "patch", at("2026-12-05"))).toBe("1.2.4");
    expect(nextVersion("semver", "1.2.3", "minor", at("2026-12-05"))).toBe("1.3.0");
    expect(nextVersion("semver", "1.2.3", "major", at("2026-12-05"))).toBe("2.0.0");
  });

  it("keeps breaking changes at minor before 1.0, unless zeroMajor is major", () => {
    expect(nextVersion("semver", "0.4.1", "major", at("2026-12-05"))).toBe("0.5.0");
    expect(nextVersion("semver", "0.4.1", "major", { ...at("2026-12-05"), zeroMajor: "major" })).toBe("1.0.0");
  });

  it("starts at the initial version", () => {
    expect(nextVersion("semver", null, "patch", at("2026-12-05"))).toBe("0.1.0");
  });

  it("handles a custom template without a patch number", () => {
    expect(schemeProblem("{major}.{minor}")).toBeUndefined();
    expect(nextVersion("{major}.{minor}", "1.2", "patch", at("2026-12-05"))).toBe("1.3");
    expect(nextVersion("{major}.{minor}", "1.2", "major", at("2026-12-05"))).toBe("2.0");
    expect(nextVersion("r{major}", "r7", "patch", at("2026-12-05"))).toBe("r8");
  });
});

describe("calver", () => {
  it("counts within a month and restarts in a new one", () => {
    expect(nextVersion("calver", null, "patch", at("2026-12-05"))).toBe("2026.12.0");
    expect(nextVersion("calver", "2026.12.0", "patch", at("2026-12-20"))).toBe("2026.12.1");
    expect(nextVersion("calver", "2026.12.4", "patch", at("2027-01-02"))).toBe("2027.01.0");
    expect(nextVersion("{YY}.{MM}.{micro}", "26.12.1", "minor", at("2026-12-30"))).toBe("26.12.2");
  });

  it("refuses schemes that cannot work", () => {
    expect(schemeProblem("{YYYY}.{MM}")).toMatch(/micro/);
    expect(schemeProblem("{YYYY}.{major}")).toMatch(/mixes/);
    expect(schemeProblem("{foo}.{patch}")).toMatch(/unknown/);
    expect(() => releaseConfig({ scheme: "{YYYY}" })).toThrow(/release.scheme/);
  });
});

describe("parsing and comparing", () => {
  it("parses by the scheme and compares numerically", () => {
    expect(parseVersion("semver", "1.10.0")).toEqual({ major: 1, minor: 10, patch: 0 });
    expect(parseVersion("semver", "1.10")).toBeUndefined();
    expect(compareVersions("semver", "1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(splitVersion("semver", "1.2.10-beta.3")).toEqual({ core: "1.2.10", suffix: "-beta.3" });
  });

  it("renders and reads prerelease suffixes", () => {
    const pre = { suffix: "-{channel}.{n}", channels: ["beta"] };
    expect(renderPrerelease(pre, "beta", 2)).toBe("-beta.2");
    expect(parsePrerelease(pre, "-beta.2")).toEqual({ channel: "beta", n: 2 });
    expect(parsePrerelease({ suffix: "-{n}", channels: ["build"] }, "-7")).toEqual({ channel: "", n: 7 });
  });
});

describe("release config", () => {
  it("applies a preset, then the overrides", () => {
    const c = releaseConfig({ preset: "calver", tagPrefix: "rel-", changelog: { format: "flat" } as never });
    expect(c.scheme).toBe("calver");
    expect(c.tagPrefix).toBe("rel-");
    expect(c.changelog && c.changelog.format).toBe("flat");
    expect(c.changelog && c.changelog.file).toBe("CHANGELOG.md");
    expect(releaseConfig({ preset: "tags-only" }).files).toEqual([]);
    expect(releaseConfig({ changelog: false }).changelog).toBe(false);
  });

  it("explains bad settings", () => {
    expect(() => releaseConfig({ preset: "nope" })).toThrow(/preset/);
    expect(() => releaseConfig({ types: { feat: "huge" as never } })).toThrow(/types.feat/);
    expect(() => releaseConfig({ files: [{ path: "VERSION", pattern: "v.*" }] })).toThrow(/capture group/);
    expect(() => releaseConfig({ prerelease: { suffix: "-{channel}", channels: ["beta"] } })).toThrow(/\{n\}/);
  });
});
