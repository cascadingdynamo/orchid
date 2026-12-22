import { tryReal, within } from "../authority/real-path.js";
import { globUnescape, LIT, textSource } from "./glob.js";
import { inSessionTmp, namesTmpdir, type Distrust, type LineTargets } from "./write-target.js";

/**
 * A refusal of a write Orchid can't place names every unknown part of that write (the sandboxed checks
 * report the first refused write on a line, restricted mode every one), each with a short fixed
 * instruction (#648, the owner's decision after cut review 3). It never rewrites the command: a rewritten
 * line can do another job (empty a file, drop a command the rest needs). Each instruction's example, and
 * the instruction followed on the lines it is given for, runs in every mode that shows it
 * (test/authority/refusal-advice.test.ts). `PLACE` in an example stands for the worktree's full path.
 */
export const INSTRUCTIONS = {
  nameOut: { say: 'write the name out, under "$TMPDIR/" or in your worktree', examples: ['printf x > "$TMPDIR/u.txt"', "printf x > sub/u.txt"] },
  nameOutHere: { say: "write the name out, in your worktree", examples: ["printf x > sub/u.txt"] },
  quotedDollar: { say: 'write "$TMPDIR/…" in double quotes for your temp folder', examples: ['printf x > "$TMPDIR/u.txt"'] },
  /** Restricted mode, which refuses "$TMPDIR/…": the cd's folder doesn't count. */
  notThroughCdHere: { say: "name the file by its full path in your worktree, not through the cd", examples: ["printf x > PLACE/u.txt"] },
  noDotDot: { say: "name the file without `..`", examples: ["printf x > sub/u.txt"] },
  joinCd: { say: "join the cd to the write with &&", examples: ["cd sub && printf x > u.txt"] },
  cdOut: { say: "write the cd's folder out", examples: ["cd sub && printf x > u.txt"] },
  /** After a cd whose folder isn't a literal path inside the worktree: a place that doesn't depend on it. */
  notThroughCd: { say: 'name the file by its full path in your worktree, or as "$TMPDIR/<name>", not through the cd', examples: ["printf x > PLACE/u.txt", 'printf x > "$TMPDIR/u.txt"'] },
  fullPath: { say: "give the file's full path in your worktree, or drop the redirect and read the output", examples: ["printf x > PLACE/u.txt", "printf x"] },
  keepState: {
    say: "a separate command wouldn't keep what it sets, so drop the redirect and read the output, or write the file into your worktree by its full path",
    examples: ["source x.sh && npm test", "PATH=./node_modules/.bin:$PATH npm test > PLACE/vt.log"],
  },
  /** The same two for a tee into the file: tee over a file already in the worktree is refused, so a new one. */
  fullPathTee: { say: "tee into a new file by its full path in your worktree, or drop the tee and read the output", examples: ["printf x | tee PLACE/u.txt", "printf x"] },
  keepStateTee: {
    say: "a separate command wouldn't keep what it sets, so drop the tee and read the output, or tee into a new file by its full path in your worktree",
    examples: ["source x.sh && npm test", "PATH=./node_modules/.bin:$PATH npm test | tee PLACE/vt.log"],
  },
  ownCommand: { say: "run it as its own command first, then the write", examples: ["mv README.md R.md", 'printf x > "$TMPDIR/u.txt"'] },
  /** A write that isn't a redirect (rm, cp, mv) after what sets state: it needs none of that state. */
  alone: { say: "run the command that writes as its own command, apart from the rest of the line", examples: ["rm -f u.txt", 'cp a.ts "$TMPDIR/u.txt"'] },
  copyOut: { say: "copy it with cp, then delete the temp file with rm", examples: ['cp "$TMPDIR/p.py" sub/p.py && rm -f "$TMPDIR/p.py"'] },
  noLinkMade: { say: "copy the file instead of making a link (a plain cp)", examples: ['cp a.ts "$TMPDIR/w6"'] },
  intoWorktree: { say: "write into your worktree instead, as a command of its own", examples: ["mv x.py sub/x.py"] },
  /** An mv into the temp folder: the same job without moving a link there. */
  copyIn: { say: "copy it into the temp folder with cp, then delete the original with rm", examples: ['cp README.md "$TMPDIR/R.md" && rm -f README.md'] },
  plainParts: { say: "write that part as plain commands", examples: ['printf x > "$TMPDIR/u.txt"'] },
  noLink: { say: "name a place in your temp folder that no link leads out of", examples: ['printf x > "$TMPDIR/u.txt"'] },
} as const;

