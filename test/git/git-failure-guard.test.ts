import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DocArea } from "../../src/docs/docs-config.js";
import { gateUsers } from "../../src/docs/review-coverage.js";
import { ownsPath } from "../../src/streams/next.js";

/**
 * Guard (#322, #307, part of #317): a git read that fails is never "nothing changed". Gate and
 * decision code reads git through src/git/gate-read.ts, whose answers are `ok` with what git said or
 * not ok with why: there is no empty value to fall back on. Two rules, by class:
 *
 * 1. Gate code never swallows a git error into an empty answer: no `try { <git> } catch { return ""
 *    | [] | undefined | null | new Set() }` (or an empty catch), and no `<git>(...) ?? ""` or `|| []`.
 *    Gate code is every src file in a doc-map area held before merge, every file that uses a gate
 *    primitive (src/docs/review-coverage.ts), and the gate readers below.
 * 2. The gate readers (what #322 names: streams, ledger, docs, bugs, identity, attribution,
 *    maintenance, checks and real-base) run no git read of their own: a read subcommand on a git
 *    call, or git imported at all, fails unless the file is listed with why.
 *
 * A file listed here that no longer does what it is listed for is taken off the list.
 */
const ROOT = path.resolve(__dirname, "../..");
const files = (rel: string): string[] => {
  const full = path.join(ROOT, rel);
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).flatMap((n) => files(path.posix.join(rel, n)));
};
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const SRC = files("src").filter((f) => f.endsWith(".ts"));

/** The gate readers #322 names. */
const GATE_READERS = ["src/streams/**", "src/ledger/**", "src/docs/**", "src/bugs/**", "src/identity/**", "src/attribution/**", "src/maintenance/**", "src/checks/**", "src/authority/real-base.ts"];

const areas = (JSON.parse(read("docs/doc-map.json")) as { areas: DocArea[] }).areas;
const held = areas.filter((a) => a.review === "before-merge").flatMap((a) => a.code ?? []);
const users = gateUsers(SRC.map((file) => ({ file, text: read(file) })));
const GATE_CODE = SRC.filter((f) => ownsPath(held, f) || users.has(f) || ownsPath(GATE_READERS, f));

