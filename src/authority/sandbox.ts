import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentSocketPath } from "../daemon/rpc.js";
import { worktreePointers, worktreesRoot } from "../git/admin.js";

/**
 * The operating-system sandbox around every agent's shell commands (#80): Claude Code's own
 * sandbox (bubblewrap on Linux, Seatbelt on macOS), turned on through the Agent SDK's `sandbox`
 * option for every query Orchid starts. Orchid's command checks (judgeBash, the PreToolUse hook)
 * keep running inside it; they are no longer the boundary. Not to be confused with src/sandbox/,
 * which runs a stream's commands in Docker or over SSH.
 *
 * The plan is a pure function of the machine and the project, so it is unit-tested and the real
 * run (scripts/sandbox-real-run.ts) checks the same options against the operating system.
 */

/** The owner's keys for it in orchid.config.json (`agentSandbox`). */
export interface AgentSandboxConfig {
  /** Refuse to start agents without the OS sandbox. Default true; false runs them unsandboxed in restricted mode. */
  required: boolean;
  /** Hosts agents' shell commands may reach. Default: the package registry the project's lockfile uses. */
  allowedDomains?: string[];
  /** More places agents may write (a tool's cache, say). */
  extraWrite: string[];
  /** More places agents may not read. */
  extraDenyRead: string[];
  /** Restricted mode (unsandboxed): exact commands the owner allows without asking each time. */
  restricted: { allow: string[] };
}

export const DEFAULT_AGENT_SANDBOX: AgentSandboxConfig = { required: true, extraWrite: [], extraDenyRead: [], restricted: { allow: [] } };

/** Validate the `agentSandbox` section; `file` names the config in errors. */
export function agentSandboxConfig(raw: unknown, file: string): AgentSandboxConfig {
  if (raw === undefined) return { ...DEFAULT_AGENT_SANDBOX, restricted: { allow: [] } };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: agentSandbox must be an object`);
  const r = raw as Record<string, unknown>;
  const known = new Set(["required", "allowedDomains", "extraWrite", "extraDenyRead", "restricted"]);
  const extra = Object.keys(r).find((k) => !known.has(k));
  if (extra) throw new Error(`${file}: agentSandbox.${extra} is not a setting. Settings: ${[...known].join(", ")}`);
  if (r.required !== undefined && typeof r.required !== "boolean") throw new Error(`${file}: agentSandbox.required must be true or false`);
  const list = (key: string, v: unknown, check: (s: string) => boolean, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !check(s))) throw new Error(`${file}: agentSandbox.${key} must be a list of ${what}`);
    return v as string[];
  };
  const absolute = (s: string) => path.isAbsolute(s) || s.startsWith("~/");
  const domain = (s: string) => /^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/.test(s) && s !== "*";
  const restricted = r.restricted === undefined ? {} : r.restricted;
  if (!restricted || typeof restricted !== "object" || Array.isArray(restricted)) throw new Error(`${file}: agentSandbox.restricted must be an object`);
  return {
    required: r.required ?? true,
    ...(r.allowedDomains !== undefined ? { allowedDomains: list("allowedDomains", r.allowedDomains, domain, "host names such as registry.npmjs.org (no bare *)") } : {}),
    extraWrite: list("extraWrite", r.extraWrite, absolute, "absolute or ~/ paths"),
    extraDenyRead: list("extraDenyRead", r.extraDenyRead, absolute, "absolute or ~/ paths"),
    restricted: { allow: list("restricted.allow", (restricted as { allow?: unknown }).allow, (s) => s.trim() !== "", "exact commands") },
  };
}

/**
 * Secrets no agent reads, in the sandbox (denyRead) and in restricted mode (refused before it
 * runs). Claude Code itself reads its own login outside the sandbox, so denying
 * ~/.claude/.credentials.json to commands does not log the session out.
 */
export const CREDENTIAL_PATHS = [
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.azure",
  "~/.config/gcloud",
  "~/.kube",
  "~/.docker/config.json",
  "~/.config/gh",
  "~/.config/glab-cli",
  "~/.config/tea",
  "~/.config/orchid",
  "~/.git-credentials",
  "~/.config/git/credentials",
  "~/.netrc",
  "~/.npmrc",
  "~/.yarnrc.yml",
  "~/.pypirc",
  "~/.cargo/credentials.toml",
  "~/.cargo/credentials",
  "~/.local/share/keyrings",
  "~/.local/share/kwalletd",
  "~/.kde/share/apps/kwallet",
  "~/.password-store",
  "~/.claude/.credentials.json",
  "~/.claude.json",
  "~/.local/share/orchid",
] as const;

/** `~/x` to an absolute path. */
export function expandHome(p: string, home = os.homedir()): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

/** Whether `file` is one of the credential paths (or under one), for restricted mode and the Read tool. */
export function credentialPath(file: string, extra: string[] = [], home = os.homedir(), allowed: string[] = []): string | undefined {
  const abs = path.resolve(expandHome(file, home));
  const under = (dir: string) => abs === dir || abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  // Orchid's own install lives under ~/.local/share/orchid (the keeper's copy) and must stay readable.
  if (allowed.some((a) => under(path.resolve(expandHome(a, home))))) return undefined;
  return [...CREDENTIAL_PATHS, ...extra].find((c) => under(path.resolve(expandHome(c, home))));
}

/** Where a project's stream worktrees go: `<project>-worktrees/` next to it, like `<project>-checks/`. */
export { worktreesRoot };

export function checksRoot(root: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-checks`);
}

