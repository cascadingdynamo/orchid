/**
 * A small early refusal for the two routes #89 reported, in the main checkout: pointing main's
 * upstream or a remote somewhere else, so a later bare `git pull` fast-forwards main onto another
 * branch's work. The orchestrator's pull there must also name the remote and the base
 * (src/authority/bash.ts). This is not the boundary: where main may be is decided by the forge
 * before Orchid uses main (src/authority/real-base.ts). Per #103 rule 3 it is not extended per
 * bypass.
 */

/**
 * Config keys that decide what a pull or fetch reads: a branch's upstream, a remote's URL and
 * fetch mapping, and URL rewrites. Matched without case.
 */
export function upstreamKey(key: string): boolean {
  const k = key.toLowerCase();
  // `s`: a subsection may hold a CR or LF, which git keeps in the key (#317, class 5).
  return /^branch\..+\.(merge|remote|pushremote)$/s.test(k) || /^remote\..+\.(url|pushurl|fetch)$/s.test(k) || /^url\..+\.(insteadof|pushinsteadof)$/s.test(k);
}

/** `git config` options that take the next word as their value (so it is not a key). */
const CONFIG_VALUE = new Set(["--type", "--default", "--comment", "--value", "-f", "--file", "--blob"]);
const has = (args: string[], ...flags: string[]) => args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));

/** The keys a `git config` call writes, none when it only reads. Values of flags such as `--type` are not keys. */
export function configWrites(args: string[]): string[] {
  const plain: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("-") && a.length > 1) {
      if (CONFIG_VALUE.has(a)) i++;
      continue;
    }
    plain.push(a);
  }
  const sub = ["set", "unset", "get", "list", "edit"].includes(plain[0] ?? "") ? plain[0] : undefined;
  const rest = sub ? plain.slice(1) : plain;
  if (sub === "get" || sub === "list" || has(args, "--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list", "--get-color", "--get-colorbool")) return [];
  const writes = sub !== undefined || has(args, "--unset", "--unset-all", "--add", "--replace-all") || rest.length >= 2;
  return writes ? rest.slice(0, 1) : [];
}

/** Why git subcommand `sub` with `args`, run in the main checkout, changes what a pull there follows; or undefined. */
export function upstreamWriteProblem(sub: string, args: string[], base: string): string | undefined {
  const why = `changes what \`git pull\` follows in the main checkout, so it could fast-forward ${base} onto other work (#89). Only the owner changes that.`;
  if (sub === "branch" && has(args, "-u", "--set-upstream-to", "--unset-upstream")) return `\`git branch\` setting an upstream ${why}`;
  const key = sub === "config" ? configWrites(args).find(upstreamKey) : undefined;
  if (key) return `\`git config ${key}\` ${why}`;
  return undefined;
}
