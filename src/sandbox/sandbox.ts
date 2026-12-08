import type { Ledger } from "../ledger/ledger.js";

/**
 * Sandboxed streams (from Hermes Agent's terminal backends): a stream's shell commands run in a
 * Docker container or on an SSH host instead of on this machine. The agent itself, its edits and
 * Orchid stay here; only commands move. Off unless the project names a sandbox.
 *
 * - docker: each command runs in a fresh `docker run --rm` with the worktree (and the main repo,
 *   for git) mounted at the same paths, so edits made here are what the command sees.
 * - ssh: the worktree is copied to `path` on the host with rsync before each command and the
 *   results copied back after (never with --delete: nothing here is removed); git stays local.
 */

export type SandboxConfig =
  | { kind: "docker"; image: string; network?: string; env?: string[]; user?: string; mounts?: string[] }
  | { kind: "ssh"; host: string; path: string; sync?: boolean; exclude?: string[] };

export interface SandboxSettings {
  sandboxes?: Record<string, SandboxConfig>;
  /** The sandbox every stream uses unless it names its own. */
  sandbox?: string;
}

const key = (stream: string) => `stream.sandbox:${stream}`;

export const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * One shell word on one line, for a command shown to someone to copy: `quote`, unless the text holds
 * a control character (a newline, say), which single quotes would carry onto a second line; then
 * bash's $'...' form, with the character escaped.
 */
export function quoteLine(s: string): string {
  if (!/[\x00-\x1f\x7f]/.test(s)) return quote(s);
  const esc: Record<string, string> = { "\\": "\\\\", "'": "\\'", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  return `$'${s.replace(/[\\'\x00-\x1f\x7f]/g, (c) => esc[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}'`;
}

/** Markdown inline code for any text: a backtick fence longer than any backtick run inside it. */
export function codeSpan(s: string): string {
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return `${fence}${pad}${s}${pad}${fence}`;
}

/** Check a sandbox definition; returns the problem, if any. */
export function sandboxProblem(name: string, s: SandboxConfig | undefined): string | undefined {
  if (!s || typeof s !== "object") return `sandbox "${name}" is not defined in sandboxes`;
  if (s.kind === "docker") return s.image ? undefined : `sandbox "${name}" needs an image`;
  if (s.kind === "ssh") return s.host && s.path ? (s.path.startsWith("/") ? undefined : `sandbox "${name}": path must be absolute on the host`) : `sandbox "${name}" needs a host and a path`;
  return `sandbox "${name}" has an unknown kind; use docker or ssh`;
}

/** Name a stream's sandbox ("off" to run it here even when the project has a default). */
export function setStreamSandbox(ledger: Ledger, settings: SandboxSettings, stream: string, name: string): void {
  if (name !== "off" && name !== "default") {
    const problem = sandboxProblem(name, settings.sandboxes?.[name]);
    if (problem) throw new Error(problem);
  }
  ledger.setSetting(key(stream), name === "default" ? undefined : name);
  ledger.logEvent("stream.sandbox", { stream, sandbox: name }, "cli");
}

/** The sandbox a stream's commands run in, if any. */
export function streamSandbox(ledger: Ledger, settings: SandboxSettings, stream: string | null | undefined): { name: string; sandbox: SandboxConfig } | undefined {
  if (!stream) return undefined;
  const name = ledger.getSetting(key(stream)) ?? settings.sandbox;
  if (!name || name === "off") return undefined;
  const sandbox = settings.sandboxes?.[name];
  return sandbox && !sandboxProblem(name, sandbox) ? { name, sandbox } : undefined;
}

/**
 * The command to run instead of `command`, so it runs in the sandbox. `cwd` is where it would
 * run here; `worktree` is the stream's checkout and `repo` the main repository (for git's data).
 */
export function wrapCommand(s: SandboxConfig, command: string, where: { cwd: string; worktree: string; repo: string }): string {
  if (s.kind === "docker") {
    const mounts = [...new Set([where.worktree, where.repo, ...(s.mounts ?? [])])].flatMap((m) => ["-v", quote(`${m}:${m}`)]);
    const env = (s.env ?? []).flatMap((e) => ["-e", quote(e)]);
    return [
      "docker run --rm -i",
      `--network ${quote(s.network ?? "bridge")}`,
      ...(s.user ? [`--user ${quote(s.user)}`] : []),
      ...mounts,
      ...env,
      `-w ${quote(where.cwd)}`,
      quote(s.image),
      "sh -c",
      quote(command),
    ].join(" ");
  }
  const rel = where.cwd.startsWith(where.worktree) ? where.cwd.slice(where.worktree.length).replace(/^\//, "") : "";
  const remote = rel ? `${s.path}/${rel}` : s.path;
  const run = `ssh ${quote(s.host)} ${quote(`mkdir -p ${quote(s.path)} && cd ${quote(remote)} && ${command}`)}`;
  if (s.sync === false) return run;
  const excludes = [".orchid", ...(s.exclude ?? [])].map((e) => `--exclude ${quote(e)}`).join(" ");
  const up = `rsync -az ${excludes} ${quote(`${where.worktree}/`)} ${quote(`${s.host}:${s.path}/`)}`;
  const down = `rsync -az --update ${excludes} --exclude .git ${quote(`${s.host}:${s.path}/`)} ${quote(`${where.worktree}/`)}`;
  // The command's exit code is the result, whatever the copy back does.
  return `${up} && { ${run}; code=$?; ${down}; exit $code; }`;
}

/** Commands that stay here even in a sandbox: Orchid's own, and git on an SSH host's copy. */
export function staysLocal(s: SandboxConfig, command: string, hookCommand: string): boolean {
  const first = command.trim().split(/\s+/)[0] ?? "";
  if (first === hookCommand || first === "orchid" || /(^|\/)orchid$/.test(first)) return true;
  return s.kind === "ssh" && first === "git";
}
