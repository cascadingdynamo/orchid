import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * Reads a shell command for git calls that would land work on main without a PR: merging,
 * pulling, rebasing, cherry-picking or resetting while main is checked out, moving main's ref
 * (`branch -f`, `update-ref`, `checkout -B`, `fetch x:main`), and pushes that update main.
 * The pre-tool-use hook refuses them where streams must land through `orchid stream pr` (#45).
 *
 * It is a guardrail, not a sandbox: it reads quotes, `cd`, `git -C`, `--git-dir`, aliases and
 * the usual wrappers (`orchid run --`, `env`, `command`, `timeout`, `sh -c`, groups), but not
 * everything a shell can do. Branch protection on the forge is the hard boundary.
 */

/** The words of each simple command, split at ; && || | & newline ( ) and backticks outside quotes. */
export function lex(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\") {
      const next = command[++i];
      if (next === undefined || next === "\n") continue;
      word += next;
      inWord = true;
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      word += command.slice(i + 1, end < 0 ? undefined : end);
      inWord = true;
      i = end < 0 ? command.length : end;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== '"'; i++) {
        if (command[i] === "\\" && /["\\$`\n]/.test(command[i + 1] ?? "")) {
          i++;
          if (command[i] !== "\n") word += command[i];
        } else word += command[i];
      }
    } else if (/[;&|\n()`]/.test(c)) endSegment();
    else if (/\s/.test(c)) endWord();
    else {
      word += c;
      inWord = true;
    }
  }
  endSegment();
  return segments;
}

export interface Where {
  dir: string;
  env: Record<string, string>;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "time"]);
const WRAPPERS = new Set(["command", "exec", "nohup", "builtin", "noglob", "stdbuf", "ionice", "sudo", "doas", "xargs", "nice", "timeout"]);
const ORCHID = /(^|\/)orchid$|main\.ts$/;

/**
 * Calls `visit` on every view of every simple command in `command`: as written, then with each
 * wrapper peeled off (`env`, `timeout 60`, `orchid run ... --`), and inside `sh -c` and `eval`
 * scripts. A `cd` moves where later commands run. Returns the first answer `visit` gives.
 */
export function walkCommands<T>(command: string, cwd: string, visit: (words: string[], at: Where) => T | undefined, depth = 0): T | undefined {
  if (depth > 5) return undefined;
  const at: Where = { dir: cwd, env: {} };
  for (const segment of lex(command)) {
    let w = segment.filter((x, i) => x !== "}" && !(i === 0 && KEYWORDS.has(x)));
    while (w.length && KEYWORDS.has(w[0]!)) w = w.slice(1);
    const local: Where = { dir: at.dir, env: { ...at.env } };
    for (let guard = 0; w.length && guard < 20; guard++) {
      while (w.length && /^[A-Za-z_]\w*=/.test(w[0]!)) {
        const [k, ...v] = w.shift()!.split("=");
        local.env[k!] = v.join("=");
      }
      if (!w.length) break;
      const found = visit(w, local);
      if (found) return found;
      const name = path.basename(w[0]!);
      if ((name === "cd" || name === "pushd") && w[1]) {
        at.dir = path.resolve(at.dir, w[1]);
        break;
      }
      if (name === "env") {
        let i = 1;
        for (; i < w.length; i++) {
          const a = w[i]!;
          if (a === "-S" || a === "--split-string") return walkCommands(w.slice(i + 1).join(" "), local.dir, visit, depth + 1);
          if (a === "-C" || a === "--chdir") local.dir = path.resolve(local.dir, w[++i] ?? "");
          else if (a === "-u" || a === "--unset") i++;
          else if (!a.startsWith("-")) break;
        }
        w = w.slice(i);
        continue;
      }
      if (WRAPPERS.has(name)) {
        let i = 1;
        while (i < w.length && w[i]!.startsWith("-")) i += /^-(n|s|k|u|g|o|e|signal|kill-after)$/.test(w[i]!) ? 2 : 1;
        // timeout and nice take a duration or a number before the command.
        if ((name === "timeout" || name === "nice") && /^\d/.test(w[i] ?? "")) i++;
        w = w.slice(i);
        continue;
      }
      if (SHELLS.has(name) || name === "eval") {
        const c = w.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x));
        const script = name === "eval" ? w.slice(1).join(" ") : c > 0 ? w[c + 1] : undefined;
        const inner = script === undefined ? undefined : walkCommands(script, local.dir, visit, depth + 1);
        if (inner) return inner;
        break;
      }
      // orchid run <kind> ... -- <command>, also through npm run orchid, npx or tsx.
      const dashes = w.lastIndexOf("--");
      if (dashes > 0 && w.slice(0, dashes).some((x) => ORCHID.test(x))) {
        w = w.slice(dashes + 1);
        continue;
      }
      break;
    }
  }
  return undefined;
}

interface GitAt {
  dir: string;
  options: string[];
  env: Record<string, string>;
}

function gitOut(g: GitAt, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", g.dir, ...g.options, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...g.env } }).trim();
  } catch {
    return undefined;
  }
}

/** git's own subcommands: never aliases, so no config lookup is needed for them. */
const BUILTIN = new Set(
  "add am apply bisect blame branch bundle checkout cherry-pick clean clone commit config describe diff fetch format-patch grep init log ls-files ls-remote merge merge-base mv notes pull push range-diff rebase reflog remote reset restore revert rev-list rev-parse rm shortlog show show-ref stash status submodule switch symbolic-ref tag update-ref worktree".split(" "),
);

const isBase = (ref: string | undefined, base: string) => ref === base || ref === `refs/heads/${base}`;

/** Whether one git call (the words after `git`) would land work on `base`. */
function gitLanding(words: string[], where: Where, base: string, remote: string, depth = 0): boolean {
  const g: GitAt = { dir: where.dir, options: [], env: Object.fromEntries(Object.entries(where.env).filter(([k]) => k.startsWith("GIT_"))) };
  const aliases = new Map<string, string>();
  let i = 0;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const a = words[i]!;
    const eq = a.indexOf("=");
    const [flag, inline] = eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
    if (flag === "-C") g.dir = path.resolve(g.dir, words[++i] ?? "");
    else if (flag === "-c") {
      const kv = words[++i] ?? "";
      const m = /^alias\.([^=]+)=(.*)$/s.exec(kv);
      if (m) aliases.set(m[1]!, m[2]!);
      g.options.push("-c", kv);
    } else if (flag === "--git-dir" || flag === "--work-tree") g.options.push(`${flag}=${path.resolve(g.dir, inline ?? words[++i] ?? "")}`);
    else if (flag === "--namespace") i += inline === undefined ? 1 : 0;
    else g.options.push(a);
  }
  const sub = words[i];
  if (!sub) return false;
  const args = words.slice(i + 1);
  const alias = aliases.get(sub) ?? (BUILTIN.has(sub) ? undefined : gitOut(g, ["config", "--get", `alias.${sub}`]));
  if (alias !== undefined) {
    if (depth >= 5) return true;
    if (alias.startsWith("!")) return !!landsOnBase(`${alias.slice(1)} ${args.join(" ")}`, g.dir, base, remote);
    return gitLanding([...g.options, ...(lex(alias)[0] ?? []), ...args], { dir: g.dir, env: where.env }, base, remote, depth + 1);
  }
  const plain = args.filter((a) => !a.startsWith("-"));
  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  const current = () => gitOut(g, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const syncing = plain.length > 0 && plain.every((a) => a === `${remote}/${base}`);
  switch (sub) {
    case "merge":
    case "cherry-pick":
    case "rebase":
      if (has("--abort", "--quit")) return false;
      if (sub === "rebase" && isBase(plain[1], base)) return true;
      return !syncing && current() === base;
    case "pull":
      return current() === base;
    case "reset": {
      const target = plain[0];
      if (!has("--hard", "--soft", "--mixed", "--keep", "--merge") || !target) return false;
      return !["HEAD", "@", `${remote}/${base}`].includes(target) && current() === base;
    }
    case "branch":
      return has("-f", "--force", "-M", "-C") && plain.some((a) => isBase(a, base));
    case "checkout":
    case "switch": {
      const k = args.findIndex((a) => ["-B", "-C", "--force-create"].includes(a));
      return k >= 0 && isBase(args[k + 1], base);
    }
    case "update-ref":
      return isBase(plain[0], base);
    case "fetch":
      return plain.slice(1).some((s) => {
        const spec = s.replace(/^\+/, "");
        const colon = spec.indexOf(":");
        return colon >= 0 && isBase(spec.slice(colon + 1), base) && !isBase(spec.slice(0, colon), base);
      });
    case "push": {
      if (has("--all", "--mirror")) return true;
      const specs = plain.slice(1);
      const head = current();
      if (!specs.length) return !has("--tags") && head === base;
      return specs.some((spec) => {
        const s = spec.replace(/^\+/, "");
        const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
        return dst === "HEAD" || dst === "@" ? head === base : isBase(dst, base);
      });
    }
    default:
      return false;
  }
}

/**
 * The first command in `command` that would land work on `base` without a PR, or undefined.
 * `cwd` is where the command starts. Bringing main up to date from the remote
 * (`git merge --ff-only origin/main`, `git reset --hard origin/main`) is not landing.
 */
export function landsOnBase(command: string, cwd: string, base: string, remote: string): string | undefined {
  return walkCommands(command, cwd, (words, at) => (path.basename(words[0]!) === "git" && gitLanding(words.slice(1), at, base, remote) ? words.join(" ") : undefined));
}

/** True when `command` runs `orchid stream merge`, directly or through a wrapper. */
export function runsStreamMerge(command: string, cwd: string): boolean {
  return !!walkCommands(command, cwd, (words) => {
    const k = words.findIndex((x, i) => x === "stream" && words[i + 1] === "merge");
    return k > 0 && words.slice(0, k).some((x) => ORCHID.test(x)) ? true : undefined;
  });
}
