import { existsSync, rmSync, writeFileSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularBytes } from "../fs/regular-file.js";
import { withViaOrchid } from "../attribution/attribution.js";
import path from "node:path";
import { shellGit, type Shell } from "../update/update.js";
import type { ChangelogConfig, ReleaseConfig, VersionFile } from "./config.js";
import { publishAdvice, type ReleasePublisher } from "./publisher.js";
import { protectedRejection, type PullRequests } from "../forge/pulls.js";
import type { ForgeSetting } from "../forge/forge.js";
import type { Ledger } from "../ledger/ledger.js";
import { inFlightProblem, openReleasePr } from "./through-pr.js";
import { scopeProblem } from "./scope.js";
import { inReleaseTree, runChecks } from "./tree.js";
import { omitter, userOmitList } from "./omit.js";
import { verifiedBase } from "../authority/real-base.js";
import {
  bumpFor,
  compareVersions,
  nextVersion,
  parseCommit,
  parsePrerelease,
  parseVersion,
  releasable,
  renderPrerelease,
  splitVersion,
  type Bump,
  type ParsedCommit,
} from "./version.js";
import { GIT_OUTPUT, LINE_BREAK, readText, rewriteText } from "../text/lines.js";

/**
 * `orchid release`: version, changelog, notes, commit, tag, push and forge release, gated on CI;
 * and the consistency check that `orchid release check` and the "versioning" standard run.
 */

/** git's output, or a throw with why: every git a release runs is checked (#364). */
function git(shell: Shell, root: string, args: string[]): string {
  const r = shellGit(shell, args, root, { what: `git ${args.join(" ")}` });
  if (!r.ok) throw new Error(r.why);
  return r.out;
}

/**
 * Whether `git <args>` said yes (0) or its named no (`no`, an exit with nothing on stderr but what
 * `quiet` matches). Any other end throws: a git that failed is never the "no" (#364).
 */
function gitYes(shell: Shell, root: string, args: string[], no: number, quiet?: RegExp): { yes: boolean; out: string } {
  const r = shellGit(shell, args, root, { answers: [no], quiet, what: `git ${args.join(" ")}` });
  if (!r.ok) throw new Error(r.why);
  return { yes: r.status === 0, out: r.out };
}

// ---------------------------------------------------------------------------------------------
// Version files

/** npm's lockfile names the version too, in two places; a release that skips it leaves it behind. */
const AUTO_FILES = ["package.json", "package-lock.json", "pyproject.toml", "Cargo.toml"];
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json"]);

export function versionFiles(root: string, config: Pick<ReleaseConfig, "files">): VersionFile[] {
  return config.files === "auto" ? AUTO_FILES.filter((f) => existsSync(path.join(root, f))) : config.files;
}

const filePath = (f: VersionFile) => (typeof f === "string" ? f : f.path);

function filePattern(f: VersionFile): RegExp {
  if (typeof f !== "string") return new RegExp(f.pattern, "m");
  if (f.endsWith(".toml")) return /^version\s*=\s*"([^"]*)"/m;
  throw new Error(`${f}: Orchid reads the version from .json and .toml files; give {"path": "${f}", "pattern": "..."} with a capture group for others.`);
}

interface Spot {
  value: string;
  index: number;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where `"version": "<value>"` first appears in `text` at or after `from`. */
function versionAt(text: string, value: string, from = 0): Spot | undefined {
  const re = new RegExp(`"version"\\s*:\\s*"${escapeRe(value)}"`, "g");
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? { value, index: m.index + m[0].length - 1 - value.length } : undefined;
}

/** The top-level "version" of a JSON file, found by parsing it and then located in the text, so formatting is kept. */
function jsonVersion(text: string): Spot[] | undefined {
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed.version !== "string") return undefined;
  const top = versionAt(text, parsed.version);
  return top && [top];
}

