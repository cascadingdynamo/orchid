import { commandName } from "./command-name.js";
import { globUnescape, LIT, textSource } from "./glob.js";
import { parseShell, type Item, type List, type Word } from "./shell.js";
import { namesTmpdir, type LineTargets } from "./write-target.js";

/**
 * Advice that is checked before it is shown (#648 cut review 2, controller's decision): a refusal of a
 * write Orchid can't place builds the lines its advice would mean, the whole line kept, runs each through
 * the same checker in the same mode (`check`), and shows only those that pass. So "a refusal never rejects
 * its own advice" holds by construction (test/authority/refusal-advice.test.ts checks it). Where none
 * passes, it names every unknown part of the line, and offers a script in the temp folder if that passes.
 *
 * Cost: one `check` (a full permission decision, a few ms) per candidate, at most MAX_FORMS + 1 per
 * refusal, and only on a refusal. The checker that `check` runs gives no advice of its own (the caller
 * passes none to it), so it never recurses.
 */
export type Check = (line: string) => boolean;

export interface Refused {
  /** The whole refused line. */
  command: string;
  /** The word Orchid can't place, or won't allow. */
  target?: { text: string; source?: string };
  /** The words of the command that writes it, when it is a program's word (mv's sources become a copy). */
  writer?: readonly string[];
  line?: LineTargets;
  /** Whether Orchid knows the folder the shell is in at the write; `cd`: the last cd before it, as written. */
  dirKnown?: boolean;
  cd?: string;
}

const MAX_FORMS = 8;
const SCRIPT = 'bash "$TMPDIR/run.sh"';

/** One command or group of the parsed line with where it is written; `words`: a command's words (empty for a group). */
interface Span {
  s: number;
  e: number;
  words: Word[];
}

/** The spans of an item: its own words and redirects, and those of a group's body. */
function itemSpan(item: Item): Span | undefined {
  const all: Word[] = [];
  const collect = (it: Item) => {
    if (it.kind === "command") all.push(...it.words, ...it.redirects.map((r) => r.target));
    else if (it.kind === "subshell" || it.kind === "brace") {
      for (const p of it.body.pipelines) for (const i of p.items) collect(i);
      all.push(...it.redirects.map((r) => r.target));
    }
  };
  collect(item);
  const at = all.map((w) => w.at).filter((a): a is [number, number] => a !== undefined);
  if (!at.length) return undefined;
  return { s: Math.min(...at.map((a) => a[0])), e: Math.max(...at.map((a) => a[1])), words: item.kind === "command" ? item.words : [] };
}

/** Every list of the line (the line's own, and each group's body), as the spans of its pipelines in order. */
function lists(list: List, out: Span[][] = []): Span[][] {
  const spans: Span[] = [];
  for (const p of list.pipelines) {
    const items = p.items.map(itemSpan);
    if (items.some((i) => i === undefined)) return out;
    spans.push({ s: Math.min(...items.map((i) => i!.s)), e: Math.max(...items.map((i) => i!.e)), words: p.items.length === 1 ? items[0]!.words : [] });
    for (const i of p.items) if (i.kind === "subshell" || i.kind === "brace") lists(i.body, out);
  }
  out.push(spans);
  return out;
}

/** Every word written in the line itself (not in a substitution or a heredoc body), with its place. */
function words(list: List, out: Word[] = []): Word[] {
  for (const p of list.pipelines)
    for (const it of p.items) {
      if (it.kind === "command") out.push(...it.words, ...it.redirects.map((r) => r.target));
      else if (it.kind === "subshell" || it.kind === "brace") {
        words(it.body, out);
        out.push(...it.redirects.map((r) => r.target));
      }
    }
  return out.filter((w) => w.at !== undefined);
}

const splice = (s: string, at: [number, number], put: string) => s.slice(0, at[0]) + put + s.slice(at[1]);

