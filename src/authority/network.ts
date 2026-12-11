import type { Ledger } from "../ledger/ledger.js";
import { requireOwner } from "./owner-only.js";
import type { Actor } from "./actor.js";

/**
 * The hosts the owner lets agents' commands reach, on top of agentSandbox.allowedDomains or the
 * detected registries (#596). An owner setting in the ledger (applied.ts OWNER_SETTINGS), not a key
 * written into orchid.config.json: every session's sandbox plan reads it again before each command,
 * and it leaves no uncommitted change in the main checkout.
 */
export const NETWORK_HOSTS = "network.hosts";

/** Longest host an owner's button can name in full ("Let agents reach <host>", 80 characters). */
const MAX_HOST = 60;

/**
 * Why `host` can't be allowed, or undefined: one exact public name. No wildcard, and nothing that
 * names this computer (localhost, an IP address), where the owner's own services listen.
 */
export function hostProblem(host: string): string | undefined {
  if (host.length > MAX_HOST) return `The host is longer than ${MAX_HOST} characters.`;
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/.test(host)) return "Give one exact host name in lowercase, such as registry.npmjs.org: no https://, path, port, wildcard or IP address.";
  // A last part like 0x1 reads as a number, so the whole name is an IP address.
  if (/\.0x[0-9a-f]*$/.test(host)) return "That is an IP address; give a host name.";
  if (/(^|\.)(localhost|local|internal|localdomain)$/.test(host)) return "That names this computer or its own network, which agents may not reach.";
  return undefined;
}

export function allowedHosts(ledger: Pick<Ledger, "getSetting">): string[] {
  try {
    const list = JSON.parse(ledger.getSetting(NETWORK_HOSTS) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((h): h is string => typeof h === "string" && !hostProblem(h)) : [];
  } catch {
    return [];
  }
}

/** Allow or take back one host, for the owner only. False when that changes nothing. */
export function setHostAllowed(ledger: Ledger, who: Actor, host: string, allow: boolean): boolean {
  requireOwner(who, "network");
  const problem = allow ? hostProblem(host) : undefined;
  if (problem) throw new Error(problem);
  const was = allowedHosts(ledger);
  if (was.includes(host) === allow) return false;
  const now = allow ? [...was, host] : was.filter((h) => h !== host);
  ledger.transaction(() => {
    ledger.setSetting(NETWORK_HOSTS, now.length ? JSON.stringify(now) : undefined);
    ledger.logEvent(allow ? "network.allowed" : "network.removed", { host }, who.id);
  });
  return true;
}

/** The command that asks the owner for a host; `instead`: the open question it replaces. */
export const askForHost = (cmd: string, host = "<host>", instead?: number) =>
  `${cmd} question ask "${instead === undefined ? "" : `#${instead}: `}May agents reach ${host}? <what needs it>" --type action --run "network allow ${host}" --recommend run --why "<one line>"`;

/** What agents' commands may reach, for the orchestrator before it briefs a worker and for the worker itself (#597). */
export function networkRule(domains: string[] | undefined, ledger: Pick<Ledger, "getSetting">, cmd: string): string {
  const also = allowedHosts(ledger);
  const base = domains
    ? `only the hosts the owner listed (${domains.join(", ") || "none"})`
    : "only the package registry of the project's own files: npm's once package.json is at the top of the main checkout or the worker's worktree, PyPI for pyproject.toml or requirements.txt, crates.io for Cargo.toml, Go's for go.mod. In a new project write that file first, then install; do not promise any other host";
  return `Commands reach ${base}${also.length ? `, and the hosts the owner allowed: ${also.join(", ")}` : ""}. For another host: \`${askForHost(cmd)}\`; the owner's press opens it at once, and no other kind of question does.`;
}

/** Hosts Claude Code's sandbox refused a command (its note in the output, checked on 2.1.336). */
export function refusedHosts(output: string): string[] {
  const hits = [...output.matchAll(/^deny network-outbound ([a-z0-9.-]+):\d+ \(host is not on the allow list\)/gim)].map((m) => m[1]!.toLowerCase());
  return [...new Set(hits)].filter((h) => !hostProblem(h)).slice(0, 5);
}
