import { execGit } from "../git/daemon-git.js";

/**
 * What main fast-forwards from, kept as it is (#89). The main checkout may be brought up to date
 * only by fast-forwarding to the base on the remote (`git merge --ff-only origin/main`,
 * `git pull --ff-only origin main`): that holds only work that landed through a PR. A review found
 * that each command of a two-step chain passed on its own: `git branch -u origin/<stream>` (or a
 * `git config branch.main.merge` write) and then `git pull --ff-only`, or
 * `git fetch origin <stream>:refs/remotes/origin/main` and then `git merge --ff-only origin/main`,
 * fast-forwarded main onto a stream's unmerged commit.
 *
 * The class: anything that moves main, or changes what main's fast-forward reads, is refused.
 * That is main's upstream config (`branch.<base>.*`), the remotes' config and URLs (`remote.*`,
 * `url.*`), main and its tracking ref, and the names that shadow them (`main` resolves through
 * refs/main and refs/tags/main before refs/heads/main; `origin/main` through refs/origin/main,
 * refs/tags/origin/main and refs/heads/origin/main before refs/remotes/origin/main). In
 * restricted mode agents work in git worktrees of the project repository, which share its refs
 * and config, so this holds in a stream's worktree too. Both shell checks ask it: the authority
 * check (src/authority/bash.ts) and the main-landing hook (src/streams/landing.ts).
 *
 * This is an early warning, not the guarantee: a review found more ways past it (symbolic refs,
 * abbreviated options, a renamed main made again). The guarantee is the result check after every
 * agent command, src/authority/base-invariant.ts, and this parser is not extended per bypass (#103,
 * rule 3: boundaries over parsing).
 */

export interface BaseNames {
  base: string;
  remote: string;
}

/** The refs main's fast-forward reads, and the refs that would shadow their short names. */
export function guardedRefs({ base, remote }: BaseNames): string[] {
  return [`refs/heads/${base}`, `refs/${base}`, `refs/tags/${base}`, `refs/remotes/${remote}/${base}`, `refs/${remote}/${base}`, `refs/tags/${remote}/${base}`, `refs/heads/${remote}/${base}`, `refs/remotes/${remote}/${base}/HEAD`];
}

/** The full refs a name written where git creates a ref may become: itself when full, else each place git's short-name rules could put it. */
function fullNames(name: string): string[] {
  const n = name.replace(/^\+/, "");
  if (n.startsWith("refs/")) return [n];
  return [n, `refs/${n}`, `refs/heads/${n}`, `refs/tags/${n}`, `refs/remotes/${n}`];
}

const glob = (pattern: string) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^]*")}$`);

/** Whether writing ref `name` (short, full or a `*` pattern) could write one of the guarded refs. */
export function writesGuardedRef(name: string, names: BaseNames): boolean {
  const guarded = guardedRefs(names);
  if (name.includes("*")) {
    const candidates = name.startsWith("refs/") ? [name] : fullNames(name);
    return candidates.some((c) => guarded.some((g) => glob(c).test(g)));
  }
  return fullNames(name).some((c) => guarded.includes(c));
}

/** `main`, `heads/main` or `refs/heads/main`. */
const isBaseBranch = (ref: string | undefined, base: string) => ref === base || ref === `heads/${base}` || ref === `refs/heads/${base}`;
/** `origin/main`, `remotes/origin/main` or `refs/remotes/origin/main`. */
export const isBaseUpstream = (ref: string | undefined, { base, remote }: BaseNames) =>
  ref === `${remote}/${base}` || ref === `remotes/${remote}/${base}` || ref === `refs/remotes/${remote}/${base}`;

/**
 * Config keys (or sections, for rename/remove-section) that decide what main's fast-forward
 * reads: main's upstream (`branch.<base>.*`), any remote's URL and fetch mapping (`remote.*`, a
 * second remote can map into refs/remotes/origin/), and URL rewrites (`url.*`). Matched
 * without case, which also covers branch names that differ only in case (fails closed).
 */
