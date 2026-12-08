/**
 * What Orchid knows about each ecosystem, in one table (#252). Before this, about eight lists in
 * as many files each held part of it (lockfiles, registries, version files, adopt's survey, the
 * preset detection, code extensions and skipped folders, restricted mode's runners, the job-kind
 * patterns), and they drifted: bun.lockb was in one list and not another, Cargo.toml in release's
 * list and not adopt's. Every one of those lists is now a view of this table, and a guard test
 * (test/ecosystems.test.ts) refuses ecosystem file names, registry hosts and commands anywhere else
 * in src/. Plain data: adding an ecosystem is adding a row (and a fixture), never code.
 *
 * Commands here are conventions, not discoveries: they are marked inferred, and #249's discovery
 * (the project's own config, CI and task runners) comes before them. A lockfile alone never
 * settles an install where the row says so (`install: { none }`).
 */
const inferred = (command) => ({ command, confidence: "inferred" });
/** The `version = "..."` line of a TOML manifest (Cargo.toml, pyproject.toml). */
export const TOML_VERSION = /^version\s*=\s*"([^"]*)"/m;
const NPM = ["registry.npmjs.org"];
const PYPI = ["pypi.org", "files.pythonhosted.org"];
const PYTHON_INSTALL = { none: "which tool installs it (pip, uv, Poetry or Pipenv) is the project's choice; #249's discovery finds it" };
/** Order matters: the first lockfile with an install wins, and detectTemplate takes the first preset that matches. */
export const ECOSYSTEMS = [
    {
        name: "node",
        manifest: "package.json",
        manifestRegistries: NPM,
        template: { name: "node", markers: ["package.json", "tsconfig.json"] },
        lockfiles: [
            { file: "package-lock.json", install: "npm ci", testScript: "npm test", registries: NPM },
            { file: "npm-shrinkwrap.json", install: "npm ci", testScript: "npm test", registries: NPM },
            { file: "pnpm-lock.yaml", install: "pnpm install --frozen-lockfile", testScript: "pnpm test", registries: NPM },
            { file: "yarn.lock", install: "yarn install --frozen-lockfile", testScript: "yarn test", registries: ["registry.yarnpkg.com", "registry.npmjs.org", "repo.yarnpkg.com"] },
            // `bun test` is bun's own test runner, not the package script.
            { file: "bun.lockb", install: "bun install --frozen-lockfile", testScript: "bun run test", registries: NPM },
            { file: "bun.lock", install: "bun install --frozen-lockfile", testScript: "bun run test", registries: NPM },
        ],
        versionFiles: [
            { file: "package.json", format: "json", auto: true },
            { file: "package-lock.json", format: "npm-lock", auto: true },
            { file: "npm-shrinkwrap.json", format: "npm-lock", auto: false },
        ],
        test: { ...inferred("npm test"), markers: ["package.json"], script: { name: "test", placeholder: "no test specified" } },
        build: { ...inferred("npm run build"), script: "build" },
        jobKinds: {
            test: ["npm test", "npm run test", "npx vitest", "vitest", "pnpm test", "yarn test", "bun run test", "bun test"],
            build: ["npm run build", "pnpm build", "yarn build"],
        },
        runners: [
            ...["npm", "pnpm", "yarn", "bun", "npx", "pnpx", "bunx", "corepack", "node", "nodejs", "turbo", "nx", "lerna"],
            ...["vitest", "jest", "mocha", "ava", "tap", "playwright", "cypress", "eslint", "prettier", "biome"],
            ...["tsc", "tsx", "ts-node", "esbuild", "vite", "webpack", "rollup", "parcel", "babel"],
        ],
        extensions: ["ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte"],
        skipDirs: ["node_modules", ".next", ".turbo"],
    },
    {
        name: "python",
        manifest: "pyproject.toml",
        manifestRegistries: [],
        template: { name: "python", markers: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"] },
        lockfiles: [
            { file: "requirements.txt", install: PYTHON_INSTALL, registries: PYPI },
            { file: "poetry.lock", install: PYTHON_INSTALL, registries: PYPI },
            { file: "uv.lock", install: PYTHON_INSTALL, registries: PYPI },
            { file: "Pipfile.lock", install: PYTHON_INSTALL, registries: PYPI },
        ],
        versionFiles: [{ file: "pyproject.toml", format: "toml", auto: true }],
        // A tests/ folder alone says nothing about the language: it needs Python files in it (#250).
        test: { ...inferred("pytest"), markers: ["pyproject.toml", "pytest.ini", "setup.cfg", "tox.ini"], filesIn: { dir: "tests", ext: ".py" } },
        jobKinds: { test: ["pytest", "python -m pytest", "python3 -m pytest"] },
        runners: ["python", "python2", "python3", "pytest", "py.test", "tox", "nox", "hatch", "poetry", "pipenv", "uv", "uvx", "ruff", "mypy", "pyright", "flake8", "pylint", "black", "isort"],
        extensions: ["py"],
        skipDirs: [".venv", "venv", "__pycache__"],
    },
    {
        name: "rust",
        manifest: "Cargo.toml",
        manifestRegistries: [],
        lockfiles: [{ file: "Cargo.lock", install: { none: "cargo fetches what Cargo.lock pins on the first build" }, registries: ["crates.io", "index.crates.io", "static.crates.io"] }],
        versionFiles: [{ file: "Cargo.toml", format: "toml", auto: true }],
        test: { ...inferred("cargo test"), markers: ["Cargo.toml"] },
        build: inferred("cargo build"),
        jobKinds: {},
        runners: ["cargo", "rustc"],
        extensions: ["rs"],
        skipDirs: ["target"],
    },
    {
        name: "go",
        manifest: "go.mod",
        manifestRegistries: [],
        lockfiles: [{ file: "go.sum", install: { none: "go fetches what go.sum pins on the first build" }, registries: ["proxy.golang.org", "sum.golang.org"] }],
        versionFiles: [],
        test: { ...inferred("go test ./..."), markers: ["go.mod"] },
        build: inferred("go build ./..."),
        jobKinds: {},
        runners: ["go"],
        extensions: ["go"],
        skipDirs: ["vendor"],
    },
    // Rows below carry only what Orchid knows so far; #254 adds the rest, each with a fixture.
    { name: "jvm", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["java", "javac", "gradle", "gradlew", "mvn", "mvnw", "ant"], extensions: ["java", "kt", "scala"], skipDirs: [] },
    { name: "dotnet", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["dotnet"], extensions: ["cs"], skipDirs: [] },
    { name: "ruby", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["ruby", "rake", "bundle", "rails", "rspec"], extensions: ["rb"], skipDirs: [] },
    { name: "php", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["php", "composer", "phpunit"], extensions: ["php"], skipDirs: ["vendor"] },
    { name: "deno", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["deno"], extensions: [], skipDirs: [] },
    { name: "c", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["gcc", "cc", "clang", "g++", "cmake", "ninja", "meson", "bazel", "bazelisk", "scons"], extensions: ["c", "cpp", "h"], skipDirs: [] },
    { name: "swift", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: [], extensions: ["swift"], skipDirs: [] },
    { name: "dart", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: [], extensions: ["dart"], skipDirs: [] },
    { name: "lua", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["lua"], extensions: ["lua"], skipDirs: [] },
    { name: "elixir", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: [], extensions: ["ex", "exs"], skipDirs: [] },
    { name: "other interpreters", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["perl", "Rscript", "julia"], extensions: [], skipDirs: [] },
    // Not ecosystems, but the same facts: task runners, shells and programs that run another program.
    {
        name: "make",
        manifestRegistries: [],
        lockfiles: [],
        versionFiles: [],
        // Known make targets only: a bare "make" prefix made `make deploy` and `make clean` builds, and evidence (#250).
        jobKinds: { test: ["make test", "make check"], build: ["make build"] },
        runners: ["make", "gmake", "just"],
        extensions: [],
        skipDirs: [],
    },
    { name: "shell", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["bash", "sh", "zsh", "dash", "fish", "ksh", "pwsh", "powershell"], extensions: [], skipDirs: [] },
    { name: "wrappers", manifestRegistries: [], lockfiles: [], versionFiles: [], jobKinds: {}, runners: ["xargs", "env", "nohup", "watch", "time", "timeout", "nice", "strace", "ltrace", "find"], extensions: [], skipDirs: [] },
];
/** The row named `name`; a typo is a programming error, so it throws. */
export function ecosystem(name) {
    const row = ECOSYSTEMS.find((e) => e.name === name);
    if (!row)
        throw new Error(`No ecosystem row "${name}"`);
    return row;
}
/** Every row's `pick`, flattened in table order with repeats dropped. */
export function fromAll(pick) {
    return [...new Set(ECOSYSTEMS.flatMap(pick))];
}
/** The version file fact for a file name (its basename), if a row knows it. */
export function versionFileFact(name) {
    for (const e of ECOSYSTEMS)
        for (const v of e.versionFiles)
            if (v.file === name)
                return v;
    return undefined;
}