/** Agents' own package caches, so a poisoned cache never reaches the owner's own npm or tools. */
export function agentCacheDir(root: string): string {
  return path.join(worktreesRoot(root), ".agent-cache");
}

/**
 * Unix sockets that reach past the sandbox: the session and system buses (`systemd-run --user`
 * starts a process outside it), Docker, the SSH and GPG agents. On Linux the sandbox's seccomp
 * filter blocks every Unix socket unless all are allowed (allowUnixSockets is honoured on macOS
 * only), and agents need one, the daemon's; so all are allowed and these are hidden instead.
 * Abstract sockets are bound to the network namespace, which the sandbox does not share.
 */
export function socketDenies(env: NodeJS.ProcessEnv = process.env, uid: number | undefined = process.getuid?.()): string[] {
  return [
    ...(uid !== undefined ? [`/run/user/${uid}`] : []),
    ...(env.XDG_RUNTIME_DIR ? [env.XDG_RUNTIME_DIR] : []),
    "/run/dbus",
    "/var/run/dbus",
    "/run/docker.sock",
    "/var/run/docker.sock",
    "/run/containerd",
    "/run/podman",
    "/run/systemd/private",
    ...(env.SSH_AUTH_SOCK ? [path.dirname(env.SSH_AUTH_SOCK)] : []),
    "/tmp/.X11-unix",
  ];
}

/** The hosts each lockfile's package manager downloads from. */
const REGISTRIES: [file: string, hosts: string[]][] = [
  ["package-lock.json", ["registry.npmjs.org"]],
  ["npm-shrinkwrap.json", ["registry.npmjs.org"]],
  ["pnpm-lock.yaml", ["registry.npmjs.org"]],
  ["yarn.lock", ["registry.yarnpkg.com", "registry.npmjs.org", "repo.yarnpkg.com"]],
  ["bun.lockb", ["registry.npmjs.org"]],
  ["requirements.txt", ["pypi.org", "files.pythonhosted.org"]],
  ["poetry.lock", ["pypi.org", "files.pythonhosted.org"]],
  ["uv.lock", ["pypi.org", "files.pythonhosted.org"]],
  ["Cargo.lock", ["crates.io", "index.crates.io", "static.crates.io"]],
  ["go.sum", ["proxy.golang.org", "sum.golang.org"]],
];

/** The default allowlist: the registries the project's lockfiles name, else npm's. */
export function defaultDomains(root: string, exists: (p: string) => boolean = existsSync): string[] {
  const hosts = REGISTRIES.filter(([f]) => exists(path.join(root, f))).flatMap(([, h]) => h);
  return hosts.length ? [...new Set(hosts)] : ["registry.npmjs.org"];
}

/** What the sandbox needs on this machine. */
export interface SandboxSupport {
  supported: boolean;
  /** Programs it needs that are missing (Linux). */
  missing: string[];
  /** Why it is unsupported, in one line. */
  reason?: string;
}

/** Whether a program is on PATH. */
export function onPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return dirs.some((d) => existsSync(path.join(d, name)));
}

/**
 * Checked against Claude Code's docs (sandboxing.md, 2026-12-05) and the SDK's types (0.3.336):
 * macOS uses Seatbelt, Linux and WSL2 bubblewrap plus socat, native Windows has no sandbox.
 */