export function upstreamKey(key: string, base: string): boolean {
  const k = key.toLowerCase();
  const b = base.toLowerCase();
  return k === `branch.${b}` || k.startsWith(`branch.${b}.`) || k === "remote" || k.startsWith("remote.") || k === "url" || k.startsWith("url.");
}

/** A word the shell expands when it runs (`$X`, `$(...)`, braces): its value is unknown. */
export interface Words {
  args: string[];
  dynamic?: boolean[];
}

/** Flags that take the next word as their value, per subcommand. */
const VALUE: Record<string, string[]> = {
  branch: ["-u", "--set-upstream-to", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort"],
  checkout: ["--conflict", "--pathspec-from-file"],
  switch: ["--conflict"],
  tag: ["-m", "--message", "-F", "--file", "-u", "--local-user", "--cleanup", "--trailer", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort", "-n"],
  "update-ref": ["-m"],
  "symbolic-ref": ["-m"],
  config: ["--type", "--default", "--comment", "--value", "-f", "--file", "--blob"],
  fetch: ["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--upload-pack", "--refmap", "--negotiation-tip", "--server-option", "-o", "--filter", "--recurse-submodules-default", "--submodule-prefix"],
  pull: ["-s", "-X", "--strategy", "--strategy-option", "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--upload-pack", "-j", "--jobs", "--refmap", "--negotiation-tip", "--server-option", "-o"],
  push: ["--repo", "-o", "--push-option", "--receive-pack", "--exec"],
  worktree: ["--reason"],
  remote: ["-t", "--track", "-m", "--master"],
  replace: ["--format"],
};

/** Positional words (flags and their values dropped), each with whether its value is unknown. */
function positionals(sub: string, w: Words): { text: string; dyn: boolean }[] {
  const takes = new Set(VALUE[sub] ?? []);
  const out: { text: string; dyn: boolean }[] = [];
  for (let i = 0; i < w.args.length; i++) {
    const a = w.args[i]!;
    if (a === "--") {
      for (let k = i + 1; k < w.args.length; k++) out.push({ text: w.args[k]!, dyn: !!w.dynamic?.[k] });
      break;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (takes.has(a)) i++;
      continue;
    }
    out.push({ text: a, dyn: !!w.dynamic?.[i] });
  }
  return out;
}

/** The value of `-x v`, `-xv`, `--long v` or `--long=v` (and whether it is unknown), or undefined. */
function optionValue(w: Words, short: string | undefined, long: string): { text: string; dyn: boolean } | undefined {
  for (let i = 0; i < w.args.length; i++) {
    const a = w.args[i]!;
    if (a === "--") break;
    if (a === long || (short && a === short)) return { text: w.args[i + 1] ?? "", dyn: !!w.dynamic?.[i + 1] };
    if (a.startsWith(`${long}=`)) return { text: a.slice(long.length + 1), dyn: !!w.dynamic?.[i] };
    if (short && a.startsWith(short) && !a.startsWith("--") && a.length > short.length) return { text: a.slice(short.length), dyn: !!w.dynamic?.[i] };
  }
  return undefined;
}

const has = (w: Words, ...flags: string[]) => w.args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));

const MOVES_MAIN = (base: string) => `moves ${base} or changes what ${base} fast-forwards from; only the owner changes that.`;

/**
 * Why git subcommand `sub` with `args` would move main, or change the upstream or the refs main's
 * fast-forward reads, or undefined. `current` gives the branch checked out where it runs (undefined
 * when detached; the base where Orchid cannot tell).
 */
