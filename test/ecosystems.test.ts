import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { ECOSYSTEMS, fromAll } from "../src/ecosystems.js";
import { unwrappedKind } from "../src/jobs/kinds.js";
import { CODE, SKIP } from "../src/setup/adopt.js";
import { LOCKFILES } from "../src/setup/lockfile.js";
import { AUTO_FILES } from "../src/release/release.js";
import { runsProjectCode } from "../src/supervisor/restricted.js";

/**
 * The ecosystem table (#252). The lists that used to hold this knowledge each in their own file
 * are views of src/ecosystems.ts now; the values below are what those lists held before the move,
 * so the consolidation changes no behaviour.
 */
describe("the ecosystem table (#252)", () => {
  it("gives every lockfile registries and an install (a command, or the reason there is none)", () => {
    const rows = ECOSYSTEMS.flatMap((e) => e.lockfiles);
    expect(rows.length).toBeGreaterThan(0);
    for (const l of rows) {
      expect(l.registries.length, l.file).toBeGreaterThan(0);
      if (typeof l.install === "string") expect(l.install.trim(), l.file).not.toBe("");
      else expect(l.install.none.trim(), l.file).not.toBe("");
    }
  });

  it("marks every fallback test and build command as inferred", () => {
    for (const e of ECOSYSTEMS) {
      if (e.test) expect(e.test.confidence, e.name).toBe("inferred");
      if (e.build) expect(e.build.confidence, e.name).toBe("inferred");
    }
  });

  it("classifies every lockfile's test script as a test, so the evidence gate sees it", () => {
    for (const l of LOCKFILES) if (l.testScript) expect(unwrappedKind(l.testScript, DEFAULT_CONFIG), l.file).toBe("test");
  });

  it("keeps the lockfiles, their installs and hosts as they were", () => {
    expect(LOCKFILES.map((l) => [l.file, l.install ?? null, l.testScript ?? null])).toEqual([
      ["package-lock.json", "npm ci", "npm test"],
      ["npm-shrinkwrap.json", "npm ci", "npm test"],
      ["pnpm-lock.yaml", "pnpm install --frozen-lockfile", "pnpm test"],
      ["yarn.lock", "yarn install --frozen-lockfile", "yarn test"],
      ["bun.lockb", "bun install --frozen-lockfile", "bun run test"],
      ["bun.lock", "bun install --frozen-lockfile", "bun run test"],
      ["requirements.txt", null, null],
      ["poetry.lock", null, null],
      ["uv.lock", null, null],
      ["Pipfile.lock", null, null],
      ["Cargo.lock", null, null],
      ["go.sum", null, null],
    ]);
    expect(LOCKFILES.find((l) => l.file === "yarn.lock")?.hosts).toEqual(["registry.yarnpkg.com", "registry.npmjs.org", "repo.yarnpkg.com"]);
    expect(LOCKFILES.find((l) => l.file === "Cargo.lock")?.hosts).toEqual(["crates.io", "index.crates.io", "static.crates.io"]);
  });

  it("keeps release's auto version files in order", () => {
    expect(AUTO_FILES).toEqual(["package.json", "package-lock.json", "pyproject.toml", "Cargo.toml"]);
  });

  it("keeps adopt's code extensions and skipped folders", () => {
    const before = "ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|cs|cpp|c|h|vue|svelte|php|dart|lua|ex|exs|scala".split("|");
    expect(new Set(fromAll((e) => e.extensions))).toEqual(new Set(before));
    for (const ext of before) expect(CODE.test(`a.${ext}`), ext).toBe(true);
    expect(CODE.test("a.sh")).toBe(false);
    expect(CODE.test("a.tsx.bak")).toBe(false);
    expect(SKIP).toEqual(new Set(["node_modules", ".git", "dist", "build", "out", ".orchid", "coverage", ".next", ".turbo", "vendor", "target", ".venv", "venv", "__pycache__"]));
  });

  it("keeps restricted mode's runners", () => {
    const before =
      "npm|pnpm|yarn|bun|npx|pnpx|bunx|corepack|make|gmake|just|cargo|go|rustc|gcc|cc|clang|g++|javac|java|dotnet|pytest|py.test|tox|nox|hatch|poetry|pipenv|uv|uvx|gradle|gradlew|mvn|mvnw|ant|rake|bundle|rails|rspec|composer|phpunit|deno|turbo|nx|lerna|vitest|jest|mocha|ava|tap|playwright|cypress|eslint|prettier|biome|tsc|tsx|ts-node|esbuild|vite|webpack|rollup|parcel|babel|ruff|mypy|pyright|flake8|pylint|black|isort|cmake|ninja|meson|bazel|bazelisk|scons|node|nodejs|python|python2|python3|ruby|perl|php|lua|Rscript|julia|bash|sh|zsh|dash|fish|ksh|pwsh|powershell|xargs|env|nohup|watch|time|timeout|nice|strace|ltrace|find".split("|");
    expect(new Set(fromAll((e) => e.runners))).toEqual(new Set(before));
    for (const name of before) expect(runsProjectCode([name]), name).toBe(true);
    // Names are matched as commandName() folds them: the old list's `Rscript` never matched.
    expect(runsProjectCode(["Rscript", "x.R"])).toBe(true);
    expect(runsProjectCode(["NPM.cmd", "test"])).toBe(true);
    // Escaped, not patterns: `py.test` is not `pyXtest`, `g++` not `gg`.
    for (const name of ["pyXtest", "gg", "g", "npmx", "xnpm", "cat", "git"]) expect(runsProjectCode([name]), name).toBe(false);
  });

  it("keeps the default job-kind patterns", () => {
    expect(new Set(DEFAULT_CONFIG.jobKinds.test!.patterns)).toEqual(
      new Set(["npm test", "npm run test", "npx vitest", "vitest", "pnpm test", "yarn test", "pytest", "python -m pytest", "python3 -m pytest", "bun run test", "bun test", "make test", "make check"]),
    );
    expect(new Set(DEFAULT_CONFIG.jobKinds.build!.patterns)).toEqual(new Set(["npm run build", "pnpm build", "yarn build", "make build"]));
  });
});