export function sandboxSupport(platform: NodeJS.Platform = process.platform, has: (name: string) => boolean = (n) => onPath(n)): SandboxSupport {
  if (platform === "darwin") return { supported: true, missing: [] };
  if (platform === "linux") {
    const missing = ["bwrap", "socat"].filter((p) => !has(p));
    return missing.length ? { supported: false, missing, reason: `the sandbox needs ${missing.join(" and ")}, which ${missing.length > 1 ? "are" : "is"} not installed` } : { supported: true, missing: [] };
  }
  if (platform === "win32") return { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
  return { supported: false, missing: [], reason: `Claude Code has no sandbox on ${platform}` };
}

/** The install commands doctor and the alert give for missing Linux programs. */
export function installHelp(support: SandboxSupport): string[] {
  if (!support.missing.length) return [];
  return [
    "Arch-based: sudo pacman -S bubblewrap socat",
    "Ubuntu-based: sudo apt install bubblewrap socat",
    "On Ubuntu 24.04 and later AppArmor may stop bubblewrap: if `sysctl kernel.apparmor_restrict_unprivileged_userns` prints 1, add the bwrap profile from https://code.claude.com/docs/en/sandboxing (Set up Linux and WSL2), then `sudo systemctl reload apparmor`.",
  ];
}

/** The SDK's sandbox settings, in the shape `query({ options: { sandbox } })` takes. */
// A type, not an interface, so it fits the SDK's index-signature type as it is.
export type SandboxSettings = {
  enabled: boolean;
  failIfUnavailable: boolean;
  autoAllowBashIfSandboxed: boolean;
  allowUnsandboxedCommands: boolean;
  excludedCommands: string[];
  filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
  network: { allowedDomains: string[]; strictAllowlist: boolean; allowLocalBinding: boolean; allowUnixSockets: string[]; allowAllUnixSockets: boolean };
};

export type SandboxMode = "sandboxed" | "restricted" | "refused";

export interface SandboxPlan {
  mode: SandboxMode;
  /** Set when sandboxed. */
  settings?: SandboxSettings;
  /** Environment for the session: agents' own caches. */
  env: Record<string, string>;
  /** Directories that must exist before the session starts (bubblewrap ignores a missing allowWrite path). */
  mkdirs: string[];
  /** Why it is restricted or refused. */
  reason?: string;
  /** What to do about it. */
  fix: string[];
}

export interface PlanInput {
  root: string;
  platform?: NodeJS.Platform;
  /** The environment the socket denies read (XDG_RUNTIME_DIR, SSH_AUTH_SOCK). */
  env?: NodeJS.ProcessEnv;
  config: AgentSandboxConfig;
  base: string;
  remote: string;
  home?: string;
  tmp?: string;
  /** Orchid's own install, which stays readable even under ~/.local/share/orchid. */
  orchidRoot?: string;
  support?: SandboxSupport;
  /** The main checkout's top-level entries; default: read from disk. */
  entries?: string[];
  exists?: (p: string) => boolean;
  /** The worktrees' pointer files to deny (default: read from disk, src/git/admin.ts). */
  pointers?: string[];
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * What the sandbox allows, for one project. The orchestrator's working directory is the main
 * checkout, which Claude Code makes writable by default, so its entries are denied one by one
 * (a deny on the checkout itself would also cover .git, and on Linux a deny wins over every
 * allow beneath it). `.git` stays writable because a stream worktree's commits write its
 * objects, refs and worktrees/<name>; what changes how git runs (config, hooks, info, modules),
 * what moves the base branch (its loose ref, packed-refs, the remote-tracking ref Orchid trusts)
 * and the main checkout's HEAD and index are denied.
 */
export function sandboxPlan(input: PlanInput): SandboxPlan {
  const home = input.home ?? os.homedir();
  const tmp = input.tmp ?? os.tmpdir();
  const root = input.root;
  const cache = agentCacheDir(root);
  const env = { npm_config_cache: path.join(cache, "npm"), XDG_CACHE_HOME: cache, PIP_CACHE_DIR: path.join(cache, "pip"), YARN_CACHE_FOLDER: path.join(cache, "yarn") };
  const support = input.support ?? sandboxSupport();
  const fix = installHelp(support);
  if (!support.supported) {
    if (input.config.required) {
      return {
        mode: "refused",
        env,
        mkdirs: [],
        reason: `${support.reason}, and agentSandbox.required is on, so Orchid starts no agents.`,
        fix: fix.length ? fix : ["Run Orchid under WSL2 (Windows) or Linux, or set agentSandbox.required to false in orchid.config.json to run agents unsandboxed in restricted mode."],
      };
    }
    return { mode: "restricted", env, mkdirs: [cache], reason: `${support.reason}; agentSandbox.required is off, so agents run unsandboxed in restricted mode.`, fix };
  }
  const exists = input.exists ?? existsSync;
  const git = path.join(root, ".git");
  const entries = (input.entries ?? list(root)).filter((e) => e !== ".git");
  const expand = (p: string) => expandHome(p, home);
  const wt = worktreesRoot(root);
  // The orchestrator's cwd is its own worktree (orchestratorPlace), not the main checkout, so the
  // checkout gets no write allowance: only its .git (objects, refs, logs for commits in worktrees),
  // whose control files are denied below.
  const allowWrite = [wt, checksRoot(root), ...(exists(git) ? [git] : []), cache, tmp, path.join(home, ".local", "state", "orchid"), ...input.config.extraWrite.map(expand)];
  // Inside .git only paths that exist: a deny on a missing one leaves a placeholder git cannot read
  // (prepareRepoForSandbox in src/git/admin.ts makes the ones that matter real first).
  const gitDenies = ["config", "config.worktree", "hooks", "info", "modules", "worktrees", "HEAD", "index", "packed-refs", `refs/heads/${input.base}`, `refs/remotes/${input.remote}/${input.base}`, "refs/orchid"]
    .map((p) => path.join(git, ...p.split("/")))
    .filter((p) => exists(p));
  // Each stream worktree's pointers (its .git file, its admin folder's commondir and gitdir): an
  // agent that rewrote one could make git Orchid runs outside the sandbox read a config it wrote.
  const pointers = input.pointers ?? worktreePointers(wt);
  const denyWrite = [...entries.map((e) => path.join(root, e)), path.join(root, ".orchid"), ...gitDenies, ...pointers];
  // Other projects next to this one stay unread; this project, its worktrees and checks do not.
  const parent = path.dirname(root);
  // Only a folder of projects inside the home directory (~/Projects): never home itself, /tmp or /.
  const underHome = path.relative(home, parent);
  const siblings = underHome && !underHome.startsWith("..") && !path.isAbsolute(underHome) && !path.relative(parent, tmp).match(/^(?!\.\.)/) ? [parent] : [];
  const linux = (input.platform ?? process.platform) === "linux";
  const sockets = linux ? socketDenies(input.env ?? process.env).filter((p) => p !== tmp && !tmp.startsWith(p + path.sep)) : [];
  const denyRead = [...CREDENTIAL_PATHS.map(expand), ...siblings, ...sockets, ...input.config.extraDenyRead.map(expand)];
  const allowRead = [...(siblings.length ? [root, wt, checksRoot(root)] : []), ...(input.orchidRoot ? [input.orchidRoot] : [])];
  return {
    mode: "sandboxed",
    env,
    mkdirs: [wt, checksRoot(root), cache, path.join(home, ".local", "state", "orchid")].filter((d) => d !== tmp),
    fix: [],
    settings: {
      enabled: true,
      // The SDK's default for enabled: true is already true; set it so a change of default cannot run agents unsandboxed.
      failIfUnavailable: true,
      // False: every sandboxed command still goes through Orchid's canUseTool (judgeBash, the destructive and approval checks).
      autoAllowBashIfSandboxed: false,
      // False: Claude Code ignores dangerouslyDisableSandbox, so no allow rule can approve an unsandboxed retry.
      allowUnsandboxedCommands: false,
      excludedCommands: [],
      filesystem: { allowWrite: [...new Set(allowWrite)], denyWrite: [...new Set(denyWrite)], denyRead: [...new Set(denyRead)], allowRead: [...new Set(allowRead)].filter((p) => exists(p) || p === root) },
      network: {
        allowedDomains: input.config.allowedDomains ?? defaultDomains(root, exists),
        strictAllowlist: true,
        allowLocalBinding: false,
        // The daemon's socket, through which agents' `orchid` commands run (src/daemon/rpc.ts). Honoured
        // on macOS; on Linux the list is ignored, so all Unix sockets are open and socketDenies hides the dangerous ones.
        allowUnixSockets: [agentSocketPath(root)],
        allowAllUnixSockets: linux,
      },
    },
  };
}

/** The lasting label for agents running without the OS sandbox: Discord presence, the board, `orchid status`, doctor. */
export const UNSANDBOXED_BADGE = "Unsandboxed: restricted";

/** Where the ledger keeps the mode the current session runs in, for `orchid status`, Discord and doctor. */
export const MODE_SETTING = "sandbox.mode";

/** The lasting badge for status and Discord, or undefined when agents run sandboxed (or not at all). */
export function modeBadge(ledger: { getSetting(key: string): string | undefined }): string | undefined {
  return ledger.getSetting(MODE_SETTING) === "restricted" ? UNSANDBOXED_BADGE : undefined;
}