/** A file name for a form, from the target's last part: its plain letters, or `out.txt`. */
function baseName(text: string): string {
  const last = text.split("/").filter(Boolean).at(-1) ?? "";
  // A part bash works out names nothing to keep.
  const plain = /[$`*?[{]/.test(last) ? "" : last.replace(/[^\w.-]/g, "");
  return plain && !/^\.+$/.test(plain) ? plain : "out.txt";
}

/** Each part of a word bash works out when the line runs, as written; a head `$TMPDIR` the line trusts is not one. */
function expansions(source: string, skipHead: boolean): string[] {
  const out: string[] = [];
  const re = /\$\{[^}]*\}|\$\([^)]*\)?|\$\w+|\$.|`[^`]*`?|[*?[{]/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (m.index > 0 && source[m.index - 1] === LIT) continue;
    if (m.index === 0 && skipHead) continue;
    out.push(m[0]);
  }
  return [...new Set(out)];
}

/** Every part of the line that keeps Orchid from placing the write, in plain words. */
export function unknownParts(r: Refused): string[] {
  const parts: string[] = [];
  const known = r.line?.tmpdirKnown ?? false;
  if (r.target) {
    const source = r.target.source ?? textSource(r.target.text);
    const shown = `\`${r.target.text}\``;
    for (const x of expansions(source, known && namesTmpdir(r.target))) parts.push(`\`${x}\` in ${shown} is known only when the line runs`);
    if (globUnescape(source).split("/").includes("..")) parts.push(`\`..\` in ${shown} may lead out of the folder it starts in`);
  }
  if (r.dirKnown === false) parts.push(r.cd ? `\`${r.cd}\` before it may fail, or go where Orchid can't tell` : "Orchid can't tell which folder the shell is in here");
  if (r.target && (namesTmpdir(r.target) || r.dirKnown === false)) for (const d of r.line?.distrusts ?? []) parts.push(`${d.command ? `\`${d.command.slice(0, 60)}\` ` : ""}${d.why}, so Orchid can't trust \`$TMPDIR\` on this line`);
  if (!parts.length && r.target && namesTmpdir(r.target)) parts.push(`\`${r.target.text}\` may lead out of your temp folder through a link`);
  return parts;
}

/** The lines the advice may mean, the whole line kept but for the change each names. */
function candidates(r: Refused): string[] {
  // A line that doesn't parse has no words to rewrite: no forms (its refusal says why already).
  const parsed = parseShell(r.command);
  const list = parsed.ok ? parsed.script.list : undefined;
  if (list === undefined) return [];
  const out: string[] = [];
  const all = words(list);
  // The target, written as a name in the temp folder or from the worktree.
  const same = r.target ? all.filter((w) => w.text === r.target!.text) : [];
  const hit = same.filter((w) => w.source === r.target!.source).at(-1) ?? same.at(-1);
  if (r.target) {
    if (hit?.at) {
      const name = baseName(r.target.text);
      out.push(splice(r.command, hit.at, `"$TMPDIR/${name}"`), splice(r.command, hit.at, `"${name}"`));
    }
  }
  const spans = lists(list);
  // Each `;` or line break between commands joined with && (a cd that may fail then stops the line).
  let joined = r.command;
  for (const l of spans)
    for (let i = l.length - 2; i >= 0; i--) {
      const gap = joined.slice(l[i]!.e, l[i + 1]!.s);
      if (/^\s*;?\s*$/.test(gap) && gap.trim() !== "&&") joined = splice(joined, [l[i]!.e, l[i + 1]!.s], " && ");
    }
  out.push(joined);
  // Each command that stops Orchid trusting `$TMPDIR` left out, then all of them.
  const drops: [number, number][] = [];
  for (const d of r.line?.distrusts ?? []) {
    for (const l of spans)
      for (const [i, sp] of l.entries()) {
        const text = sp.words.map((w) => w.text).join(" ");
        // Never the command that writes: the advice keeps what the line is for.
        const writes = (hit?.at !== undefined && hit.at[0] >= sp.s && hit.at[1] <= sp.e) || (r.writer !== undefined && text === r.writer.join(" "));
        if (d.command && text === d.command && l.length > 1 && !writes) drops.push(i + 1 < l.length ? [sp.s, l[i + 1]!.s] : [l[i - 1]!.e, sp.e]);
        // A prefix (`PATH=./bin vitest`) is one word of its command.
        const prefix = sp.words.find((w) => w.text === d.command && /^\w+=/.test(w.text));
        if (prefix?.at && sp.words.length > 1) drops.push([prefix.at[0], sp.words[sp.words.indexOf(prefix) + 1]!.at?.[0] ?? prefix.at[1]]);
      }
  }
  const unique = [...new Map(drops.map((d) => [d.join(), d])).values()].sort((a, b) => b[0] - a[0]);
  for (const d of unique) out.push(splice(r.command, d, ""));
  if (unique.length > 1 && unique.every((d, i) => i === 0 || d[1] <= unique[i - 1]![0])) out.push(unique.reduce((s, d) => splice(s, d, ""), r.command));
  // A move written as a copy, then a delete of what it copied (a move may carry a link Orchid can't follow).
  if (r.writer && commandName(r.writer[0] ?? "") === "mv")
    for (const l of spans)
      for (const sp of l) {
        const ws = sp.words;
        if (ws.length !== 3 || ws.map((w) => w.text).join("\0") !== r.writer.join("\0") || ws.some((w) => w.text.startsWith("-") || !w.at)) continue;
        const raw = (w: Word) => r.command.slice(w.at![0], w.at![1]);
        out.push(splice(r.command, [sp.s, sp.e], `cp ${raw(ws[1]!)} ${raw(ws[2]!)} && rm -f ${raw(ws[1]!)}`));
      }
  return [...new Set(out)].filter((c) => c !== r.command).slice(0, MAX_FORMS);
}

/**
 * The advice for a refused write: what in the line Orchid can't place (`parts`, none for a known target
 * it won't allow), then the forms `check` lets run. Without `check` (a caller with no checker to ask),
 * only the parts. The text starts with a space.
 */
export function checkedAdvice(r: Refused, check: Check | undefined, parts = unknownParts(r)): string {
  const said = parts.length ? ` Orchid can't place it: ${parts.join("; ")}.` : "";
  if (!check) return said;
  const runs = candidates(r).filter(check).slice(0, 3);
  if (runs.length) return `${said} This runs: ${runs.map((c) => `\`${c}\``).join(", or ")}.`;
  if (check(SCRIPT)) return `${said} Write the commands to a script under \`$TMPDIR\` with the Write tool, then this runs: \`${SCRIPT}\`.`;
  return said;
}