// ---------------------------------------------------------------------------------------------
// The guard: ecosystem facts live in the table and nowhere else in src/.

const SRC = path.join(__dirname, "..", "src");
const TABLE = "ecosystems.ts";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

/**
 * The table's distinctive facts: file names, registry hosts and commands. Program names alone
 * (`go`, `make`, `node`) are ordinary words, so the runners are not searched for.
 */
function factTokens(): string[] {
  const words = ECOSYSTEMS.flatMap((e) => [
    ...(e.manifest ? [e.manifest] : []),
    ...e.manifestRegistries,
    ...(e.template?.markers ?? []),
    ...e.lockfiles.flatMap((l) => [l.file, ...l.registries, ...(typeof l.install === "string" ? [l.install] : []), ...(l.testScript ? [l.testScript] : [])]),
    ...e.versionFiles.map((v) => v.file),
    ...(e.test ? [e.test.command, ...e.test.markers] : []),
    ...(e.build ? [e.build.command] : []),
    ...(e.jobKinds.test ?? []),
    ...(e.jobKinds.build ?? []),
  ]);
  return [...new Set(words)];
}

/**
 * Uses outside the table that are not facts about a project's ecosystem, each with its reason.
 * Keyed by file, then by a snippet of the line itself: an exception covers that one use, so a
 * second copy of the same token elsewhere in the file is still caught.
 */