export function baseSourceProblem(sub: string, w: Words, names: BaseNames, current: () => string | undefined): string | undefined {
  const { base, remote } = names;
  const why = (what: string) => `\`git ${sub}\` ${what}: it ${MOVES_MAIN(base)}`;
  const plain = positionals(sub, w);
  const guarded = (p: { text: string; dyn: boolean } | undefined) => !!p && (p.dyn || writesGuardedRef(p.text, names));
  switch (sub) {
    case "config":
      return configProblem(w, plain, base) ? why(`writes ${base}'s upstream or a remote's settings`) : undefined;
    case "branch": {
      if (has(w, "--list", "-l", "--show-current", "-r", "--remotes", "-a", "--all", "--edit-description", "-v", "-vv", "--verbose") && !has(w, "-u", "--set-upstream-to", "--unset-upstream", "-f", "--force", "-m", "-M", "-c", "-C", "--move", "--copy")) return undefined;
      const up = optionValue(w, "-u", "--set-upstream-to");
      if (up || has(w, "--unset-upstream")) {
        const target = plain[0];
        const onBase = target ? target.dyn || isBaseBranch(target.text, base) : current() === base;
        if (onBase && (!up || up.dyn || !isBaseUpstream(up.text, names))) return why(`points ${base}'s upstream elsewhere`);
        return undefined;
      }
      if (has(w, "-d", "-D", "--delete")) return plain.some((p) => p.dyn || isBaseBranch(p.text, base)) ? why(`deletes ${base}`) : undefined;
      if (plain.length === 0) return undefined;
      // -m/-c rename or copy to the last name; otherwise the first names the branch made or moved.
      const renames = has(w, "-m", "-M", "-c", "-C", "--move", "--copy");
      const name = renames ? plain[plain.length - 1] : plain[0];
      if (!guarded(name)) return undefined;
      // `branch -f main origin/main` only syncs main with its upstream.
      if (!renames && has(w, "-f", "--force") && isBaseBranch(name!.text, base) && plain[1] && !plain[1].dyn && isBaseUpstream(plain[1].text, names)) return undefined;
      return why(`makes or moves ${name!.text}`);
    }
    case "checkout":
    case "switch":
    case "worktree": {
      if (sub === "worktree" && plain[0]?.text !== "add") return undefined;
      if (has(w, "--ignore-other-worktrees") || (sub === "worktree" && has(w, "-f", "--force"))) {
        // A worktree added without a branch checks out the one named like its folder.
        const checksOutBase = (p: { text: string }) => isBaseBranch(p.text, base) || (sub === "worktree" && p.text.split("/").pop() === base);
        if (plain.some((p) => p.dyn || checksOutBase(p))) return why(`checks out ${base} a second time`);
      }
      const flags = ["-b", "-B", "-c", "-C", "--orphan", "--force-create"];
      const k = w.args.findIndex((a) => flags.includes(a));
      if (k < 0) return undefined;
      const name = { text: w.args[k + 1] ?? "", dyn: !!w.dynamic?.[k + 1] };
      if (!guarded(name)) return undefined;
      const start = w.args.slice(k + 2).find((a) => !a.startsWith("-"));
      const force = ["-B", "-C", "--force-create"].includes(w.args[k]!);
      // `checkout -B main origin/main` only syncs main with its upstream.
      if (force && isBaseBranch(name.text, base) && isBaseUpstream(start, names) && !w.dynamic?.[w.args.indexOf(start!)]) return undefined;
      return why(`makes or moves ${name.text}`);
    }
    case "tag":
      if (has(w, "-l", "--list", "-d", "--delete", "-v", "--verify") || plain.length === 0) return undefined;
      return guarded(plain[0]) ? why(`makes ${plain[0]!.text}, a name that stands in for ${remote}/${base} or ${base}`) : undefined;
    case "update-ref":
      if (has(w, "--stdin")) return why("reads the refs it writes from its input, which Orchid cannot see");
      return guarded(plain[0]) ? why(`writes ${plain[0]!.text}`) : undefined;
    case "symbolic-ref": {
      const deletes = has(w, "-d", "--delete");
      if (plain.length < 2 && !deletes) return undefined;
      if (guarded(plain[0])) return why(`points ${plain[0]!.text} elsewhere`);
      if (plain[0]?.text === "HEAD" && (plain[1]?.dyn || isBaseBranch(plain[1]?.text, base))) return why(`checks out ${base} a second time`);
      return undefined;
    }
    case "replace":
      if (has(w, "-l", "--list", "-d", "--delete") || (plain.length < 2 && !has(w, "--edit", "-e", "--graft", "-g", "--convert-graft-file"))) return undefined;
      return why("makes one commit stand in for another, so a fast-forward to the base could bring in other work");
    case "fast-import":
    case "replay":
      return why("writes refs Orchid cannot read first");
    case "fetch":
    case "pull":
      return fetchProblem(sub, w, plain, names);
    case "push":
      return pushProblem(w, plain, names, current);
    case "remote":
      return remoteProblem(w, plain, remote) ? why(`changes the remote ${remote} or adds one that writes its refs`) : undefined;
    default:
      return undefined;
  }
}