/** A call that runs git: Orchid's git entries, git by name, or a local wrapper named for git. */
const GIT_CALL = /\b(?:execGit|spawnGit|agentRepoGit|agentGitOut|bgit|git|gitOut|gitTry|gitIn\(\w+\))\s*\(|\b(?:execFileSync|spawnSync|execFile|spawn)\(\s*["'`]git["'`]|this\.git\(/;
/** What a failed read turns into when it is swallowed. */
const EMPTY = /^\s*(?:return\s+)?(?:""|''|``|\[\]|undefined|null|new (?:Set|Map)(?:<[^>]*>)?\(\)|\{\s*\})?\s*;?\s*$/;
/** A git call's output defaulted to empty. */
const DEFAULTED = /\b(?:execGit|spawnGit|git\w*|gitOut|gitTry|this\.git)\s*\([^;]*?\)(?:\s*\?\.\s*\w+\([^)]*\))*\s*(?:\?\?|\|\|)\s*(?:""|''|``|\[\])/;

/** The index of the brace that closes the one at `open` (quotes and comments ignored: the code here is plain enough). */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return text.length;
}

/** Lines (1-based) where a git error is swallowed into an empty answer. */
export function swallowedGitErrors(text: string): number[] {
  const out: number[] = [];
  const lineOf = (at: number) => text.slice(0, at).split("\n").length;
  for (const m of text.matchAll(/\btry\s*\{/g)) {
    const open = m.index! + m[0].length - 1;
    const end = closing(text, open);
    const handler = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(text.slice(end + 1));
    if (!handler) continue;
    const hOpen = end + 1 + handler[0].length - 1;
    const body = text.slice(hOpen + 1, closing(text, hOpen)).split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    if (GIT_CALL.test(text.slice(open + 1, end)) && EMPTY.test(body)) out.push(lineOf(m.index!));
  }
  text.split("\n").forEach((l, i) => {
    if (!/^\s*(\/\/|\*|\/\*)/.test(l) && DEFAULTED.test(l)) out.push(i + 1);
  });
  return [...new Set(out)].sort((a, b) => a - b);
}

/** `<file>` -> why its swallowed git error decides nothing, or fails closed where it is read. */
const SWALLOW_OK: Record<string, string> = {
  "src/authority/actor.ts": "toplevel(): a folder git can't place runs in no checkout, so runsIn() says no and the pinned check refuses",
  "src/authority/places.ts": "projectPlaces(): without the worktree list the daemon acts only in the main checkout, fewer places, never more",
  "src/backup/snapshot.ts": "worktreeHead(): no HEAD makes the destructive check ask before any history edit (gitWorkState), and a snapshot without a parent",
  "src/cli/app.ts": "orchidVersion(): the commit shown next to Orchid's version",
  "src/cli/setup.ts": "setup's report of the checkout it runs in; it decides nothing",
  "src/forge/forge.ts": "the remote URL a forge is guessed from, for setup's advice; the forge Orchid acts on comes from orchid.config.json (forgeNamingProblem)",
  "src/git/agent-git.ts": "agentGitOut(): undefined is 'git refused or failed', which every caller of the agent-config checks reads as a problem",
  "src/git/worktrees.ts": "the worktree list for reports and reconcile; the holds read refs through gate-read",
  "src/hooks/handlers.ts": "linkedWorktree(): a folder git can't place is the main checkout, where every check is the strictest",
  "src/streams/rework.ts": "how much of a commit later work rewrote: a number in reports, and a failed read counts no rework",
};

/** `<file>` -> why it runs git itself (writes, or reads listed with why), though it is a gate reader. */
const OWN_GIT: Record<string, string> = {
  "src/streams/merge.ts": "writes only (fetch, update-ref, a fast-forward); its reads go through gate-read",
  "src/streams/landed.ts": "a fetch whose exit isn't read: the refs are read through gate-read after it",
  "src/streams/revert.ts": "an owner's revert: it writes a branch, and a rev-list it can't read finds no merge to revert, so the revert refuses",
  "src/streams/rework.ts": "how much of a commit later work rewrote, a number in reports (SWALLOW_OK)",
  "src/streams/landing.ts": "the landing guard reads the agent's own clone through the agent-clone entry (agentGitOut); a HEAD it can't read counts as main and a reset target it can't place refuses",
  "src/authority/real-base.ts": "a fetch of the base, judged by whether the commit is here afterwards (read through gate-read)",
  "src/streams/bring-back.ts": "brings agents' work into the main repository: a write, through bringBack in src/git/daemon-git.ts",
};

/** A read subcommand on a git call in the same line. */
const READS = /["'`](diff|diff-tree|diff-index|log|ls-files|ls-tree|merge-base|rev-parse|rev-list|show|cat-file|for-each-ref|show-ref|status|symbolic-ref|blame|remote|branch|tag)["'`]/;
const GIT_IMPORT = /from\s+["'][./]*git\/(?:daemon-git|agent-git)\.js["']|\bexecFileSync\(\s*["'`]git["'`]/;

describe("a failed git read is a failure, never 'nothing changed' (#322, #307)", () => {
  it("knows a swallowed git error when it sees one", () => {
    const bad = [
      `function git(cwd) {\n  try {\n    return execGit(["-C", cwd, "log"], {});\n  } catch {\n    return "";\n  }\n}`,
      `function g() {\n  try {\n    return execGit(["ls-files"], {}).split("\\n");\n  } catch {\n    return [];\n  }\n}`,
      `function g() {\n  try {\n    return execGit(["rev-parse", "HEAD"], {});\n  } catch {\n    return undefined;\n  }\n}`,
      `function g() {\n  try {\n    mergeBase = git("merge-base", "HEAD", b);\n  } catch {\n    // Next.\n  }\n}`,
      `const out = (git(root, ["ls-files"]) ?? "").split(GIT_OUTPUT);`,
      `const t = this.git(["ls-tree", head]) || [];`,
    ];
    for (const s of bad) expect(swallowedGitErrors(s), s).not.toEqual([]);
    const ok = [
      `const r = changedFiles(root, a, b);\nreturn r.ok ? r.out : [];`,
      `try {\n  return JSON.parse(text);\n} catch {\n  return undefined;\n}`,
      `function gitDo(cwd) {\n  try {\n    execGit(["fetch"], {});\n    return true;\n  } catch {\n    return false;\n  }\n}`,
      `try {\n  execGit(["push"], {});\n} catch (err) {\n  throw new Error(String(err));\n}`,
    ];
    for (const s of ok) expect(swallowedGitErrors(s), s).toEqual([]);
  });

  it("covers the held areas, the gate primitives' users and the gate readers", () => {
    for (const f of ["src/git/gate-read.ts", "src/streams/pre-merge.ts", "src/maintenance/diff.ts", "src/attribution/attribution.ts", "src/ledger/spec.ts", "src/authority/destructive.ts", "src/backup/snapshot.ts"]) expect(GATE_CODE).toContain(f);
  });

  it("swallows no git error into an empty answer in gate code", () => {
    const found = GATE_CODE.filter((f) => !(f in SWALLOW_OK)).flatMap((f) => swallowedGitErrors(read(f)).map((l) => `${f}:${l}`));
    expect(found).toEqual([]);
    expect(Object.keys(SWALLOW_OK).filter((f) => !GATE_CODE.includes(f) || !swallowedGitErrors(read(f)).length)).toEqual([]);
  });

  it("runs no git read of its own in the gate readers: they read through gate-read", () => {
    const readers = SRC.filter((f) => ownsPath(GATE_READERS, f) && !(f in OWN_GIT));
    const imports = readers.filter((f) => GIT_IMPORT.test(read(f)));
    expect(imports).toEqual([]);
    const reads = readers.flatMap((f) =>
      read(f)
        .split("\n")
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => !/^\s*(\/\/|\*|\/\*)/.test(l) && GIT_CALL.test(l) && READS.test(l))
        .map(({ l, i }) => `${f}:${i + 1}: ${l.trim()}`),
    );
    expect(reads).toEqual([]);
    expect(Object.keys(OWN_GIT).filter((f) => !SRC.includes(f) || !ownsPath(GATE_READERS, f) || !GIT_IMPORT.test(read(f)))).toEqual([]);
  });

  it("keeps the gate reader the only home of the empty-on-error helpers it replaced (mutation)", () => {
    const file = "src/maintenance/diff.ts";
    const mutant = `${read(file)}\nfunction git(cwd: string, ...args: string[]) {\n  try {\n    return execGit(["-C", cwd, ...args], {});\n  } catch {\n    return "";\n  }\n}\n`;
    expect(swallowedGitErrors(mutant)).not.toEqual([]);
  });
});