export interface Refused {
  /** The word Orchid can't place. */
  target?: { text: string; source?: string };
  /** The command that writes it, as lineTargets shows a command (its words joined). */
  writer?: string;
  line?: LineTargets;
  /** Whether Orchid knows the folder the shell is in at the write, and the last cd before it. */
  dirKnown?: boolean;
  cd?: { shown: string; folder?: { text: string; source: string }; to?: string };
  /** Whether this mode lets a worker write `"$TMPDIR/..."` (restricted mode doesn't). */
  tmpOk?: boolean;
  /** The worktree: a write is joined to a cd only where the cd leads inside it. */
  worktree?: string;
  /** The write is a redirect (`> f`): only then can it be dropped and the output read. */
  redirect?: boolean;
  /** The write is a tee into the file: it too can be dropped and the output read. */
  tee?: boolean;
}

/** The most causes a refusal lists under one instruction; the rest are counted. */
const MAX_CAUSES = 5;
const UNTRUSTED = ", so Orchid can't trust `$TMPDIR` on this line";
const cut = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

/** A word as written, near enough: its quoted (marked) runs in single quotes, so a quote that matters shows. */
function asWritten(source: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const marked = source[i] === LIT;
    const c = marked ? source[++i]! : source[i]!;
    if (marked !== quoted) out += "'";
    quoted = marked;
    out += marked && c === "'" ? "'\\''" : c;
  }
  return quoted ? `${out}'` : out;
}