/** `git config` writing an upstream key (fails closed on a key Orchid cannot read). */
function configProblem(w: Words, plain: { text: string; dyn: boolean }[], base: string): boolean {
  const named = configWrites(w, plain);
  return named.some((p) => p.dyn || upstreamKey(p.text, base));
}

/** The keys (or sections) a `git config` call writes, none when it only reads. Values of flags such as `--type` are not keys. */
export function configWrites(w: Words, plain = positionals("config", w)): { text: string; dyn: boolean }[] {
  const SUBS = ["set", "unset", "get", "list", "edit", "rename-section", "remove-section"];
  const sub = plain[0] && SUBS.includes(plain[0].text) ? plain[0].text : undefined;
  const rest = sub ? plain.slice(1) : plain;
  // An editor can write any key.
  if (sub === "edit" || has(w, "-e", "--edit")) return [{ text: "(editor)", dyn: true }];
  if (sub === "get" || sub === "list" || has(w, "--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--get-color", "--get-colorbool")) return [];
  const sections = sub === "rename-section" || has(w, "--rename-section");
  const writes = sub !== undefined || sections || has(w, "--unset", "--unset-all", "--add", "--replace-all", "--remove-section") || rest.length >= 2;
  if (!writes) return [];
  return sections ? rest.slice(0, 2) : rest.slice(0, 1);
}

/** The refspecs of `fetch`/`pull`: positionals after the source, with `tag <name>` spelled out. */
function refspecs(specs: { text: string; dyn: boolean }[]): { text: string; dyn: boolean }[] {
  const out: { text: string; dyn: boolean }[] = [];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i]!;
    if (s.text === "tag" && specs[i + 1]) {
      const t = specs[++i]!;
      out.push({ text: `refs/tags/${t.text}:refs/tags/${t.text}`, dyn: t.dyn });
    } else out.push(s);
  }
  return out;
}

/** Fetching into main or its tracking ref (or a name shadowing them) from anywhere but main on the remote. */
function fetchProblem(sub: string, w: Words, plain: { text: string; dyn: boolean }[], names: BaseNames): string | undefined {
  const { base, remote } = names;
  if (has(w, "--stdin")) return `\`git ${sub} --stdin\` reads its refspecs from its input, which Orchid cannot see: it could move ${base} or what ${base} fast-forwards from.`;
  if (has(w, "--multiple", "--all")) return undefined;
  const source = plain[0];
  const specs = refspecs(plain.slice(1));
  const refmap = optionValue(w, undefined, "--refmap");
  if (refmap && refmap.text !== "") specs.push(refmap);
  for (const spec of specs) {
    if (spec.dyn) return `\`git ${sub}\` names a refspec Orchid cannot read (a variable or a substitution); it could write ${base} or ${remote}/${base}. Write it literally.`;
    const s = spec.text.replace(/^\+/, "");
    if (s.startsWith("^") || !s.includes(":")) continue;
    const src = s.slice(0, s.indexOf(":"));
    const dst = s.slice(s.indexOf(":") + 1);
    if (!dst || !writesGuardedRef(dst, names)) continue;
    // Main's own branch on the remote, into main's tracking ref or main, is a sync.
    const fromRemote = source !== undefined && !source.dyn && source.text === remote;
    const sync = fromRemote && (dst.includes("*") ? src === "refs/heads/*" && dst === `refs/remotes/${remote}/*` : isBaseBranch(src, base) && (dst === `refs/remotes/${remote}/${base}` || dst === `refs/heads/${base}` || dst === base));
    if (!sync) return `\`git ${sub} ${spec.text}\` writes ${dst}: only ${base} from ${remote} goes there, or ${base} would fast-forward onto other work. Fetch the branch under its own name (\`git fetch ${remote} <branch>\`).`;
  }
  return undefined;
}

