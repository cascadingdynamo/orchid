import { execGit } from "../git/daemon-git.js";
import { GhCiSource, type CiSource } from "../github/ci.js";
import { GhIssueSource, type IssueSource } from "../github/issues.js";
import { GhReleasePublisher, type ReleasePublisher } from "../release/publisher.js";
import { kindOfHost, parseRemote } from "./remote.js";
import { oneUrl } from "../git/remote-url.js";
import { execRunner, type CliRunner } from "./cli.js";
import { GlabCiSource, GlabIssueSource, GlabPullRequests, GlabReleasePublisher } from "./gitlab.js";
import { TeaCiSource, TeaIssueSource, TeaPullRequests, TeaReleasePublisher } from "./gitea.js";
import { GhPullRequests, type PullRequests } from "./pulls.js";

/**
 * Where the project's issues, CI and releases live. GitHub through gh, GitLab through glab,
 * Gitea and Forgejo (Codeberg) through tea, each run by the one forge helper (src/forge/cli.ts).
 * Each CLI holds its own login; on GitHub, Orchid's narrow token from the secrets file replaces
 * gh's when set (#80). The host comes from the `forge` setting, else from the origin remote.
 */
export type { ForgeKind } from "./remote.js";
export { kindOfHost, parseRemote } from "./remote.js";
import type { ForgeKind } from "./remote.js";

export const FORGE_KINDS: ForgeKind[] = ["github", "gitlab", "gitea"];

export interface ForgeSetting {
  kind?: ForgeKind;
  /** A self-hosted server's hostname, when the remote URL doesn't say which kind it is. */
  host?: string;
  /** tea only: the login to use when tea has several. */
  login?: string;
}

/** What each host can do. A feature a host lacks is off, with the reason in `notes`. */
export interface ForgeFeatures {
  issues: boolean;
  milestones: boolean;
  /** Epics: GitHub sub-issues, GitLab related-issue links, a linking comment on Gitea. */
  subIssues: "native" | "links" | "comments";
  board: boolean;
  ci: boolean;
  /** Orchid can cancel a superseded CI run of its own PR (#339 P5). */
  cancelCi: boolean;
  releases: boolean;
  prereleases: boolean;
}

const DEFAULT_HOST: Record<ForgeKind, string> = { github: "github.com", gitlab: "gitlab.com", gitea: "codeberg.org" };

/** Web pages for an issue and a pull request (merge request on GitLab), for links in posts. */
export interface ForgeLinks {
  issue(n: number): string;
  pull(n: number): string;
  /** A commit, for proof that work is on the default branch. */
  commit?(sha: string): string;
}

/** The forge's web links. Pure, so code without a checkout (the sync, the Discord bot) can build them. */
export function forgeLinks(kind: ForgeKind, repo: string, host = DEFAULT_HOST[kind]): ForgeLinks {
  const web = `https://${host}/${repo}`;
  if (kind === "gitlab") return { issue: (n) => `${web}/-/issues/${n}`, pull: (n) => `${web}/-/merge_requests/${n}`, commit: (sha) => `${web}/-/commit/${sha}` };
  if (kind === "gitea") return { issue: (n) => `${web}/issues/${n}`, pull: (n) => `${web}/pulls/${n}`, commit: (sha) => `${web}/commit/${sha}` };
  return { issue: (n) => `${web}/issues/${n}`, pull: (n) => `${web}/pull/${n}`, commit: (sha) => `${web}/commit/${sha}` };
}

export interface Forge {
  kind: ForgeKind;
  host: string;
  repo: string;
  /** The CLI it needs, and how to log in. */
  cli: { bin: string; login: string; install: string };
  features: ForgeFeatures;
  notes: string[];
  /** The web page comparing two tags. */
  compareUrl(from: string, to: string): string;
  /** The web pages of an issue and a pull (merge) request, for links in Discord and the record. */
  links: ForgeLinks;
  issues(): IssueSource;
  ci(): CiSource;
  releases(): ReleasePublisher;
  pulls(): PullRequests;
}

/** The forge for a remote URL and setting, or why there is none. */
export function detectForge(remoteUrl: string | undefined, setting: ForgeSetting = {}, repoOverride?: string): { kind: ForgeKind; host: string; repo: string } | { error: string } {
  const remote = remoteUrl ? parseRemote(remoteUrl) : undefined;
  // A repository with no remote and no setting is on GitHub, as before forges existed.
  const host = setting.host ?? remote?.host ?? (setting.kind || repoOverride ? DEFAULT_HOST[setting.kind ?? "github"] : undefined);
  const repo = repoOverride ?? remote?.repo;
  if (!host) return { error: "no origin remote and no forge setting" };
  const kind = setting.kind ?? kindOfHost(host);
  if (!kind) return { error: `can't tell what ${host} runs. Set "forge": {"kind": "gitlab"} (or github, gitea) in orchid.config.json` };
  if (!repo) return { error: "no repository: set github.repo (owner/name) in orchid.config.json" };
  return { kind, host, repo };
}

