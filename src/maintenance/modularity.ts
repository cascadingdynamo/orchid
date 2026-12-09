import { trackedFiles } from "../git/gate-read.js";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { DocArea } from "../docs/docs.js";
import { ownsPath } from "../streams/next.js";
import { branchChanges, CODE_FILE, commentText, TEST_FILE, unreadableFinding, type FileChange } from "./diff.js";
import { importSpecifiers, resolveImport } from "./imports.js";
import { GENERATED_OUTPUT } from "./health-config.js";
import { LINE_BREAK, readText } from "../text/lines.js";

const generated = (file: string) => ownsPath([...GENERATED_OUTPUT], file);

/**
 * Modularity checks (Marc, 2026-12-05: build so the next change is easier). On what a branch
 * adds, at the done gate:
 *
 * - duplicated logic: a run of added lines that already exists elsewhere; a third copy of a
 *   pattern says to consider extracting it (a reason is enough if the copies may diverge);
 * - cross-area internal imports: code in one area importing another area's internals when that
 *   area has a public entry (an index file);
 * - new interfaces with methods (extension points) need a short decision note.
 */

export interface ModularityFinding {
  kind: "duplicate" | "third-copy" | "cross-area" | "interface" | "unreadable";
  file: string;
  line: number;
  message: string;
  fix: string;
  spot: string;
}

