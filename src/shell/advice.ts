import { globUnescape, LIT, textSource } from "./glob.js";
import { namesTmpdir, type LineTargets } from "./write-target.js";

/**
 * A refusal of a write Orchid can't place names every unknown part of the line, each with a short fixed
 * instruction (#648, the owner's decision after cut review 3). It never rewrites the command: a rewritten
 * line can do another job (empty a file, drop a command the rest needs). Each instruction's example runs
 * in every mode that shows it (test/authority/refusal-advice.test.ts); an instruction is a direction for
 * that cause, not a promise that the whole line then runs.
 */
export const INSTRUCTIONS = {
  /** An expansion in the target; `tmp` where the mode lets a worker write `"$TMPDIR/..."`. */
  nameOut: { say: 'write the name out, under "$TMPDIR/" or in your worktree', examples: ['printf x > "$TMPDIR/u.txt"', "printf x > sub/u.txt"] },
  nameOutHere: { say: "write the name out, in your worktree", examples: ["printf x > sub/u.txt"] },
  noDotDot: { say: "name the file without `..`", examples: ["printf x > sub/u.txt"] },
  joinCd: { say: "join the cd to the write with &&", examples: ["cd sub && printf x > u.txt"] },
  cdOut: { say: "write the cd's folder out", examples: ["cd sub && printf x > u.txt"] },
  fromTop: { say: "name the file from your worktree's top", examples: ["printf x > sub/u.txt"] },
  ownCommand: {
    say: "run it as its own command, and the write as another (what it changes may not carry over to the write)",
    examples: ['export PATH="$PWD/bin:$PATH"', 'printf x > "$TMPDIR/u.txt"'],
  },
  intoWorktree: { say: "write into your worktree instead", examples: ["mv x.py sub/x.py"] },
  noLink: { say: "name a place in your temp folder that no link leads out of", examples: ['printf x > "$TMPDIR/u.txt"'] },
} as const;

export interface Refused {
  /** The word Orchid can't place. */
  target?: { text: string; source?: string };
  /** The command that writes it, as lineTargets shows a command (its words joined): a cause that is this command isn't moved out. */
  writer?: string;
  line?: LineTargets;
  /** Whether Orchid knows the folder the shell is in at the write, and the last cd before it. */
  dirKnown?: boolean;
  cd?: { shown: string; folder?: { text: string; source: string } };
  /** Whether this mode lets a worker write `"$TMPDIR/..."` (restricted mode doesn't). */
  tmpOk?: boolean;
}

/** Each part of a word bash works out when the line runs, as written; a head `$TMPDIR` the line trusts is not one. */
function expansions(source: string, skipHead: boolean): string[] {
  const out: string[] = [];
  const re = /\$\{[^}]*\}|\$\([^)]*\)?|\$\w+|\$.|`[^`]*`?|[*?[{]/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if ((m.index > 0 && source[m.index - 1] === LIT) || (m.index === 0 && skipHead)) continue;
    out.push(m[0]);
  }
  return [...new Set(out)];
}

/** Every unknown part of the line, each with its instruction, as one sentence starting with a space; "" for none. */
export function namedCauses(r: Refused): string {
  const parts: string[] = [];
  const nameOut = r.tmpOk === false ? INSTRUCTIONS.nameOutHere.say : INSTRUCTIONS.nameOut.say;
  if (r.target) {
    const source = r.target.source ?? textSource(r.target.text);
    const shown = `\`${r.target.text}\``;
    // A head `$TMPDIR` is named below by what stops Orchid trusting it, where a line was read.
    for (const x of expansions(source, r.line !== undefined && namesTmpdir(r.target))) parts.push(`\`${x}\` in ${shown} is known only when the line runs: ${nameOut}`);
    if (globUnescape(source).split("/").includes("..")) parts.push(`\`..\` in ${shown} may lead out of the folder it starts in: ${INSTRUCTIONS.noDotDot.say}`);
  }
  // The shell's folder matters only to a relative name.
  const relative = !r.target || !(namesTmpdir(r.target) || /^[/~]/.test(globUnescape(r.target.source ?? textSource(r.target.text))));
  if (r.dirKnown === false && relative) {
    const folder = r.cd?.folder;
    const xs = folder ? expansions(folder.source, r.line !== undefined && namesTmpdir(folder)) : [];
    for (const x of xs) parts.push(`\`${x}\` in \`${r.cd!.shown}\` is known only when the line runs: ${INSTRUCTIONS.cdOut.say}`);
    if (r.cd && !xs.length) parts.push(`\`${r.cd.shown}\` before it may fail, and the shell then stays where it was: ${INSTRUCTIONS.joinCd.say}`);
    if (!r.cd) parts.push(`Orchid can't tell which folder the shell is in here: ${INSTRUCTIONS.fromTop.say}`);
  }
  // Every command that stops Orchid trusting `$TMPDIR`, where the write depends on it.
  if (r.target && (namesTmpdir(r.target) || r.dirKnown === false))
    for (const d of r.line?.distrusts ?? []) {
      const what = d.command ? `\`${d.command.slice(0, 60)}\` ${d.why}` : d.why;
      parts.push(`${what}, so Orchid can't trust \`$TMPDIR\` on this line: ${d.command && d.command === r.writer ? INSTRUCTIONS.intoWorktree.say : INSTRUCTIONS.ownCommand.say}`);
    }
  if (!parts.length && r.target && namesTmpdir(r.target)) parts.push(`\`${r.target.text}\` may lead out of your temp folder through a link: ${INSTRUCTIONS.noLink.say}`);
  return parts.length ? ` Orchid can't place it. ${parts.map((p) => p[0]!.toUpperCase() + p.slice(1)).join(". ")}.` : "";
}
