import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#317 class 4): every check that judges a command's words as paths here goes through the one
 * filter for words on another host (src/authority/remote.ts localPathWords). Three sites judged rsync's
 * `h:x`, `:x` and `host::mod/` as local paths on Windows, one after another, each giving a local-path
 * reason (drive-relative, alternate data stream, outside the place) where every host should give the
 * remote one. This reads every walkCommands call under src/ (the walker visits each command's words)
 * and fails on one whose visitor does not call localPathWords, directly or through the function it
 * hands the words to, unless it is listed below with why it judges no such word.
 */

const ROOT = path.join(__dirname, "..", "..", "src");
const HELPER = /\blocalPathWords\(/;

/** A call judged through a function its visitor hands the words to: that function must call the helper. */
const VIA: { file: string; holds: string; via: string }[] = [
  { file: "authority/bash.ts", holds: "const problem = commandProblem(words, at,", via: "commandProblem" },
  { file: "authority/destructive.ts", holds: "commandVerdicts(words, at.dir, now, sources,", via: "commandVerdicts" },
];

/** A call whose visitor judges no command word as a path here, and why. */
const EXEMPT: { file: string; holds: string; why: string }[] = [
  { file: "authority/git-line.ts", holds: "nameMayBeGit(words[0]!)", why: "reads only the program's name" },
  { file: "archive/archive.ts", holds: 'if (name === "rm" || name === "unlink"', why: "reads rm, unlink, rmdir, shred, git rm and find -delete only, none of which takes a word on another host" },
  { file: "streams/landing.ts", holds: "gitLanding(words.slice(1)", why: "reads git only, whose remotes its own rules judge" },
  { file: "authority/approval.ts", holds: "RESULTS.has(sub)", why: "looks for the `orchid` commands that record a review or a check only (#709)" },
  { file: "authority/approval.ts", holds: "names(at.dir, w, sources[i])", why: "refuses a line that hides a file's name; a word on another host that also names a file here is refused too, never let through (#707)" },
  { file: "authority/destructive.ts", holds: "dynamic[0] || mayExpand(sources[0]!)", why: "reads only whether the program's name can be read (#708)" },
  { file: "authority/destructive.ts", holds: "deletes(name, words.slice(1))) some = true", why: "reads rm, rmdir, unlink, find -delete, git clean and git rm only, none of which takes a word on another host (#709)" },
  { file: "authority/destructive.ts", holds: "shiftsClean(words, scope.state) && shifts()", why: "looks for a name git's ignore rules live under; a word on another host that holds one only makes a later git clean run alone (#707)" },
  { file: "streams/landing.ts", holds: 'x === "stream" && words[i + 1] === "merge"', why: "looks for `orchid stream merge` only" },
  { file: "supervisor/restricted.ts", holds: "assignedVariables(words, dynamic).length", why: "reads variables and builtins only (lineSetsEnv)" },
  { file: "shell/write-target.ts", holds: '["alias", "hash", "enable", "source", ".", "eval"].includes(name)', why: "reads which variables the line sets, the links it may make and the program's name only, to tell whether $TMPDIR and mktemp are the session's own (#617, #634)" },
  { file: "authority/git-line.ts", holds: "words.some((w) => /^git$/i.test(", why: "looks for git and a shell's script in the temp folder only, never judging a word as a local path (#617)" },
  {
    file: "supervisor/permissions.ts",
    holds: "runnerCommands(words[0]",
    why: "hands each command a runner runs to bashDecision as a line of its own, which judges it through the sites here",
  },
  {
    file: "authority/line-disk.ts",
    holds: "add(diskEffect(words, at.dir, dynamic, sources, singles)",
    why: "records which names the line's commands may change here, for judging their neighbours, by the one table of writes (writes.ts), where a remote source already lands as its remote path's name; a remote target read as a local name only adds a name",
  },
];

/** Each walkCommands call outside the walker: its file, the line it starts on, and its text up to its closing `)` (formatted code: the first line back at its indent). */
function calls(): { file: string; n: number; text: string }[] {
  const out: { file: string; n: number; text: string }[] = [];
  const walk = (dir: string): string[] => readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}${e.name}/`) : e.name.endsWith(".ts") ? [`${dir}${e.name}`] : []));
  for (const file of walk("")) {
    if (file === "shell/walk.ts") continue;
    const lines = readFileSync(path.join(ROOT, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/\bwalkCommands(<[^>]*>)?\(/.test(line) || /^\s*(\*|\/\/|import\b)/.test(line)) return;
      const indent = /^\s*/.exec(line)![0].length;
      let end = i;
      if (!/\);?\s*$/.test(line) || /\($/.test(line.trimEnd())) {
        end = lines.findIndex((l, k) => k > i && l.trim() !== "" && /^\s*/.exec(l)![0].length <= indent);
        if (end < 0) end = lines.length - 1;
      }
      out.push({ file, n: i + 1, text: lines.slice(i, end + 1).join("\n") });
    });
  }
  return out;
}

/** A top-level function's text, from its `function name(` line to the first `}` at column 0. */
function functionText(file: string, name: string): string {
  const lines = readFileSync(path.join(ROOT, file), "utf8").split("\n");
  const start = lines.findIndex((l) => new RegExp(`^(export )?function ${name}\\(`).test(l));
  if (start < 0) return "";
  const end = lines.findIndex((l, k) => k > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}

describe("every check that judges command words as paths filters out words on another host (#317 class 4)", () => {
  const all = calls();

  it("calls localPathWords in the visitor, or in the function it hands the words to, or is listed with its reason", () => {
    const wrong = all.filter((c) => {
      if (HELPER.test(c.text)) return false;
      const via = VIA.find((v) => v.file === c.file && c.text.includes(v.holds));
      if (via) return !HELPER.test(functionText(via.file, via.via));
      return !EXEMPT.some((e) => e.file === c.file && c.text.includes(e.holds));
    });
    expect(wrong.map((c) => `src/${c.file}:${c.n}`)).toEqual([]);
  });

  it("lists nothing that is no longer there", () => {
    const stale = [...VIA, ...EXEMPT].filter((e) => !all.some((c) => c.file === e.file && c.text.includes(e.holds)));
    expect(stale.map((e) => `${e.file}: ${e.holds}`)).toEqual([]);
    for (const v of VIA) expect(functionText(v.file, v.via), `${v.file} ${v.via}`).not.toBe("");
  });

  it("finds the calls it guards (not vacuous)", () => {
    expect(all.length).toBeGreaterThanOrEqual(12);
    expect(all.filter((c) => HELPER.test(c.text)).length).toBeGreaterThanOrEqual(3);
  });
});
