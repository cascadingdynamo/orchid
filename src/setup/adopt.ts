import { repoRelative } from "../git/worktrees.js";
import { execGit } from "../git/daemon-git.js";
import { writeProtected } from "../authority/protected-write.js";
import { refuseCaseCollisions } from "../archive/case-collision.js";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { hasOutOfScopeSection, hasPurposeSection } from "../direction/purpose.js";
import { CONFIG_FILE, DEFAULT_CONFIG, laneMinimum, loadConfig } from "../config.js";
import { DEFAULT_ATTRIBUTION, syncClaudeAttribution } from "../attribution/attribution.js";
import { kindOfHost, parseRemote } from "../forge/remote.js";
import { oneUrl } from "../git/remote-url.js";
import type { Issue, Milestone } from "../github/issues.js";
import { RELEASE_PRESETS } from "../release/config.js";
import { readFileVersion, versionFiles } from "../release/release.js";
import { parseVersion, SCHEMES } from "../release/version.js";
import { foundationSections, hotspots, type Hotspot } from "./hotspots.js";
import { lockfileConflict, lockfileIn, lockfileList, setupFromLockfile } from "./lockfile.js";
import { PRINCIPLES, PRINCIPLES_FILE } from "./principles.js";
import { detectTemplate } from "./wizard.js";
import { GIT_OUTPUT, PARAGRAPH_BREAK, readText } from "../text/lines.js";

/**
 * `orchid adopt`: Orchid on a project that already exists, without the hand-written conversion
 * prompts the first large project needed. It reads the project (README, layout, docs, tests, CI, tags, issues and
 * milestones) and drafts what Orchid needs: a roadmap, doc areas, a release preset and a config in
 * warn mode with the GitHub sync on dry run. Everything lands in .orchid/adopt/ with a plan for
 * the owner; `orchid adopt --apply` copies the drafts into place, never over an existing file.
 */

export interface ProjectSurvey {
  name: string;
  description?: string;
  template: string;
  /** Top-level code folders (or packages in a monorepo), each a likely stream area. */
  areas: { name: string; path: string; files: number }[];
  docs: string[];
  testCommand?: string;
  ci: string[];
  /** Release tags found, newest last. */
  tags: string[];
  /** The version files hold, if any. */
  fileVersion?: string;
  remote?: { host: string; repo: string; url: string };
  commits: number;
  /** Open milestones, with their open issue counts when the issues could be read. */
  milestones: { title: string; open?: number }[];
  /** Open issues, when they could be read. */
  openIssues?: number;
  /** Spots where the signals together justify a foundation task, ranked by how much they block future work. */
  hotspots: Hotspot[];
  worktreeSetup?: string[];
  /** Lockfiles that install differently (package-lock.json beside yarn.lock); the first one wins. */
  lockfileConflict?: string[];
}

const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", ".orchid", "coverage", ".next", ".turbo", "vendor", "target", ".venv", "venv", "__pycache__"]);
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|cs|cpp|c|h|vue|svelte|php|dart|lua|ex|exs|scala)$/;

