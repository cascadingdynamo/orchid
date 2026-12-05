import path from "node:path";
import os from "node:os";
import { normalizeCommand } from "../authority/approval.js";
import { ORCHID, UNKNOWN, walkCommands, expandPath } from "../shell/walk.js";
import { readOnlyProblem } from "./readonly.js";

/**
 * Restricted mode: agents run without the OS sandbox (native Windows, or the owner set
 * agentSandbox.required to false), so Orchid's checks are all there is, and more needs the
 * owner's yes. Three tiers, decided here and nowhere else:
 *
 * - without asking: commands whose every part is read-only (readonly.ts) or Orchid itself, and the
 *   exact commands the owner listed in agentSandbox.restricted.allow (whitespace aside; no globs);
 * - never, even with a yes: writes outside the agent's place (the credential reads and the
 *   authority refusals are refused in every mode, before this);
 * - everything else asks the owner, one question per invocation (src/authority/approval.ts).
 */

export type RestrictedTier = { tier: "auto" } | { tier: "never"; problem: string } | { tier: "ask"; what: string; risk: string };

export interface RestrictedScope {
  /** The agent's worktree, or the main checkout for the orchestrator. */
  place: string;
  cwd: string;
  allow: string[];
  hookCommand: string;
  tmp?: string;
}

/** Programs that write the files their last operand (or `-t`) names. */
const WRITERS = new Set(["cp", "mv", "install", "ln", "rsync", "tee", "touch", "mkdir", "dd", "truncate"]);
const INSTALLS = /^(npm|pnpm|yarn|bun) (i|install|ci|add|update|upgrade)\b|^(pip|pip3|uv|poetry|cargo|go|gem|brew|apt|apt-get|pacman|dnf) (install|add|get|sync)\b|^npx\b/;
const INLINE = /^(node|deno|bun) (-e|--eval|-p|--print)\b|^(python3?|ruby|perl|php) (-c|-e)\b/;
const NETWORK = /^(curl|wget|ssh|scp|sftp|nc|ncat|telnet|ftp)\b|^git (fetch|pull|push|clone|ls-remote|remote update|submodule update)\b|^(npm|pnpm|yarn) (view|info|show|publish|login)\b/;

function risk(text: string): { what: string; risk: string } {
  if (INSTALLS.test(text)) return { what: "installs or runs packages from the registry", risk: "downloads code and may run its install scripts, outside any sandbox" };
  if (INLINE.test(text)) return { what: "runs a program written inline in the command", risk: "can do anything your user can, and Orchid cannot read what it does" };
  if (NETWORK.test(text)) return { what: "reaches the network", risk: "can send or fetch data, outside any sandbox" };
  if (/^git /.test(text)) return { what: "runs git with an effect beyond reading", risk: "changes the repository, outside any sandbox" };
  return { what: "runs a program that is not on the read-only list", risk: "runs outside any sandbox, with everything your user can reach" };
}

const within = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function restrictedTier(command: string, scope: RestrictedScope): RestrictedTier {
  if (scope.allow.some((a) => normalizeCommand(a) === normalizeCommand(command))) return { tier: "auto" };
  const tmp = scope.tmp ?? os.tmpdir();
  const outside = (dir: string, word: string): string | undefined => {
    const p = expandPath(dir, word);
    if (p === UNKNOWN) return `\`${word}\` is a path Orchid cannot resolve before it runs`;
    return within(scope.place, p) || within(tmp, p) ? undefined : `\`${word}\` is outside ${scope.place}`;
  };
  let never: string | undefined;
  let asks: { what: string; risk: string } | undefined;
  walkCommands<true>(
    command,
    scope.cwd,
    (words, at) => {
      const name = path.basename(words[0] ?? "");
      if (WRITERS.has(name)) {
        const ops = words.slice(1).filter((w) => !w.startsWith("-"));
        const t = words.findIndex((w) => w === "-t" || w.startsWith("--target-directory"));
        const targets = name === "touch" || name === "mkdir" || name === "tee" || name === "truncate" ? ops : name === "dd" ? words.filter((w) => w.startsWith("of=")).map((w) => w.slice(3)) : t > 0 ? [words[t]!.includes("=") ? words[t]!.split("=")[1]! : (words[t + 1] ?? "")] : ops.slice(-1);
        for (const target of targets) never ??= outside(at.dir, target);
      }
      if (ORCHID.test(words[0] ?? "") || words[0] === scope.hookCommand || name === "orchid") return undefined;
      if (name === "cd") return undefined;
      if (readOnlyProblem(words) === undefined) return undefined;
      asks ??= risk(words.join(" "));
      return undefined;
    },
    () => {
      asks ??= { what: "is shell Orchid cannot read", risk: "may do anything, and runs outside any sandbox" };
      return true;
    },
    0,
    (r, at) => {
      const fd = /^\d+$|^-$/.test(r.target.text) && r.op.includes("&");
      if (r.op.includes(">") && !fd && !/^\/dev\/(null|stdout|stderr)$/.test(r.target.text)) never ??= outside(at.dir, r.target.text);
      return undefined;
    },
  );
  if (never) return { tier: "never", problem: `In restricted mode (no OS sandbox) agents write only inside their own place: ${never}.` };
  return asks ? { tier: "ask", ...asks } : { tier: "auto" };
}