/** Each part of a word bash works out when the line runs, as written; a head `$TMPDIR` is named by what stops Orchid trusting it. */
function expansions(source: string, skipHead: boolean): string[] {
  const out: string[] = [];
  // A tilde Orchid didn't mark a letter: `~+`, `~-`, a name, or a `~` after an assignment's `=` or `:`.
  const tilde = /^~[+-]?/.exec(source) ?? /(?<=^[A-Za-z_]\w*=(?:[^=]*:)?)~/.exec(source);
  if (tilde) out.push(tilde[0]);
  const re = /\$\{[^}]*\}|\$\([^)]*\)?|\$\w+|\$.|`[^`]*`?|[*?[{]/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if ((m.index > 0 && source[m.index - 1] === LIT) || (m.index === 0 && skipHead)) continue;
    out.push(m[0]);
  }
  return [...new Set(out)];
}

/** The instruction for a command that stops Orchid trusting `$TMPDIR`; `self`: it is the command that writes. */
function forDistrust(d: Distrust, self: boolean, r: Refused): string {
  if (d.say) return d.say;
  if (d.kind === "fromTmp") return INSTRUCTIONS.copyOut.say;
  if (d.kind === "link") return INSTRUCTIONS.noLinkMade.say;
  if (d.kind === "state") return r.redirect ? INSTRUCTIONS.keepState.say : r.tee ? INSTRUCTIONS.keepStateTee.say : INSTRUCTIONS.alone.say;
  if (d.kind === "unread") return INSTRUCTIONS.plainParts.say;
  // A move into the temp folder can't be trusted even alone: a copy and a delete do its job.
  if (d.kind === "intoTmp") return INSTRUCTIONS.copyIn.say;
  return self ? INSTRUCTIONS.intoWorktree.say : INSTRUCTIONS.ownCommand.say;
}

/** Every unknown part of the refused write, each with its instruction, as sentences starting with a space; "" for none. */
export function namedCauses(r: Refused): string {
  // Each cause with its instruction; causes that share an instruction are listed together, and it is said once.
  const parts: string[] = [];
  // Writing an alias out as "$TMPDIR/..." doesn't help if the line itself changes the folder.
  const blocked = r.line?.distrusts.some((d) => d.kind !== "path" || d.command !== r.writer);
  const tmpOk = r.tmpOk !== false && !blocked;
  const nameOut = tmpOk ? INSTRUCTIONS.nameOut.say : INSTRUCTIONS.nameOutHere.say;
  const source = r.target ? (r.target.source ?? textSource(r.target.text)) : "";
  const shown = r.target ? `\`${cut(r.target.source && /[$`~*?[{]/.test(globUnescape(source)) ? asWritten(source) : r.target.text)}\`` : "";
  const inTmp = (word: { text: string; source?: string }) => namesTmpdir(word) || (r.line !== undefined && inSessionTmp(word, r.line));
  const xs = r.target ? expansions(source, r.line !== undefined && inTmp(r.target)) : [];
  for (const x of xs) parts.push(`\`${x}\` in ${shown} is known only when the line runs: ${nameOut}`);
  if (r.target) {
    if (source.includes(`${LIT}$`)) {
      // The part of the name the quoted `$` is in: a plain name there, not a variable.
      const parts_ = source.split("/");
      const at = parts_.findIndex((c) => c.includes(`${LIT}$`));
      const name = globUnescape(parts_[at]!);
      parts.push(`the \`$\` in ${shown} is quoted, so \`${name}\` is a plain name here: ${at === 0 && name === "$TMPDIR" && tmpOk ? INSTRUCTIONS.quotedDollar.say : nameOut}`);
    }
    if (globUnescape(source).split("/").includes("..")) parts.push(`\`..\` in ${shown} may lead out of the folder it starts in: ${INSTRUCTIONS.noDotDot.say}`);
  }
  // The shell's folder matters only to a relative name.
  const relative = !r.target || !(namesTmpdir(r.target) || /^[/~]/.test(globUnescape(source)));
  if (r.dirKnown === false && relative) {
    const folder = r.cd?.folder;
    const cdXs = folder ? expansions(folder.source, r.line !== undefined && namesTmpdir(folder)) : [];
    // Joined with &&, a cd leads where its folder does: only a literal folder inside the worktree is safe to write through (#675).
    const inside = r.cd?.to !== undefined && r.worktree !== undefined && within(tryReal(r.cd.to) ?? r.cd.to, tryReal(r.worktree) ?? r.worktree);
    const notThrough = tmpOk ? INSTRUCTIONS.notThroughCd.say : INSTRUCTIONS.notThroughCdHere.say;
    for (const x of cdXs) parts.push(`\`${x}\` in \`${r.cd!.shown}\` is known only when the line runs: ${inTmp(folder!) ? notThrough : INSTRUCTIONS.cdOut.say}`);
    if (r.cd && !cdXs.length) parts.push(`\`${r.cd.shown}\` before it may fail, and the shell then stays where it was: ${inside ? INSTRUCTIONS.joinCd.say : notThrough}`);
    if (!r.cd) parts.push(`Orchid can't tell which folder the shell is in here: ${r.redirect ? INSTRUCTIONS.fullPath.say : r.tee ? INSTRUCTIONS.fullPathTee.say : INSTRUCTIONS.alone.say}`);
  }
  // Every command that stops Orchid trusting `$TMPDIR`, where the write depends on it; the writer itself
  // only where nothing in its target is unknown already (writing the name out is then enough).
  if (r.target && (namesTmpdir(r.target) || r.dirKnown === false || (xs.length && blocked && (r.redirect || r.tee))))
    for (const d of r.line?.distrusts ?? []) {
      const self = d.command !== "" && d.command === r.writer;
      if (self && xs.length) continue;
      const what = d.command ? `\`${cut(d.command)}\` ${d.why}` : d.why;
      parts.push(`${what}${UNTRUSTED}: ${forDistrust(d, self, r)}`);
    }
  if (!parts.length && r.target && inTmp(r.target)) parts.push(`${shown} may lead out of your temp folder through a link: ${INSTRUCTIONS.noLink.say}`);
  if (!parts.length) return "";
  // Grouped by instruction first, so every instruction that fits is shown; the causes under each are capped.
  const bySay = new Map<string, string[]>();
  for (const p of parts) {
    const at = p.lastIndexOf(": ");
    const [cause, say] = [p.slice(0, at), p.slice(at + 2)];
    bySay.set(say, [...(bySay.get(say) ?? []), cause]);
  }
  const once = (causes: string[]) => causes.map((c, i) => (i < causes.length - 1 && c.endsWith(UNTRUSTED) && causes[i + 1]!.endsWith(UNTRUSTED) ? c.slice(0, -UNTRUSTED.length) : c));
  const listed = [...bySay].map(([say, causes]) => {
    const more = causes.length > MAX_CAUSES ? `, and ${causes.length - MAX_CAUSES} more like them` : "";
    const text = `${once(causes.slice(0, MAX_CAUSES)).join("; ")}${more}: ${say}`;
    return text[0]!.toUpperCase() + text.slice(1);
  });
  return ` ${listed.join(". ")}.`;
}