/** A push that writes main or its tracking ref locally, or makes main track something else. */
function pushProblem(w: Words, plain: { text: string; dyn: boolean }[], names: BaseNames, current: () => string | undefined): string | undefined {
  const { base, remote } = names;
  const target = plain[0];
  const toRemote = target !== undefined && !target.dyn && target.text === remote;
  if (has(w, "--all", "--mirror", "--branches") && target && !toRemote) return `\`git push --all/--mirror\` to ${target.text} could write ${base} or ${remote}/${base} there. Push named branches.`;
  const specs = refspecs(plain.slice(1));
  const upstream = has(w, "-u", "--set-upstream");
  for (const spec of specs) {
    if (spec.dyn) return `\`git push\` names a refspec Orchid cannot read (a variable or a substitution); it could write ${base} or ${remote}/${base}. Write it literally.`;
    const s = spec.text.replace(/^\+/, "");
    if (s.startsWith("^")) continue;
    const colon = s.indexOf(":");
    const src = colon < 0 ? s : s.slice(0, colon);
    const dst = colon < 0 ? s : s.slice(colon + 1);
    // Pushing main to the remote's main is the landing hook's business (and the forge's).
    const landing = toRemote && isBaseBranch(dst, base);
    if (dst && !landing && dst !== "HEAD" && dst !== "@" && writesGuardedRef(dst, names)) return `\`git push ${spec.text}\` writes ${dst}, a ref ${base}'s fast-forward reads. Push the branch under its own name.`;
    if (upstream && src) {
      const branch = src === "HEAD" || src === "@" ? current() : src;
      if (isBaseBranch(branch, base) && !(toRemote && (isBaseBranch(dst, base) || dst === "HEAD" || dst === "@"))) return `\`git push -u ${spec.text}\` would make ${base} track another branch. Only the owner changes what ${base} fast-forwards from.`;
    }
  }
  if (upstream && specs.length === 0 && target && !toRemote && current() === base) return `\`git push -u ${target.text}\` would make ${base} track another place. Only the owner changes what ${base} fast-forwards from.`;
  return undefined;
}

/** `git remote` changing the remote itself, or adding one whose fetch writes outside its own refs/remotes/<name>/. */
function remoteProblem(w: Words, plain: { text: string; dyn: boolean }[], remote: string): boolean {
  const action = plain[0]?.text;
  const names = plain.slice(1);
  const isRemote = (p: { text: string; dyn: boolean } | undefined) => !!p && (p.dyn || p.text === remote || p.text.startsWith(`${remote}/`));
  switch (action) {
    case "add":
      return has(w, "--mirror") || isRemote(names[0]);
    case "rename":
      return isRemote(names[0]) || isRemote(names[1]);
    case "remove":
    case "rm":
    case "set-url":
    case "set-branches":
      return isRemote(names[0]);
    default:
      return false;
  }
}

/** The branch checked out in `dir` (undefined when detached), or the base when git cannot say. */
export function checkedOut(dir: string | undefined, base: string): string | undefined {
  if (!dir) return base;
  try {
    const out = execGit(["-C", dir, "symbolic-ref", "-q", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out.replace(/^refs\/heads\//, "");
  } catch (e) {
    // Exit 1: HEAD is detached. Anything else: not a repository Orchid can read.
    return (e as { status?: number }).status === 1 ? undefined : base;
  }
}

/** What `<remote>/<base>` names in `dir`: refs/remotes/<remote>/<base> unless a shadowing ref stands in front of it. */
export function shortUpstreamResolves(dir: string, names: BaseNames): boolean {
  try {
    const full = execGit(["-C", dir, "rev-parse", "--symbolic-full-name", `${names.remote}/${names.base}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    // Empty output: the name is ambiguous, so a ref of that name stands in front of it.
    return full === `refs/remotes/${names.remote}/${names.base}`;
  } catch {
    // It names nothing: a merge of it would fail.
    return true;
  }
}