export function makeForge(kind: ForgeKind, repo: string, host = DEFAULT_HOST[kind], setting: ForgeSetting = {}, run: CliRunner = execRunner): Forge {
  if (kind === "gitlab") {
    return {
      kind,
      host,
      repo,
      cli: { bin: "glab", login: host === "gitlab.com" ? "glab auth login" : `glab auth login --hostname ${host}`, install: "https://gitlab.com/gitlab-org/cli#installation" },
      features: { issues: true, milestones: true, subIssues: "links", board: false, ci: true, cancelCi: true, releases: true, prereleases: false },
      notes: ["GitLab has no Projects board like GitHub's: the board is off.", "Epics link their tasks as related issues.", "GitLab releases have no prerelease flag: a prerelease is marked in its name."],
      compareUrl: (from, to) => `https://${host}/${repo}/-/compare/${from}...${to}`,
      links: forgeLinks(kind, repo, host),
      issues: () => new GlabIssueSource(repo, host, run),
      ci: () => new GlabCiSource(repo, host, run),
      releases: () => new GlabReleasePublisher(repo, host, run),
      pulls: () => new GlabPullRequests(repo, host, run),
    };
  }
  if (kind === "gitea") {
    const o = { host, login: setting.login, run };
    return {
      kind,
      host,
      repo,
      cli: { bin: "tea", login: `tea login add --url https://${host}`, install: "https://gitea.com/gitea/tea#installation" },
      features: { issues: true, milestones: true, subIssues: "comments", board: false, ci: true, cancelCi: false, releases: true, prereleases: true },
      notes: ["Gitea and Forgejo have no Projects API: the board is off.", "There are no sub-issues: epics list their tasks in comments.", "Gitea and Forgejo have no API to cancel an Actions run: a superseded run of Orchid's PR finishes."],
      compareUrl: (from, to) => `https://${host}/${repo}/compare/${from}...${to}`,
      links: forgeLinks(kind, repo, host),
      issues: () => new TeaIssueSource(repo, o),
      ci: () => new TeaCiSource(repo, o),
      releases: () => new TeaReleasePublisher(repo, o),
      pulls: () => new TeaPullRequests(repo, o),
    };
  }
  return {
    kind,
    host,
    repo,
    cli: { bin: "gh", login: host === "github.com" ? "gh auth login" : `gh auth login --hostname ${host} (and set GH_HOST=${host})`, install: "https://cli.github.com" },
    features: { issues: true, milestones: true, subIssues: "native", board: true, ci: true, cancelCi: true, releases: true, prereleases: true },
    notes: [],
    compareUrl: (from, to) => `https://${host}/${repo}/compare/${from}...${to}`,
    links: forgeLinks(kind, repo, host),
    issues: () => new GhIssueSource(repo, "gh", run),
    ci: () => new GhCiSource(repo, "gh", run),
    releases: () => new GhReleasePublisher(repo, "gh", run),
    pulls: () => new GhPullRequests(repo, run),
  };
}

function originUrl(root: string): string | undefined {
  try {
    // One line, judged, never trimmed: a URL with a CR or LF in it is no origin (#317).
    return oneUrl(execGit(["-C", root, "remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The project's forge from its config: `github.repo` names the repository (the section keeps
 * its name for every host), `forge` says which kind when the remote can't. Undefined when the
 * issue sync is off and there is no repository to publish to.
 */
export function projectForge(root: string, config: { github?: { repo: string }; forge?: ForgeSetting }, run?: CliRunner): Forge | undefined {
  const repo = config.github?.repo;
  if (!repo && !config.forge) return undefined;
  const d = detectForge(originUrl(root), config.forge ?? {}, repo);
  if ("error" in d) return undefined;
  return makeForge(d.kind, d.repo, d.host, config.forge, run);
}

/** The project's forge, or an error that says what to set. */
export function requireForge(root: string, config: { github?: { repo: string }; forge?: ForgeSetting }, run?: CliRunner): Forge {
  const forge = projectForge(root, config, run);
  if (!forge) throw new Error(`No forge for this project: ${forgeProblem(root, config) ?? "unknown"}.`);
  return forge;
}

/** Why projectForge found none, for messages. */
export function forgeProblem(root: string, config: { github?: { repo: string }; forge?: ForgeSetting }): string | undefined {
  if (!config.github?.repo && !config.forge) return "no forge: set github.repo (owner/name) in orchid.config.json";
  const d = detectForge(originUrl(root), config.forge ?? {}, config.github?.repo);
  return "error" in d ? d.error : undefined;
}

/**
 * Why the project's forge (projectForge) is not named by orchid.config.json alone, or undefined
 * when it is. projectForge falls back on the origin remote's URL for the host and kind, and git
 * config (url.insteadOf, an include) can change what that URL says, so the base's real head
 * (src/authority/real-base.ts) is read only from a forge the config names: `github.repo`, plus
 * `forge.kind` and `forge.host` where it is not github.com. The URL is read only to refuse.
 */
export function forgeNamingProblem(root: string, config: { github?: { repo: string }; forge?: ForgeSetting }): string | undefined {
  const named = detectForge(undefined, config.forge ?? {}, config.github?.repo);
  if ("error" in named) return named.error;
  const used = detectForge(originUrl(root), config.forge ?? {}, config.github?.repo);
  if ("error" in used) return used.error;
  // gh ignores the host (it follows its own login and GH_HOST); glab and tea are pointed at it.
  if (used.kind !== named.kind || (used.kind !== "github" && used.host !== named.host)) {
    return `orchid.config.json does not name the forge (the remote URL says ${used.kind} at ${used.host}). Set "forge": {"kind": "${used.kind}", "host": "${used.host}"} in orchid.config.json, so the base branch's real head is read from the forge you named`;
  }
  return undefined;
}