/** The origin's URL as git prints it, one line and judged (git/remote-url.ts); none when git has none or the judge refuses it. */
function originUrl(root: string): string | undefined {
  try {
    return oneUrl(execGit(["-C", root, "remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) || undefined;
  } catch {
    return undefined;
  }
}

function git(root: string, ...args: string[]): string | undefined {
  try {
    return execGit(["-C", root, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

function countCode(dir: string, depth = 0): number {
  if (depth > 8) return 0;
  let n = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    try {
      if (statSync(full).isDirectory()) n += countCode(full, depth + 1);
      else if (CODE.test(name) && !/\.(test|spec)\./.test(name)) n++;
    } catch {
      // Unreadable: skip.
    }
    if (n > 5000) break;
  }
  return n;
}

const subdirs = (dir: string) => {
  try {
    return readdirSync(dir).filter((n) => !SKIP.has(n) && !n.startsWith(".") && statSync(path.join(dir, n)).isDirectory());
  } catch {
    return [];
  }
};

export { parseRemote };

/** A Python file in tests/ (test_x.py, conftest.py): a tests/ folder alone says nothing about the language. */
function pythonTests(dir: string, depth = 0): boolean {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  return names.some((n) => n.endsWith(".py")) || (depth < 3 && subdirs(dir).some((d) => pythonTests(path.join(dir, d), depth + 1)));
}

/**
 * The test command the project's own files support, or undefined: "none found" beats a wrong
 * guess, which PLAN.md would tell the owner to run and release checks would hold releases on (#250).
 * A package's test script runs with the package manager its lockfile names.
 */
function testCommandFor(root: string): string | undefined {
  const pkg = path.join(root, "package.json");
  if (existsSync(pkg)) {
    try {
      const j = JSON.parse(readRegularFile(pkg, PROJECT_FILE_MAX)) as { scripts?: Record<string, string> };
      if (j.scripts?.test && !/no test specified/.test(j.scripts.test)) return lockfileIn(root)?.testScript ?? "npm test";
    } catch {
      // Not valid JSON: leave it.
    }
    return undefined;
  }
  if (["pyproject.toml", "pytest.ini", "setup.cfg", "tox.ini"].some((f) => existsSync(path.join(root, f))) || pythonTests(path.join(root, "tests"))) return "pytest";
  if (existsSync(path.join(root, "Cargo.toml"))) return "cargo test";
  if (existsSync(path.join(root, "go.mod"))) return "go test ./...";
  return undefined;
}

export function surveyProject(root: string, extra: { milestones?: Milestone[]; issues?: Issue[] } = {}): ProjectSurvey {
  const readme = ["README.md", "README", "readme.md"].map((f) => path.join(root, f)).find(existsSync);
  const text = readme ? readText(readme) : "";
  const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
  const description = text
    .split(PARAGRAPH_BREAK)
    .map((p) => p.trim())
    .find((p) => p && !p.startsWith("#") && !p.startsWith("[!") && !p.startsWith("<") && !p.startsWith("```"))
    ?.replace(/\s+/g, " ")
    .slice(0, 300);

  // Areas: packages in a monorepo, else folders under src/ (or lib/, app/), else top-level code folders.
  const areas: ProjectSurvey["areas"] = [];
  for (const mono of ["packages", "apps", "services", "crates"]) for (const d of subdirs(path.join(root, mono))) areas.push({ name: d, path: `${mono}/${d}/`, files: countCode(path.join(root, mono, d)) });
  if (!areas.length) {
    const base = ["src", "lib", "app"].find((d) => existsSync(path.join(root, d)));
    const dirs = base ? subdirs(path.join(root, base)).map((d) => `${base}/${d}`) : subdirs(root).filter((d) => !["docs", "test", "tests", "scripts", "assets", "public", "static"].includes(d));
    for (const d of dirs) areas.push({ name: path.basename(d), path: `${d}/`, files: countCode(path.join(root, d)) });
  }
  const docsDir = path.join(root, "docs");
  const docs: string[] = [];
  const walkDocs = (dir: string, rel: string, depth: number) => {
    if (depth > 3) return;
    for (const n of (() => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    })()) {
      const full = path.join(dir, n);
      try {
        if (statSync(full).isDirectory()) walkDocs(full, `${rel}${n}/`, depth + 1);
        else if (n.endsWith(".md")) docs.push(`${rel}${n}`);
      } catch {
        // skip
      }
    }
  };
  if (existsSync(docsDir)) walkDocs(docsDir, "docs/", 0);

  const testCommand = testCommandFor(root);
  // The version where `orchid release` reads it, so adopt and release agree on what files carry.
  const fileVersion = versionFiles(root, { files: "auto" }).map((f) => readFileVersion(root, f).version).find(Boolean);

  const ci = [
    ...subdirs(path.join(root, ".github")).includes("workflows") ? readdirSync(path.join(root, ".github", "workflows")).map((f) => `.github/workflows/${f}`) : [],
    ...[".gitlab-ci.yml", ".woodpecker.yml", "Jenkinsfile", ".circleci/config.yml"].filter((f) => existsSync(path.join(root, f))),
  ];
  const tags = (git(root, "tag", "--list", "--sort=v:refname") ?? "").split(GIT_OUTPUT).filter(Boolean);
  const remoteUrl = originUrl(root);
  const issues = extra.issues ?? [];
  return {
    name: title ?? path.basename(root),
    description,
    template: detectTemplate(root),
    areas: areas.filter((a) => a.files > 0).sort((a, b) => b.files - a.files),
    docs: docs.sort(),
    testCommand,
    ci,
    tags,
    fileVersion,
    remote: remoteUrl ? parseRemote(remoteUrl) : undefined,
    commits: Number(git(root, "rev-list", "--count", "HEAD") ?? "0"),
    milestones: (extra.milestones ?? []).filter((m) => m.state === "open").map((m) => ({ title: m.title, ...(extra.issues ? { open: issues.filter((i) => i.state === "open" && i.milestone === m.title).length } : {}) })),
    openIssues: extra.issues ? issues.filter((i) => i.state === "open").length : undefined,
    hotspots: hotspots(root),
    worktreeSetup: setupFromLockfile(root),
    lockfileConflict: lockfileConflict(root),
  };
}

/** The release preset and overrides that fit the tags and files the project already has. */
export function releaseFor(s: ProjectSurvey): { preset: string; tagPrefix?: string; reason: string } {
  const last = s.tags.at(-1);
  if (!last) return { preset: "semver", reason: "no release tags yet: semver from commits, starting at the version your files hold" };
  const prefix = /^[^\d]*/.exec(last)?.[0] ?? "";
  const bare = last.slice(prefix.length);
  if (parseVersion(SCHEMES.calver!, bare) && Number(bare.split(".")[0]) > 1999) return { preset: "calver", ...(prefix ? { tagPrefix: prefix } : {}), reason: `your tags are calendar versions (${last})` };
  if (/^\d+\.\d+\.\d+/.test(bare)) {
    const tagsOnly = !s.fileVersion || s.fileVersion === "0.0.0";
    return { preset: tagsOnly ? "tags-only" : "semver", ...(prefix !== (RELEASE_PRESETS[tagsOnly ? "tags-only" : "semver"]?.tagPrefix ?? "v") ? { tagPrefix: prefix } : {}), reason: `your tags are semver (${last})${tagsOnly ? " and your files don't carry the version" : ""}` };
  }
  return { preset: "semver", reason: `your tags (${last}) are not semver or calver, so Orchid starts its own semver tags; set release.scheme to match yours instead` };
}

/** Docs whose name matches an area (docs/parser.md for src/parser/). */
export function docAreasFor(s: ProjectSurvey): { name: string; code: string[]; docs: string[] }[] {
  const out: { name: string; code: string[]; docs: string[] }[] = [];
  for (const a of s.areas) {
    const docs = s.docs.filter((d) => path.basename(d, ".md").toLowerCase().replace(/[^a-z0-9]/g, "") === a.name.toLowerCase().replace(/[^a-z0-9]/g, ""));
    if (docs.length) out.push({ name: a.name, code: [`${a.path}**`], docs });
  }
  return out;
}

/**
 * The roadmap adopt drafts: a header and no phases (#97). The plan comes from the owner's answers
 * (the purpose, the next release, what is out of scope), and each goal and task is accepted on its
 * own; what adopt found in the repo is input to those questions, listed in PLAN.md.
 */
export function draftRoadmap(s: ProjectSurvey): string {
  return [
    "# Roadmap",
    "",
    `The plan for ${s.name}. It starts with no phases: Orchid asks you what the project is for, what the next release should do and what is out of scope, drafts goals and tasks from your answers, and asks you to accept, change or drop each one. Accepted goals and tasks are kept in Orchid's ledger; add phases here yourself if you want them in the repo.`,
    "",
  ].join("\n");
}

/** What adopt found that could become work: offered as input to the owner's questions, never a goal on its own. */
export function foundInput(s: ProjectSurvey): string {
  const lines: string[] = [];
  for (const m of s.milestones) lines.push(`- Open milestone "${m.title}"${m.open !== undefined ? ` (${m.open} open issue(s))` : ""}.`);
  if (s.openIssues !== undefined) lines.push(`- ${s.openIssues} open issue(s).`);
  if (s.description) lines.push(`- What the README says ${s.name} is: ${s.description}`);
  const parts = [lines.length ? lines.join("\n") : "- No open milestones or issues were found."];
  parts.push(
    "",
    "### Foundations",
    "",
    ...(s.hotspots.length
      ? [
          "Spots where size, change frequency, copied code and missing tests together justify foundation work, worst first. Where the code has no tests, characterization tests come first.",
          "",
          ...foundationSections(s.hotspots).map((l) => (l.startsWith("### ") ? `#${l}` : l)),
        ]
      : ["Nothing stands out: no file is both large and often changed without tests, none is in the over-3,000-line tier, and little code is copied. Size alone is not a reason for a task."]),
  );
  return parts.join("\n");
}

/**
 * Adopted projects start with as few streams as the default lanes allow: the lanes' guaranteed
 * slots, never a literal, so the draft can't fall below what `loadConfig` accepts.
 */
export const ADOPT_STREAMS = Math.max(1, laneMinimum(DEFAULT_CONFIG.lanes));

export function draftConfig(s: ProjectSurvey): Record<string, unknown> {
  const release = releaseFor(s);
  const github = s.remote && kindOfHost(s.remote.host) ? { repo: s.remote.repo, dryRun: true } : undefined;
  return {
    enforcement: "warn",
    maxStreams: ADOPT_STREAMS,
    rules: ["CLAUDE.md"],
    standards: ["risk-review", "conventional-commits", "docs-check"],
    // Off: the project already releases its own way. The preset is ready for when the owner turns it on.
    release: { enabled: false, preset: release.preset, ...(release.tagPrefix !== undefined ? { tagPrefix: release.tagPrefix } : {}), ...(s.testCommand ? { checks: [s.testCommand] } : {}) },
    ...(github ? { github } : {}),
    ...(s.worktreeSetup?.length ? { worktreeSetup: s.worktreeSetup } : {}),
    // Shown so the owner sees the switches before applying; both on is the default.
    attribution: { ...DEFAULT_ATTRIBUTION },
  };
}

export function adoptPlan(s: ProjectSurvey): string {
  const release = releaseFor(s);
  const docAreas = docAreasFor(s);
  const remote = s.remote ? `${s.remote.host} (${s.remote.repo})` : "none";
  return `# Adopting ${s.name}

What \`orchid adopt\` found, and what it drafted in \`.orchid/adopt/\`. Review and edit the drafts,
then run \`orchid adopt --apply\`. Nothing is copied over a file you already have.

## What is here

- ${s.commits} commit(s); preset **${s.template}**; tests: ${s.testCommand ? `\`${s.testCommand}\`` : "none found"}; CI: ${s.ci.length ? s.ci.join(", ") : "none"}.
- Remote: ${remote}.${s.openIssues !== undefined ? ` ${s.openIssues} open issue(s),` : ""} ${s.milestones.length} open milestone(s).
- Release tags: ${s.tags.length ? `${s.tags.length}, newest ${s.tags.at(-1)}` : "none"}. Version in files: ${s.fileVersion ?? "none"}.
- Docs: ${s.docs.length} in docs/.

## Drafts

- **orchid.config.json**: warn mode (gates log and warn, nothing is refused), ${ADOPT_STREAMS} streams${s.remote && kindOfHost(s.remote.host) ? `, the issue sync with ${s.remote.host} on dry run (preview it with \`orchid issues sync\`, then set github.dryRun to false)` : s.remote ? `. Orchid can't tell what ${s.remote.host} runs: add "forge": {"kind": "gitlab"} (or github, gitea) to turn on issues and releases there` : ""}.
- **Stream setup**: ${s.worktreeSetup?.length ? `each new stream worktree runs \`${s.worktreeSetup.join("`, then `")}\` once, from your lockfile, before its first build or test` : "no lockfile found, so new stream worktrees run no install; add `worktreeSetup` (such as [\"npm ci\"]) if they need one"}.${s.lockfileConflict ? ` **Two lockfiles:** ${lockfileList(s.lockfileConflict)} install differently, and Orchid picked the first. Delete the one you don't use, or set \`worktreeSetup\` yourself.` : ""}
- **Versioning: off.** Orchid won't cut releases or propose them at milestones; your project keeps releasing its own way. To hand releases to Orchid, set \`release.enabled\` to true. The preset is ready: \`${release.preset}\`${release.tagPrefix !== undefined ? ` with tag prefix "${release.tagPrefix}"` : ""}, because ${release.reason}. Preview with \`orchid release next\` first.
- **ROADMAP.md**: a header and no phases. The plan comes from your answers to three questions (the purpose, what the next release should do, and what is out of scope); Orchid drafts goals and tasks from them and asks you to accept, change or drop each one.
- **docs/principles.md**: "how we build here" (small modules, clear interfaces, comments that say why), tagged for every area. Edit it to fit; the modularity and comment checks follow it.
- **docs/doc-map.json**: ${docAreas.length ? `${docAreas.length} area(s) matched to docs by name (${docAreas.map((a) => a.name).join(", ")})` : "no doc matched an area by name; add areas as you go"}.

## Found in the repo, offered as input

None of this is a goal or a task. Mention what you want in your answer about the next release.

${foundInput(s)}

## Stream areas

Streams own paths. These folders are the likely areas, largest first:

${s.areas.length ? s.areas.slice(0, 12).map((a) => `- \`${a.path}\` (${a.files} code file(s))`).join("\n") : "- (no code folders found)"}

## After applying

1. \`orchid setup\` installs the hooks and the plugin (it keeps the applied config).
2. \`orchid health baseline\` records today's code health, so nothing is flagged retroactively.
3. \`orchid doctor\`${s.testCommand ? `, \`orchid run test -- ${s.testCommand}\`` : ""} and \`orchid docs check --strict\` pass (its advice may stay): Orchid runs in warn mode, so gates warn and log and nothing is refused yet.
4. \`orchid supervise\`. Answer the questions adopt asked (the purpose, the next release, what is out of scope); the plan follows from your answers.
`;
}

export interface AdoptResult {
  dir: string;
  written: string[];
}

export const ADOPT_DIR = (root: string) => path.join(root, ".orchid", "adopt");

export function writeAdoptDrafts(root: string, s: ProjectSurvey): AdoptResult {
  const dir = ADOPT_DIR(root);
  const areas = docAreasFor(s);
  const drafts: [string, string][] = [
    ["PLAN.md", adoptPlan(s)],
    [CONFIG_FILE, JSON.stringify(draftConfig(s), null, 2) + "\n"],
    ["ROADMAP.md", draftRoadmap(s)],
    [PRINCIPLES_FILE, PRINCIPLES],
    ...(areas.length ? [["docs/doc-map.json", JSON.stringify({ areas }, null, 2) + "\n"] as [string, string]] : []),
  ];
  const at = (rel: string) => repoRelative(root, path.join(dir, rel));
  // Nothing is written when one draft would land beside a name that differs only in case (#99).
  refuseCaseCollisions(root, drafts.map(([rel]) => ({ to: at(rel) })));
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  for (const [rel, text] of drafts) writeFileSync(path.join(dir, rel), text);
  return { dir, written: drafts.map(([rel]) => at(rel)) };
}

/** Describe only what the existing file shows. The rest of a marked roadmap may be hand-written. */
export function keptDraft(root: string, file: string): string {
  const draft = `.orchid/adopt/${file}`;
  if (file === "ROADMAP.md") {
    try {
      const text = readRegularFile(path.join(root, file), PROJECT_FILE_MAX, { noFollow: true });
      if (hasPurposeSection(text) || hasOutOfScopeSection(text)) {
        return `Kept ROADMAP.md with the sections Orchid uses for your answers. The draft was not applied. Compare it at ${draft}.`;
      }
    } catch {
      // Attribution is optional. Even an unreadable file stays in place.
    }
  }
  return `Kept the existing ${file}. The unused draft is at ${draft}.`;
}

/**
 * Copy the drafts into the project, skipping any file that already exists, then set Claude Code's
 * attribution setting to the config's attribution.claude (`settings` is true when it changed).
 */
export function applyAdopt(root: string): { copied: string[]; kept: string[]; settings: boolean } {
  const dir = ADOPT_DIR(root);
  if (!existsSync(path.join(dir, CONFIG_FILE))) throw new Error("No drafts yet. Run `orchid adopt` first, review .orchid/adopt/PLAN.md, then apply.");
  const copied: string[] = [];
  const kept: string[] = [];
  const drafts = [CONFIG_FILE, "ROADMAP.md", "docs/doc-map.json", PRINCIPLES_FILE].filter((rel) => existsSync(path.join(dir, rel)));
  // Before anything is copied: a draft beside a name that differs only in case (ROADMAP.md next to
  // roadmap.md) would overwrite it on macOS and Windows, so the whole apply is refused (#99).
  refuseCaseCollisions(root, drafts.map((rel) => ({ to: rel })));
  for (const rel of drafts) {
    const from = path.join(dir, rel);
    const to = path.join(root, rel);
    if (existsSync(to)) {
      kept.push(rel);
      continue;
    }
    if (rel === CONFIG_FILE) writeProtected(to, readRegularFile(from, PROJECT_FILE_MAX), root);
    else {
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
    copied.push(rel);
  }
  return { copied, kept, settings: syncClaudeAttribution(root, loadConfig(root).attribution) };
}
