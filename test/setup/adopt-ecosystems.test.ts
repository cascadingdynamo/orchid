import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultDomains } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { unwrappedKind } from "../../src/jobs/kinds.js";
import { adoptPlan, releaseFor, surveyProject } from "../../src/setup/adopt.js";
import { runDoctor } from "../../src/setup/doctor.js";
import type { Shell } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * Fixture projects from the adoption investigation (#250): what adopt drafts for each must come
 * from the project's own evidence, never from another ecosystem's convention.
 */
function fixture(files: Record<string, string>, tags: string[] = []): string {
  const repo = tempRepo();
  for (const [file, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), data);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: fixture");
  for (const t of tags) git(repo, "tag", t);
  return repo;
}

const quietShell: Shell = {
  run(cmd, args) {
    if (cmd === "which" || cmd === "where") return { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  },
};
// A fixed platform with an OS sandbox: native Windows has none, so its doctor has no Network line.
const doctor = (repo: string, platform: NodeJS.Platform = "linux") =>
  runDoctor({ root: repo, env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, shell: quietShell, home: tempDir(), platform });

describe("adopt drafts only what the project's evidence supports (#250)", () => {
  it("a tests/ folder alone is no Python evidence: dotnet, php and cmake draft no pytest", () => {
    const dotnet = fixture({ "App.sln": "", "src/App/App.csproj": "<Project />\n", "tests/App.Tests/App.Tests.csproj": "<Project />\n", "tests/App.Tests/UnitTest1.cs": "class T {}\n" });
    const php = fixture({ "composer.json": "{}\n", "src/Foo.php": "<?php\n", "tests/FooTest.php": "<?php\n" });
    const cmake = fixture({ "CMakeLists.txt": "project(x)\n", "src/main.cpp": "int main(){}\n", "tests/test_main.cpp": "int t(){}\n" });
    for (const repo of [dotnet, php, cmake]) {
      const s = surveyProject(repo);
      expect(s.testCommand, repo).toBeUndefined();
      expect(adoptPlan(s)).toContain("tests: none found");
    }
    // Python files in tests/ are evidence.
    expect(surveyProject(fixture({ "tests/test_app.py": "def test_x(): pass\n" })).testCommand).toBe("pytest");
  });

  it("a Rust or Go project's drafted test command counts as a test run", () => {
    for (const [file, text] of [["Cargo.toml", "[package]\nname = \"x\"\n"], ["go.mod", "module x\n"]] as const) {
      const drafted = surveyProject(fixture({ [file]: text })).testCommand!;
      expect(unwrappedKind(drafted, DEFAULT_CONFIG), drafted).toBe("test");
    }
    expect(unwrappedKind("cargo fmt", DEFAULT_CONFIG)).toBeUndefined();
    expect(unwrappedKind("go run ./x", DEFAULT_CONFIG)).toBeUndefined();
  });

  it("pnpm and bun projects draft their own runner, not npm", () => {
    const pkg = JSON.stringify({ name: "x", scripts: { test: "vitest run" } });
    expect(surveyProject(fixture({ "package.json": pkg, "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" })).testCommand).toBe("pnpm test");
    expect(surveyProject(fixture({ "package.json": pkg, "yarn.lock": "# yarn\n" })).testCommand).toBe("yarn test");
    // `bun test` is bun's own runner, not the script: the script is `bun run test`.
    const bun = surveyProject(fixture({ "package.json": pkg, "bun.lockb": "" }));
    expect(bun.testCommand).toBe("bun run test");
    expect(bun.worktreeSetup).toEqual(["bun install --frozen-lockfile"]);
    expect(surveyProject(fixture({ "package.json": pkg, "bun.lock": "{}\n" })).testCommand).toBe("bun run test");
    expect(surveyProject(fixture({ "package.json": pkg, "package-lock.json": "{}\n" })).testCommand).toBe("npm test");
    expect(surveyProject(fixture({ "package.json": pkg })).testCommand).toBe("npm test");
    // The drafted runner is one Orchid recognises as a test.
    expect(unwrappedKind("bun run test", DEFAULT_CONFIG)).toBe("test");
  });

  it("make deploy and make clean are no build: only known make targets have a kind", () => {
    expect(unwrappedKind("make deploy", DEFAULT_CONFIG)).toBeUndefined();
    expect(unwrappedKind("make clean", DEFAULT_CONFIG)).toBeUndefined();
    expect(unwrappedKind("make install", DEFAULT_CONFIG)).toBeUndefined();
    expect(unwrappedKind("make build", DEFAULT_CONFIG)).toBe("build");
    expect(unwrappedKind("make test", DEFAULT_CONFIG)).toBe("test");
    expect(unwrappedKind("make check", DEFAULT_CONFIG)).toBe("test");
  });

  it("an unknown technology gets no npm domain, and doctor says how to set allowedDomains", () => {
    const nix = fixture({ "flake.nix": "{ }\n", "README.md": "# Thing\n\nRun `nix build`.\n" });
    expect(defaultDomains(nix)).toEqual([]);
    const tf = fixture({ "main.tf": 'terraform {}\n' });
    expect(defaultDomains(tf)).toEqual([]);
    writeFileSync(path.join(tf, "orchid.config.json"), "{}\n");
    const line = doctor(tf).find((c) => c.name === "Network");
    expect(line).toMatchObject({ level: "warn", detail: expect.stringContaining("no package registry"), fix: expect.stringContaining('"allowedDomains"') });
    // npm only with JS evidence; a known lockfile names its own registry.
    expect(defaultDomains(fixture({ "package.json": "{}\n" }))).toEqual(["registry.npmjs.org"]);
    expect(defaultDomains(fixture({ "Pipfile.lock": "{}\n" }))).toEqual(["pypi.org", "files.pythonhosted.org"]);
    // Set by the owner, or with a known lockfile: no line.
    const set = fixture({ "main.tf": "", "orchid.config.json": JSON.stringify({ agentSandbox: { allowedDomains: ["registry.terraform.io"] } }) });
    expect(doctor(set).find((c) => c.name === "Network")).toBeUndefined();
    const npm = fixture({ "package.json": "{}\n", "orchid.config.json": "{}\n" });
    expect(doctor(npm).find((c) => c.name === "Network")).toBeUndefined();
    // An empty list is the owner's choice of no network: no line either.
    const none = fixture({ "main.tf": "", "orchid.config.json": JSON.stringify({ agentSandbox: { allowedDomains: [] } }) });
    expect(doctor(none).find((c) => c.name === "Network")).toBeUndefined();
  });

  it("doctor has no Network line where no OS sandbox limits the network", () => {
    const tf = fixture({ "main.tf": "", "orchid.config.json": JSON.stringify({ agentSandbox: { required: false } }) });
    expect(doctor(tf, "win32").find((c) => c.name === "Network")).toBeUndefined();
    expect(doctor(tf).find((c) => c.name === "Network")).toBeDefined();
  });

  it("a Rust project drafts semver from Cargo.toml, the file release reads", () => {
    const rust = fixture({ "Cargo.toml": '[package]\nname = "x"\nversion = "0.3.0"\n', "src/main.rs": "fn main() {}\n" }, ["v0.3.0"]);
    const s = surveyProject(rust);
    expect(s.fileVersion).toBe("0.3.0");
    expect(releaseFor(s).preset).toBe("semver");
  });

  it("two lockfiles warn in PLAN.md and doctor, naming both", () => {
    const repo = fixture({ "package.json": JSON.stringify({ name: "x", scripts: { test: "jest" } }), "package-lock.json": "{}\n", "yarn.lock": "# yarn\n" });
    const s = surveyProject(repo);
    expect(s.lockfileConflict).toEqual(["package-lock.json", "yarn.lock"]);
    const plan = adoptPlan(s);
    expect(plan).toMatch(/package-lock\.json and yarn\.lock/);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ worktreeSetup: ["npm ci"] }));
    const line = doctor(repo).find((c) => c.name === "Lockfiles");
    expect(line).toMatchObject({ level: "warn", detail: expect.stringMatching(/package-lock\.json and yarn\.lock/) });
    // One lockfile: no warning.
    const one = fixture({ "package.json": "{}\n", "package-lock.json": "{}\n", "orchid.config.json": "{}\n" });
    expect(surveyProject(one).lockfileConflict).toBeUndefined();
    expect(doctor(one).find((c) => c.name === "Lockfiles")).toBeUndefined();
  });
});