const normal = (l: string) => l.trim().replace(/\s+/g, " ");
/** Lines too common to mean anything when repeated. */
const trivial = (l: string, file: string) => {
  const t = normal(l);
  return !t || t.length < 4 || /^[{}()[\];,]+$/.test(t) || /^(import|from|export \{|\} from|#include|using|package)\b/.test(t) || commentText(l, file) !== undefined || /^(return;?|break;?|continue;?|else \{?|\} else \{|try \{|\} catch.*\{|\};?)$/.test(t);
};

function meaningful(text: string[], file: string): { line: number; text: string }[] {
  return text.map((t, i) => ({ line: i + 1, text: normal(t) })).filter((x, i) => !trivial(text[i]!, file));
}

/** The code files git tracks, tests and build output aside: the files a copy or an entry point is looked for in. */
const trackedCode = (tracked: string[]) => tracked.filter((f) => CODE_FILE.test(f) && !TEST_FILE.test(f) && !generated(f)).slice(0, 5000);

/**
 * Windows of `size` meaningful lines that the branch added and that appear elsewhere. A window
 * the same file already had at the merge base is not new duplication (a re-indented or moved
 * block shows up as added lines), so only copies the branch makes are flagged.
 */
export function duplicates(cwd: string, changes: FileChange[], size: number, tracked: string[]): ModularityFinding[] {
  const index = new Map<string, { file: string; line: number }[]>();
  for (const file of trackedCode(tracked)) {
    const full = path.join(cwd, file);
    if (!existsSync(full) || statSync(full).size > 400_000) continue;
    const m = meaningful(readText(full).split(LINE_BREAK), file);
    for (let i = 0; i + size <= m.length; i++) {
      const key = m.slice(i, i + size).map((x) => x.text).join("\n");
      const list = index.get(key) ?? [];
      list.push({ file, line: m[i]!.line });
      index.set(key, list);
    }
  }
  const out: ModularityFinding[] = [];
  for (const c of changes) {
    if (TEST_FILE.test(c.file) || generated(c.file)) continue;
    const m = meaningful(c.text, c.file);
    const had = new Set<string>();
    if (c.before) {
      const b = meaningful(c.before, c.file);
      for (let i = 0; i + size <= b.length; i++) had.add(b.slice(i, i + size).map((x) => x.text).join("\n"));
    }
    let skipUntil = 0;
    for (let i = 0; i + size <= m.length; i++) {
      const win = m.slice(i, i + size);
      if (win[0]!.line < skipUntil || !win.every((x) => c.lines.has(x.line))) continue;
      const key = win.map((x) => x.text).join("\n");
      if (had.has(key)) continue;
      const others = (index.get(key) ?? []).filter((o) => !(o.file === c.file && o.line === win[0]!.line));
      if (!others.length) continue;
      skipUntil = win.at(-1)!.line + 1;
      const where = others.slice(0, 3).map((o) => `${o.file}:${o.line}`).join(", ");
      out.push(
        others.length >= 2
          ? { kind: "third-copy", file: c.file, line: win[0]!.line, message: `these ${size}+ lines are the third copy of a pattern (also at ${where}).`, fix: "consider extracting it into one function or module; a reason is enough if the copies may diverge.", spot: key }
          : { kind: "duplicate", file: c.file, line: win[0]!.line, message: `these ${size}+ lines repeat ${where}.`, fix: "call or extend the existing code instead of copying it.", spot: key },
      );
    }
  }
  return out;
}

const ENTRY = /(^|\/)(index|mod|__init__|main|public|api)\.[a-z]+$/;

/** The area's public entry files, if it has any. */
function entries(tracked: string[], area: DocArea): string[] {
  return trackedCode(tracked).filter((f) => ownsPath(area.code, f) && ENTRY.test(f));
}

const isFile = (cwd: string) => (f: string) => existsSync(path.join(cwd, f)) && statSync(path.join(cwd, f)).isFile();

export function crossAreaImports(cwd: string, changes: FileChange[], areas: DocArea[], tracked: string[]): ModularityFinding[] {
  const out: ModularityFinding[] = [];
  const entryCache = new Map<string, string[]>();
  for (const c of changes) {
    const mine = areas.find((a) => ownsPath(a.code, c.file));
    for (const l of c.lines) {
      const spec = importSpecifiers(c.text[l - 1] ?? "").find((x) => x.startsWith("."));
      if (!spec) continue;
      const target = resolveImport(c.file, spec, isFile(cwd), [".ts", ".tsx", ".js", ".jsx"], [".ts", ".js"]);
      if (!target) continue;
      const theirs = areas.find((a) => ownsPath(a.code, target));
      if (!theirs || theirs === mine || theirs.name === mine?.name) continue;
      if (!entryCache.has(theirs.name)) entryCache.set(theirs.name, entries(tracked, theirs));
      const pub = entryCache.get(theirs.name)!;
      if (!pub.length || pub.includes(target)) continue;
      out.push({
        kind: "cross-area",
        file: c.file,
        line: l,
        message: `imports ${target}, an internal file of the "${theirs.name}" area${mine ? ` from "${mine.name}"` : ""}.`,
        fix: `import it through ${pub[0]} (export it there if it should be public), so the area can change inside without breaking callers; a reason is enough if this file is the right dependency here.`,
        spot: `${c.file}->${target}`,
      });
    }
  }
  return out;
}

const INTERFACE = /^\s*export\s+(?:interface|abstract\s+class)\s+(\w+)|^\s*class\s+(\w+)\((?:[\w.]*\b(?:Protocol|ABC)\b)/;
const METHOD = /^\s*(?:readonly\s+)?\w+\??\s*(?:<[^>]*>)?\s*\([^)]*\)?\s*[:;]|^\s*(?:abstract\s+)?(?:async\s+)?\w+\s*\(|^\s*def\s+\w+/;

/** New interfaces with methods (extension points) that no decision note names. */
export function undocumentedInterfaces(changes: FileChange[], decided: (name: string) => boolean): ModularityFinding[] {
  const out: ModularityFinding[] = [];
  for (const c of changes) {
    if (TEST_FILE.test(c.file)) continue;
    for (const l of [...c.lines].sort((a, b) => a - b)) {
      const m = INTERFACE.exec(c.text[l - 1] ?? "");
      if (!m) continue;
      const name = (m[1] ?? m[2])!;
      // Data shapes are not extension points: look for a method in the body.
      let hasMethod = false;
      for (let i = l; i < Math.min(c.text.length, l + 60); i++) {
        const t = c.text[i]!;
        if (/^\s*\}/.test(t) || (/^\S/.test(t) && i > l)) break;
        if (METHOD.test(t)) hasMethod = true;
      }
      if (!hasMethod || decided(name)) continue;
      out.push({
        kind: "interface",
        file: c.file,
        line: l,
        message: `the new interface ${name} is an extension point with no decision note.`,
        fix: `record why it exists and how to extend it: orchid adr add "${name}" --decision "..." (a short note in docs/decisions/ that names ${name}).`,
        spot: name,
      });
    }
  }
  return out;
}

/** Every modularity finding on a branch. `decided(name)` says whether a decision names the interface. */
export function modularityFindings(cwd: string, options: { areas: DocArea[]; window: number; decided: (name: string) => boolean; base?: string }): ModularityFinding[] {
  const read = branchChanges(cwd, options.base);
  if (!read) return [];
  if (!read.ok) return [unreadableFinding("Orchid can't check this branch for duplicates and boundaries", read)];
  const changes = read.out.filter((c) => !generated(c.file));
  if (!changes.length) return [];
  // Not "no other copies": without the list of tracked files the check can't look (#322).
  const tracked = trackedFiles(cwd);
  if (!tracked.ok) return [unreadableFinding("Orchid can't check this branch for duplicates and boundaries", tracked)];
  return [...duplicates(cwd, changes, options.window, tracked.out), ...crossAreaImports(cwd, changes, options.areas, tracked.out), ...undocumentedInterfaces(changes, options.decided)];
}
