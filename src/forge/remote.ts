/** Remote URLs and the forge a host runs. Imports only the URL judge, so both setup and forge code can use it. */
import { urlAccepted } from "../git/remote-url.js";

export type ForgeKind = "github" | "gitlab" | "gitea";

/** The host and owner/name of a remote URL (https or ssh); none for a URL the judge refuses (git/remote-url.ts). */
export function parseRemote(url: string): { host: string; repo: string; url: string } | undefined {
  if (!urlAccepted(url.trim())) return undefined;
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { host: m[1]!, repo: m[2]!, url: url.trim() } : undefined;
}

/** The kind of forge a hostname is, when it can be told from the name. */
export function kindOfHost(host: string): ForgeKind | undefined {
  const h = host.toLowerCase();
  if (h === "github.com" || h.endsWith(".ghe.com") || /(^|\.)github\./.test(h)) return "github";
  if (h === "gitlab.com" || /(^|\.)gitlab\./.test(h)) return "gitlab";
  if (["codeberg.org", "gitea.com"].includes(h) || /(^|\.)(gitea|forgejo)\./.test(h)) return "gitea";
  return undefined;
}