/** An npm lockfile: the top-level "version" and the root package's, packages[""].version. */
function lockVersions(text: string): Spot[] | undefined {
  const top = jsonVersion(text);
  if (!top) return undefined;
  const root = (JSON.parse(text) as { packages?: Record<string, { version?: unknown }> }).packages?.[""]?.version;
  if (typeof root !== "string") return top;
  const entry = /"packages"\s*:\s*\{\s*""\s*:\s*\{/.exec(text);
  const spot = entry && versionAt(text, root, entry.index + entry[0].length);
  return spot ? [...top, spot] : undefined;
}

/** Every place the file holds the version, in text order; most files hold it once. */
function locate(f: VersionFile, text: string): Spot[] | undefined {
  if (typeof f === "string" && LOCKFILES.has(path.basename(f))) return lockVersions(text);
  if (typeof f === "string" && f.endsWith(".json")) return jsonVersion(text);
  const m = filePattern(f).exec(text);
  if (!m || m[1] === undefined) return undefined;
  return [{ value: m[1], index: m.index + m[0].lastIndexOf(m[1]) }];
}

export function readFileVersion(root: string, f: VersionFile): { file: string; version?: string; problem?: string } {
  const file = filePath(f);
  const full = path.join(root, file);
  if (!existsSync(full)) return { file, problem: `${file} does not exist` };
  let found;
  try {
    found = locate(f, readText(full));
  } catch (err) {
    return { file, problem: (err as Error).message };
  }
  if (!found) return { file, problem: `${file} holds no version Orchid can find` };
  const values = [...new Set(found.map((s) => s.value))];
  if (values.length > 1) return { file, problem: `${file} holds more than one version (${values.join(", ")}). Versions are set by \`orchid release\`, not by hand.` };
  return { file, version: values[0] };
}

export function writeFileVersion(root: string, f: VersionFile, version: string): boolean {
  const full = path.join(root, filePath(f));
  return rewriteText(full, (text) => {
    const found = locate(f, text);
    if (!found) throw new Error(`${filePath(f)} holds no version Orchid can find`);
    let next = text;
    for (const s of [...found].sort((a, b) => b.index - a.index)) next = next.slice(0, s.index) + version + next.slice(s.index + s.value.length);
    return next;
  });
}

// ---------------------------------------------------------------------------------------------
// Tags

export interface Tagged {
  tag: string;
  /** The full version, with any prerelease suffix. */
  version: string;
  core: string;
  pre?: { channel: string; n: number };
}

/** Release tags reachable from HEAD that fit the scheme, oldest first. */
export function releaseTags(shell: Shell, root: string, config: ReleaseConfig): Tagged[] {
  const out: Tagged[] = [];
  // A tag list git can't give is not "no releases yet": that would number the next one from scratch (#322).
  const list = git(shell, root, ["tag", "--merged", "HEAD", "--list", `${config.tagPrefix}*`]).split(GIT_OUTPUT).map((t) => t.trim()).filter(Boolean);
  for (const tag of list) {
    const version = tag.slice(config.tagPrefix.length);
    const split = splitVersion(config.scheme, version);
    if (!split) continue;
    if (!split.suffix) out.push({ tag, version, core: split.core });
    else {
      const pre = parsePrerelease(config.prerelease, split.suffix);
      if (pre) out.push({ tag, version, core: split.core, pre });
    }
  }
  return out.sort((a, b) => compareVersions(config.scheme, a.core, b.core) || (a.pre ? (b.pre ? a.pre.n - b.pre.n : -1) : b.pre ? 1 : 0));
}

export function latestRelease(tags: Tagged[]): Tagged | undefined {
  return tags.filter((t) => !t.pre).at(-1);
}

export function commitsSince(shell: Shell, root: string, tag?: string): { parsed: ParsedCommit[]; skipped: string[] } {
  const range = tag ? [`${tag}..HEAD`] : ["HEAD"];
  // A log git can't read is not "no commits since the last release" (#322).
  const raw = git(shell, root, ["log", "--no-merges", "--format=%H%x00%B%x01", ...range]);
  const parsed: ParsedCommit[] = [];
  const skipped: string[] = [];
  for (const entry of raw.split("\x01")) {
    const [sha, body] = entry.replace(/^\s+/, "").split("\x00");
    if (!sha || body === undefined) continue;
    const c = parseCommit(sha, body);
    if (c) parsed.push(c);
    else skipped.push(`${sha.slice(0, 7)} ${body.trim().split(LINE_BREAK)[0]}`);
  }
  return { parsed: parsed.reverse(), skipped };
}

// ---------------------------------------------------------------------------------------------
// Changelog and notes

const fill = (template: string, v: Record<string, string>) => template.replace(/\{(\w+)\}/g, (all, k: string) => v[k] ?? all);

/** `omit` takes listed names out of each commit title (the user-level omit list, see omit.ts). */
export function changelogBody(changelog: Pick<ChangelogConfig, "format" | "sections" | "hashes">, commits: ParsedCommit[], omit: (text: string) => string = (t) => t): string {
  const line = (c: ParsedCommit, prefix = "") => {
    const subject = omit(c.subject);
    return `- ${prefix}${c.scope ? `**${omit(c.scope)}:** ` : ""}${subject.charAt(0).toUpperCase()}${subject.slice(1)}${changelog.hashes ? ` (${c.sha.slice(0, 7)})` : ""}`;
  };
  const groups: [string, ParsedCommit[]][] = [];
  const used = new Set<string>();
  for (const [key, title] of Object.entries(changelog.sections)) {
    const list = commits.filter((c) => !used.has(c.sha) && (key === "breaking" ? c.breaking : c.type === key));
    list.forEach((c) => used.add(c.sha));
    if (list.length) groups.push([title, list]);
  }
  if (!groups.length) return "";
  if (changelog.format === "flat") return groups.flatMap(([title, list]) => list.map((c) => line(c, `${title}: `))).join("\n");
  return groups.map(([title, list]) => `### ${title}\n\n${list.map((c) => line(c)).join("\n")}`).join("\n\n");
}

/** Put a release's section at the top of the changelog (under its title), creating the file if needed. */
export function insertChangelog(existing: string | undefined, section: string): string {
  if (!existing?.trim()) return `# Changelog\n\n${section.trimEnd()}\n`;
  const lines = existing.split(LINE_BREAK);
  const first = lines.findIndex((l) => /^##\s/.test(l));
  const at = first >= 0 ? first : lines.length;
  const head = lines.slice(0, at).join("\n").trimEnd();
  const rest = lines.slice(at).join("\n").trim();
  return `${head}\n\n${section.trimEnd()}\n${rest ? `\n${rest}\n` : ""}`;
}

/** The newest version the changelog lists (the first heading that names one). */
export function changelogVersion(text: string, config: ReleaseConfig): string | undefined {
  for (const l of text.split(LINE_BREAK)) {
    if (!/^##\s/.test(l)) continue;
    for (const word of l.replace(/[[\]()]/g, " ").split(/\s+/)) {
      const v = word.startsWith(config.tagPrefix) && config.tagPrefix ? word.slice(config.tagPrefix.length) : word;
      if (v && splitVersion(config.scheme, v)?.suffix === "") return v;
    }
  }
  return undefined;
}

export interface IssueRef {
  number: number;
  title?: string;
}

export function releaseNotes(o: { body: string; issues: IssueRef[]; repo?: string; compare?: (from: string, to: string) => string; previous?: string; tag: string; skipped: number; omit?: (text: string) => string }): string {
  const omit = o.omit ?? ((t: string) => t);
  const parts = [o.body || "Maintenance release: no user-facing changes."];
  if (o.issues.length) parts.push(`### Closed issues\n\n${o.issues.map((i) => `- #${i.number}${i.title ? ` ${omit(i.title)}` : ""}`).join("\n")}`);
  if (o.previous && (o.compare || o.repo)) parts.push(`**Full changelog:** ${o.compare ? o.compare(o.previous, o.tag) : `https://github.com/${o.repo}/compare/${o.previous}...${o.tag}`}`);
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Planning

export interface ReleaseOverride {
  /** An exact version (it must fit the scheme and be newer than the last release). */
  version?: string;
  /** Force this bump whatever the commits say. */
  bump?: Exclude<Bump, "none">;
  /** A prerelease on this channel. */
  pre?: string;
}

export interface ReleasePlan {
  /** "none" when nothing since the last release calls for one. */
  version: string;
  tag: string;
  previous?: Tagged;
  bump: Bump;
  commits: ParsedCommit[];
  /** Commits that are not Conventional Commits; they count for nothing. */
  skipped: string[];
  prerelease: boolean;
  changelogSection?: string;
  notes: string;
  reason?: string;
}

/** `omit`: names the notes never print; by default the user-level list (omit.ts). */
export function planRelease(o: { root: string; config: ReleaseConfig; shell: Shell; now?: Date; override?: ReleaseOverride; issues?: IssueRef[]; repo?: string; compare?: (from: string, to: string) => string; omit?: string[] }): ReleasePlan {
  const config = o.config;
  const now = o.now ?? new Date();
  const tags = releaseTags(o.shell, o.root, config);
  const previous = latestRelease(tags);
  const { parsed, skipped } = commitsSince(o.shell, o.root, previous?.tag);
  const rules = { types: config.types, breaking: config.breaking, zeroMajor: config.zeroMajor };
  const counted = releasable(parsed, rules);
  const ov = o.override ?? {};
  // The plan shows commits as the notes do: names on the omit list are left out of the preview too.
  const omit = omitter(o.omit ?? userOmitList());
  const shown = { commits: parsed.map((c) => ({ ...c, subject: omit(c.subject), ...(c.scope ? { scope: omit(c.scope) } : {}) })), skipped: skipped.map(omit) };
  const none = (reason: string): ReleasePlan => ({ version: "none", tag: "", previous, bump: "none", ...shown, prerelease: false, notes: "", reason });

  let bump = ov.bump ?? bumpFor(parsed, rules);
  let core: string;
  let suffix = "";
  if (ov.version) {
    const split = splitVersion(config.scheme, ov.version);
    if (!split) throw new Error(`${ov.version} does not fit the scheme "${config.scheme}".`);
    if (split.suffix && !parsePrerelease(config.prerelease, split.suffix)) throw new Error(`${ov.version}: "${split.suffix}" does not fit the prerelease suffix "${config.prerelease.suffix}".`);
    core = split.core;
    suffix = split.suffix;
    if (bump === "none") bump = "patch";
  } else {
    if (bump === "none" && !previous) {
      if (!counted.length) return none("No releasable commits yet.");
    } else if (bump === "none") {
      return none(`Nothing since ${previous!.tag} releases anything (${parsed.length} commit(s), none of a releasing type).`);
    }
    // A first release takes the version the files already hold, when it fits; otherwise `initial`.
    let initial = config.initial;
    if (!previous) {
      const held = versionFiles(o.root, config).map((f) => readFileVersion(o.root, f).version).find((v) => v && parseVersion(config.scheme, v));
      if (held && held !== "0.0.0") initial = held;
    }
    core = nextVersion(config.scheme, previous?.core ?? null, bump === "none" ? "patch" : bump, { now, initial, zeroMajor: config.zeroMajor });
    if (bump === "none") bump = "patch";
    if (ov.pre) {
      if (!config.prerelease.channels.includes(ov.pre)) throw new Error(`No prerelease channel "${ov.pre}". Channels: ${config.prerelease.channels.join(", ") || "none (release.prerelease.channels is empty)"}.`);
      const n = Math.max(0, ...tags.filter((t) => t.core === core && t.pre?.channel === (config.prerelease.suffix.includes("{channel}") ? ov.pre : "")).map((t) => t.pre!.n)) + 1;
      suffix = renderPrerelease(config.prerelease, ov.pre, n);
    }
  }
  const version = `${core}${suffix}`;
  const tag = `${config.tagPrefix}${version}`;
  if (previous && compareVersions(config.scheme, core, previous.core) <= 0) throw new Error(`${version} is not newer than the last release ${previous.tag}.`);
  if (tags.some((t) => t.tag === tag) || gitYes(o.shell, o.root, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], 1).yes) throw new Error(`The tag ${tag} already exists.`);

  const isPre = Boolean(suffix);
  const date = now.toISOString().slice(0, 10);
  const body = changelogBody(config.changelog || { format: "grouped", sections: { breaking: "Breaking", feat: "Added", fix: "Fixed", perf: "Performance" }, hashes: true }, counted, omit);
  const changelogSection = config.changelog && !isPre ? `${fill(config.changelog.heading, { version, tag, date })}\n\n${body || "- Maintenance release."}\n` : undefined;
  const issueNumbers = new Set(counted.flatMap((c) => c.issues));
  const issues = [...(o.issues ?? []), ...[...issueNumbers].map((n) => ({ number: n }))].filter((i, idx, all) => all.findIndex((x) => x.number === i.number) === idx).sort((a, b) => a.number - b.number);
  const major = parseVersion(config.scheme, core)?.major;
  const prerelease = config.githubPrerelease === "always" || (config.githubPrerelease === "auto" && (isPre || major === 0));
  return { version, tag, previous, bump, ...shown, prerelease, changelogSection, notes: releaseNotes({ body, issues, repo: o.repo, compare: o.compare, previous: previous?.tag, tag, skipped: skipped.length, omit }) };
}

// ---------------------------------------------------------------------------------------------
// Consistency

/** Each disagreement between the version files, the latest tag and the changelog, and a tag that does not fit the scheme. */
export function checkVersioning(o: { root: string; config: ReleaseConfig; shell: Shell }): string[] {
  const { root, config, shell } = o;
  const out: string[] = [];
  // 128 with git's "No names found" (or "No tags can describe"): no release tag yet. Any other
  // failure is reported as a problem, never read as "no tag" (#364).
  const described = shellGit(shell, ["describe", "--tags", "--abbrev=0", "--match", `${config.tagPrefix}*`], root, { answers: [128], quiet: /^fatal: No (names found|tags can describe)/ });
  if (!described.ok) return [`Orchid could not read the latest release tag, so the versions were not checked: ${described.why}`];
  const nearest = described.status === 0 ? described.out.trim() : undefined;
  let tagged: string | undefined;
  if (nearest) {
    tagged = nearest.slice(config.tagPrefix.length);
    const split = splitVersion(config.scheme, tagged);
    if (!split || (split.suffix && !parsePrerelease(config.prerelease, split.suffix))) {
      out.push(`The tag ${nearest} does not fit the scheme "${config.scheme}"${config.prerelease.channels.length ? ` with suffix "${config.prerelease.suffix}"` : ""}.`);
      tagged = undefined;
    }
  }
  for (const f of versionFiles(root, config)) {
    const r = readFileVersion(root, f);
    if (r.problem) {
      out.push(r.problem);
      continue;
    }
    if (tagged !== undefined && r.version !== tagged) out.push(`${r.file} says ${r.version}, but the latest release tag is ${nearest}. Versions are set by \`orchid release\`, not by hand.`);
  }
  if (config.changelog && nearest) {
    const final = latestRelease(releaseTags(shell, root, config));
    const file = path.join(root, config.changelog.file);
    if (final && existsSync(file)) {
      const listed = changelogVersion(readText(file), config);
      if (listed !== final.version) out.push(`${config.changelog.file} ${listed ? `lists ${listed} first` : "lists no release"}, but the latest release tag is ${final.tag}.`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Running a release

export interface DocProblem {
  file: string;
  message: string;
}

export interface RunReleaseOptions {
  root: string;
  config: ReleaseConfig;
  roadmap?: string;
  shell: Shell;
  now?: Date;
  override?: ReleaseOverride;
  issues?: IssueRef[];
  /** owner/name, for the compare link and the GitHub release. */
  repo?: string;
  /** The forge's compare link, when it isn't GitHub. */
  compare?: (from: string, to: string) => string;
  /** Names the changelog, notes and PR body never print; by default the user-level list (omit.ts). */
  omit?: string[];
  publisher?: ReleasePublisher;
  /** Stale docs, broken references, out-of-date generated sections. */
  docs?: () => DocProblem[];
  /** Compute and gate, change nothing. */
  dryRun?: boolean;
  log?: (line: string) => void;
  /** Why CI on the forge is not green for this commit, or undefined when it is (ADR #47). */
  ci?: (sha: string) => Promise<string | undefined>;
  /** Everything reaches the release branch through a PR (merge.requirePr): never push a commit to it. */
  landsThroughPr?: boolean;
  /** attribution.orchid: end the release commit and the forge release notes with "via Orchid". */
  viaOrchid?: boolean;
  /** The forge's PRs, for a release that lands its version commit through a PR (issue #55). */
  pulls?: () => PullRequests;
  /** The forge orchid.config.json names, where main's real head is read (src/authority/real-base.ts). */
  forgeConfig?: { github?: { repo: string }; forge?: ForgeSetting };
  /** The project's worktreeSetup: run in the release tree before release.checks when the checkout has no node_modules to link. */
  setup?: string[];
  /** Where a release waiting on its PR is recorded, so the land loop can finish it. */
  ledger?: Ledger;
  /** The milestone whose approved proposal this release is, settled when its PR finishes. */
  milestone?: string;
}

export interface ReleaseResult {
  plan: ReleasePlan;
  released: boolean;
  steps: string[];
  url?: string;
  /** The release PR opened where main is protected: tagged and published once it merges. */
  pr?: { number: number; url: string };
}

/** Write the version files and the changelog in `dir` (the checkout, or a release tree); returns what changed. */
function writeRelease(dir: string, config: ReleaseConfig, plan: ReleasePlan): string[] {
  const changed: string[] = [];
  for (const f of versionFiles(dir, config)) if (writeFileVersion(dir, f, plan.version)) changed.push(filePath(f));
  if (config.changelog && plan.changelogSection) {
    const file = path.join(dir, config.changelog.file);
    const existed = existsSync(file);
    const section = plan.changelogSection;
    rewriteText(file, (text) => insertChangelog(existed ? text : undefined, section), { missing: "" });
    changed.push(config.changelog.file);
  }
  return changed;
}

/**
 * The direct path: write the release into the checkout and commit it. If writing or committing
 * fails, every file it may have touched is put back as it was (new ones removed, staged changes
 * dropped) before the error goes on, so a failed release never leaves a half-written version.
 */
function commitInCheckout(o: RunReleaseOptions, plan: ReleasePlan, message: string): string[] {
  const { root, config, shell } = o;
  const touched = [...versionFiles(root, config).map(filePath), ...(config.changelog ? [config.changelog.file] : [])];
  const before = new Map(touched.map((f) => [f, existsSync(path.join(root, f)) ? readRegularBytes(path.join(root, f), PROJECT_FILE_MAX) : undefined]));
  try {
    const changed = writeRelease(root, config, plan);
    if (changed.length) {
      git(shell, root, ["add", "--", ...changed]);
      git(shell, root, ["commit", "-q", "-m", message]);
    }
    return changed;
  } catch (err) {
    // Putting the index back; the error that got here is the one reported, and the files below are restored either way.
    shellGit(shell, ["reset", "-q", "--", ...touched], root);
    for (const [f, content] of before) {
      const full = path.join(root, f);
      if (content === undefined) rmSync(full, { force: true });
      else writeFileSync(full, content);
    }
    throw err;
  }
}

export async function runRelease(o: RunReleaseOptions): Promise<ReleaseResult> {
  const { root, config, shell } = o;
  const steps: string[] = [];
  const step = (s: string) => {
    steps.push(s);
    o.log?.(s);
  };
  const branch = git(shell, root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (branch !== config.branch) throw new Error(`Releases are cut from ${config.branch} (release.branch); this checkout is on ${branch}.`);
  const dirty = git(shell, root, ["status", "--porcelain", "--untracked-files=no"]).trim();
  if (dirty) throw new Error(`Commit or stash these first:\n${dirty}`);
  if (config.push && !o.dryRun) {
    const fetched = shellGit(shell, ["fetch", config.remote, config.branch], root);
    if (!fetched.ok) throw new Error(`Could not fetch ${config.remote}/${config.branch} (${fetched.why}); releasing needs it to be sure ${config.branch} is current.`);
    const behind = git(shell, root, ["rev-list", "--count", `HEAD..${config.remote}/${config.branch}`]).trim();
    if (behind !== "0") throw new Error(`${config.branch} is ${behind} commit(s) behind ${config.remote}/${config.branch}. Pull first.`);
  }
  const inconsistent = checkVersioning(o);
  if (inconsistent.length) throw new Error(`The version is already inconsistent; fix this first:\n${inconsistent.map((x) => `- ${x}`).join("\n")}`);

  const plan = planRelease(o);
  if (plan.version === "none") return { plan, released: false, steps: [plan.reason ?? "Nothing to release."] };
  const checkScope = () => {
    const problem = scopeProblem(o, plan.tag);
    if (problem) throw new Error(problem);
  };
  checkScope();
  step(`Version ${plan.version} (${o.override?.version ? "given" : `${plan.bump} bump`}${plan.previous ? ` from ${plan.previous.tag}` : ", first release"}).`);
  if (plan.skipped.length) step(`${plan.skipped.length} commit(s) are not Conventional Commits and count for nothing.`);

  if (config.requireFreshDocs && o.docs) {
    const problems = o.docs();
    if (problems.length) throw new Error(`Docs are broken, so no release (release.requireFreshDocs):\n${problems.slice(0, 10).map((p) => `- ${p.file}: ${p.message}`).join("\n")}${problems.length > 10 ? `\n- and ${problems.length - 10} more` : ""}\nRun orchid docs check.`);
    step("Docs are correct.");
  }
  const bumps = versionFiles(root, config).some((f) => readFileVersion(root, f).version !== plan.version) || !!(config.changelog && plan.changelogSection);
  const viaPr = !!(o.landsThroughPr && config.push && bumps);
  // release.checks run on the tree as the release commit will hold it (#187), in a release tree,
  // never the checkout. A release PR runs them in the tree it commits from; anything else here.
  const write = (dir: string) => writeRelease(dir, config, plan);
  const check = (dir: string) => runChecks({ shell, root, dir, checks: config.checks, setup: o.setup ?? [], version: plan.version, step });
  if (config.checks.length && !(viaPr && !o.dryRun)) {
    const failed = inReleaseTree({ shell, root, from: git(shell, root, ["rev-parse", "HEAD"]).trim(), write }, (dir) => check(dir));
    if (failed) throw new Error(failed);
  }
  if (o.ci) {
    const head = git(shell, root, ["rev-parse", "HEAD"]).trim();
    const notGreen = await o.ci(head);
    if (notGreen) throw new Error(`CI on ${head.slice(0, 7)} is not green on the forge, so no release: ${notGreen}`);
    step(`CI on ${head.slice(0, 7)} is green on the forge.`);
  }
  // A preview never creates the ledger a first real release would open to record its PR.
  if (viaPr && !(o.pulls && (o.ledger || o.dryRun))) {
    const why =
      `This release would push a version commit straight to ${config.branch}, and here everything reaches ${config.branch} through a PR with green CI, but no ledger was open to record a release PR. ` +
      `Run it from the project with Orchid set up, or cut it with --no-push and land the commit through a PR, then push the tag.`;
    if (!o.dryRun) throw new Error(why);
    step(`A real run would refuse: ${why}`);
  }
  if (viaPr && o.ledger) {
    const busy = inFlightProblem(o.ledger);
    if (busy) throw new Error(busy);
  }
  if (viaPr && o.dryRun && o.pulls) step(`A real run would commit the version on release/${plan.tag} and open a PR into ${config.branch}; ${plan.tag} is tagged once CI is green and it merges.`);
  if (o.dryRun) return { plan, released: false, steps };
  // A push straight to the branch (no release PR) goes out only from main as the forge has it, when
  // the config names a forge (#89): HEAD here must not hold commits the forge's main doesn't.
  if (!viaPr && config.push && o.forgeConfig && o.pulls) {
    const real = await verifiedBase(root, { ...o.forgeConfig, merge: { base: config.branch }, release: { remote: config.remote, branch: config.branch } }, o.pulls(), o.ledger);
    if ("problem" in real) throw new Error(real.problem);
    const head = git(shell, root, ["rev-parse", "HEAD"]).trim();
    if (head !== real.sha && !gitYes(shell, root, ["merge-base", "--is-ancestor", head, real.sha], 1).yes) throw new Error(`HEAD is at ${head.slice(0, 7)}, which is not on the forge's ${config.branch} (${real.sha.slice(0, 7)}). Release from ${config.branch} as it is on the forge.`);
  }

  const message = withViaOrchid(fill(config.commitMessage, { version: plan.version, tag: plan.tag }), { orchid: !!o.viaOrchid });
  if (viaPr) {
    const pr = await openReleasePr({ root, shell, config, roadmap: o.roadmap, plan, pulls: o.pulls!(), ledger: o.ledger!, milestone: o.milestone, write, check, commitMessage: message, viaOrchid: !!o.viaOrchid, now: o.now, github: o.forgeConfig?.github, forge: o.forgeConfig?.forge });
    step(`Opened PR #${pr.number} for ${plan.tag}; it is tagged and published once CI is green and it merges.`);
    return { plan, released: false, steps, pr: { number: pr.number, url: pr.url } };
  }
  // A task can reopen while local checks or CI are running.
  checkScope();
  const changed = commitInCheckout(o, plan, message);
  if (changed.length) step(`Committed ${changed.join(", ")}.`);
  git(shell, root, ["tag", "-a", plan.tag, "-m", `Release ${plan.tag}`]);
  const target = git(shell, root, ["rev-parse", "HEAD"]).trim();
  step(`Tagged ${plan.tag} at ${target.slice(0, 7)}.`);
  if (config.push) {
    const pushed = shellGit(shell, ["push", config.remote, ...(o.landsThroughPr ? [] : [`HEAD:${config.branch}`]), plan.tag], root);
    if (!pushed.ok && protectedRejection(pushed.detail)) {
      step(`${config.branch} is protected on the forge, so the release commit cannot be pushed to it (expected; not retried). The commit and tag ${plan.tag} are local: put the commit on a branch and land it through a PR with green CI (for a stream, orchid stream pr), then push the tag with git push ${config.remote} ${plan.tag}.`);
      return { plan, released: false, steps };
    }
    if (!pushed.ok) {
      step(`Push failed (${pushed.why}). The release commit and tag are local: push them with git push ${config.remote} HEAD:${config.branch} ${plan.tag}.`);
      return { plan, released: false, steps };
    }
    step(o.landsThroughPr ? `Pushed ${plan.tag} to ${config.remote}.` : `Pushed ${config.branch} and ${plan.tag} to ${config.remote}.`);
  }
  let url: string | undefined;
  if (config.publish && o.publisher && config.push) {
    try {
      url = (await o.publisher.create({ tag: plan.tag, name: plan.tag, notes: withViaOrchid(plan.notes, { orchid: !!o.viaOrchid }), prerelease: plan.prerelease, target })).url;
      step(`Published ${url}${plan.prerelease ? " (prerelease)" : ""}.`);
    } catch (err) {
      step(publishAdvice(plan.tag, err));
    }
  }
  return { plan, released: true, steps, url };
}
