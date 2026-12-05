import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * Reads a shell command for git calls that would land work on main without a PR: `git merge`
 * while main is checked out, and `git push` that updates main. The pre-tool-use hook refuses
 * them where streams must land through `orchid stream pr` (issue #45). It reads the command as
 * written, not as the shell would expand it; that is enough for what agents type.
 */

const SEPARATORS = /&&|\|\||[;|\n]/;

function words(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
}

function currentBranch(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** git's global options that take a value, so the subcommand is found after them. */
const VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

/** A refspec's destination is `base` (main, refs/heads/main, HEAD:main, +x:main). */
function pushesTo(spec: string, base: string, current: string | undefined): boolean {
  const s = spec.replace(/^\+/, "");
  const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
  const name = dst === "HEAD" ? current : dst.replace(/^refs\/heads\//, "");
  return name === base;
}

/**
 * The first git call in `command` that would merge into or push to `base`, or undefined.
 * `cwd` is where the command starts; a `cd` or `git -C` along the way is followed.
 * Bringing main up to date from the remote (`git merge --ff-only origin/main`) is not landing.
 */
export function landsOnBase(command: string, cwd: string, base: string, remote: string): string | undefined {
  let dir = cwd;
  for (const raw of command.split(SEPARATORS)) {
    const w = words(raw.trim());
    while (w.length && /^\w+=/.test(w[0]!)) w.shift();
    if (w[0] === "cd" && w[1]) {
      dir = path.resolve(dir, w[1]);
      continue;
    }
    if (w[0] !== "git") continue;
    let i = 1;
    let at = dir;
    while (i < w.length && w[i]!.startsWith("-")) {
      if (w[i] === "-C" && w[i + 1]) at = path.resolve(at, w[i + 1]!);
      i += VALUE_OPTIONS.has(w[i]!) ? 2 : 1;
    }
    const sub = w[i];
    const args = w.slice(i + 1);
    const plain = args.filter((a) => !a.startsWith("-"));
    if (sub === "merge") {
      if (args.some((a) => a === "--abort" || a === "--quit")) continue;
      if (plain.length && plain.every((a) => a === `${remote}/${base}`)) continue;
      if (currentBranch(at) === base) return raw.trim();
    } else if (sub === "push") {
      if (args.some((a) => a === "--all" || a === "--mirror")) return raw.trim();
      if (args.includes("--delete") || args.includes("-d")) continue;
      const current = currentBranch(at);
      const specs = plain.slice(1);
      if (!specs.length && args.includes("--tags")) continue;
      if (specs.length ? specs.some((s) => pushesTo(s, base, current)) : current === base) return raw.trim();
    }
  }
  return undefined;
}
