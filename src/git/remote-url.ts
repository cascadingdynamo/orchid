import { GIT_OUTPUT } from "../text/lines.js";

/**
 * The one judge of a remote's URL (PR #283 round 6; #317, classes 1 and 5). Every URL Orchid
 * decides something about goes through here, whether it read the URL raw (config, `-c`, a
 * `--null` value) or as git printed it after insteadOf (`remote get-url`, `ls-remote --get-url`).
 *
 * Git prints a rewritten URL raw, and a config file can hold an LF as `\n`, so a URL an agent
 * shaped could print as two lines that each name something harmless while git uses the one URL.
 * No real remote needs a control character, so a URL with any (C0, NUL, CR, LF, tab, DEL) is
 * refused rather than read. And only a URL that is provably on another machine counts as remote:
 * anything else, a path, `file:`, a remote helper (`x::y`) or a scheme Orchid does not know, is
 * treated as on this machine, so it is checked against the agents' areas and hardened, never
 * run plain.
 */

/** A control character: C0 (NUL, tab, LF, CR, ESC ...) or DEL. */
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Schemes git reaches another machine with. */
const NETWORK = /^(?:ssh|git\+ssh|ssh\+git|git|https?|ftps?):\/\/[^/\\]/i;

/**
 * ssh's `[user@]host:path`: git reads it so when a colon comes before any slash, the host is a
 * plain name or a bracketed address, and it is neither a `scheme://` URL (`file://`, NETWORK's
 * are checked above) nor an `x::y` remote helper. A one-letter host is a Windows drive, read here
 * as a path.
 */
const SCP = /^(?:[^@/\\:]+@)?(?:[A-Za-z0-9._-]{2,}|\[[^\]/\\]+\]):(?!:|\/\/)/;

/** Throws when `u` has a control character. */
function refuseControl(u: string, what: string): void {
  if (CONTROL.test(u)) throw new Error(`Orchid uses no ${what} with a control character in it (${JSON.stringify(u)}): no real remote needs one, and git prints it so that it can read as something else (#317).`);
}

/**
 * Whether `u` is provably on another machine ("remote") or not ("local": on this machine, or
 * not known to be elsewhere). Throws for a URL with a control character.
 */
export function judgeUrl(u: string): "local" | "remote" {
  refuseControl(u, "remote URL");
  return NETWORK.test(u) || SCP.test(u) ? "remote" : "local";
}

/** Whether judgeUrl accepts `u`: for code that answers "not that remote" rather than throwing. */
export function urlAccepted(u: string): boolean {
  return !CONTROL.test(u);
}

/** A rewrite rule's base or prefix (`url.<base>.insteadOf=<prefix>`), judged as a URL is: git splices them into one. */
export function judgeRewrite(part: string): string {
  refuseControl(part, "url.<base>.insteadOf rule");
  return part;
}

/** A remote's name, as `git remote` lists it: one with a control character is refused, as its URL would be. */
export function judgeRemoteName(name: string): string {
  refuseControl(name, "remote name");
  return name;
}

/**
 * The URL in what git printed for a query about one URL (`ls-remote --get-url`, `remote get-url`
 * without `--all`): exactly one line, ended by git's LF. More than one line is refused, not split.
 */
export function oneUrl(out: string): string {
  const u = out.endsWith(GIT_OUTPUT) ? out.slice(0, -GIT_OUTPUT.length) : out;
  if (u.includes(GIT_OUTPUT)) throw new Error(`Orchid uses no remote whose URL git prints as more than one line (${JSON.stringify(u)}) (#317).`);
  judgeUrl(u);
  return u;
}

/**
 * The URLs in what git printed for a query about several (`remote get-url --all`): one a line,
 * each judged. Sound only beside the raw values judged: a raw URL and every rewrite rule with no
 * control character cannot make a printed URL with an LF in it.
 */
export function urlLines(out: string): string[] {
  const urls = out.split(GIT_OUTPUT).filter(Boolean);
  for (const u of urls) judgeUrl(u);
  return urls;
}