interface Exception {
  token: string;
  /** Text the exempted line contains, beside the token. */
  line: string;
  reason: string;
}
const NOT_ECOSYSTEM_FACTS: Record<string, Exception[]> = {
  "update/update.ts": [{ token: "package.json", line: "readFileSync(path.join(root, \"package.json\")", reason: "the version of Orchid's own install" }],
  "cli/app.ts": [{ token: "package.json", line: "readFileSync(path.join(root, \"package.json\")", reason: "the version of Orchid's own install" }],
  "reuse/catalog.ts": [
    { token: "package.json", line: "createRequire(path.join(root, \"package.json\"))", reason: "resolves the project's own modules from its root (createRequire needs a file path)" },
  ],
  // Security lists name programs for what they do, not as ecosystem facts: a table row must
  // never widen what an agent may run without asking (docs/decisions, #252).
  "config.ts": [{ token: "pytest", line: "workerBash: [", reason: "workerBash: the programs a worker may run, a security default" }],
  "authority/git-line.ts": [{ token: "pytest", line: "const INERT = new Set([", reason: "INERT: programs that take git as a plain argument" }],
};

const exempt = (file: string, token: string, line: string) => (NOT_ECOSYSTEM_FACTS[file] ?? []).some((e) => e.token === token && line.includes(e.line));

/** Code lines only: whole-line comments are prose, where naming an example is fine. */
function codeLines(text: string): { n: number; line: string }[] {
  return text
    .split("\n")
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => !/^\s*(\/\/|\/\*|\*)/.test(line));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A token as a whole word: not inside a longer name on either side. A full stop after it ends a
 * sentence ("npm test.") unless a name goes on (package.json.bak).
 */
const tokenRe = (t: string) => new RegExp(`(^|[^\\w.-])${escapeRe(t)}($|[^\\w.-]|\\.(?!\\w))`);

describe("ecosystem facts live only in the table (#252)", () => {
  it("names no ecosystem file, registry or command anywhere else in src/", () => {
    const tokens = factTokens().map((t) => ({ t, re: tokenRe(t) }));
    const offenders: string[] = [];
    for (const f of files(SRC)) {
      const r = rel(f);
      if (r === TABLE) continue;
      for (const { n, line } of codeLines(readFileSync(f, "utf8"))) {
        for (const { t, re } of tokens) if (re.test(line) && !exempt(r, t, line)) offenders.push(`${r}:${n} ${t}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("would catch a copy: the guard sees a lockfile name in code", () => {
    const tokens = factTokens();
    expect(tokens).toEqual(expect.arrayContaining(["bun.lockb", "Cargo.toml", "registry.npmjs.org", "npm ci", "cargo test", "make check"]));
    const line = 'const L = ["yarn.lock", "x"];';
    expect(tokens.some((t) => tokenRe(t).test(line))).toBe(true);
  });

  it("would catch a token that ends a sentence, but not one inside a longer name", () => {
    expect(tokenRe("npm test").test('"record it as evidence: orchid run test -- npm test. "')).toBe(true);
    expect(tokenRe("npm test").test("run npm test.")).toBe(true);
    expect(tokenRe("package.json").test('"package.json.bak"')).toBe(false);
    expect(tokenRe("package.json").test('"my-package.json"')).toBe(false);
    expect(tokenRe("npm test").test('"npm test-all"')).toBe(false);
  });

  it("exempts one line, not the whole file: a second copy in an excepted file is caught", () => {
    expect(exempt("config.ts", "pytest", '  workerBash: ["git", "pytest"],')).toBe(true);
    expect(exempt("config.ts", "pytest", 'const RUNNERS = ["pytest"];')).toBe(false);
    expect(exempt("config.ts", "npm ci", '  workerBash: ["npm ci"],')).toBe(false);
  });

  it("keeps the exceptions honest: each still matches a code line that names its token", () => {
    for (const [file, list] of Object.entries(NOT_ECOSYSTEM_FACTS)) {
      const lines = codeLines(readFileSync(path.join(SRC, file), "utf8")).map((l) => l.line);
      for (const e of list) expect(lines.some((l) => l.includes(e.line) && tokenRe(e.token).test(l)), `${file} ${e.token}`).toBe(true);
    }
  });
});
