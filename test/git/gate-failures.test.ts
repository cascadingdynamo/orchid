import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { branchCreditLines } from "../../src/attribution/attribution.js";
import { branchFiles } from "../../src/bugs/bugs.js";
import { addedLines } from "../../src/checks/checks.js";
import { loadConfig } from "../../src/config.js";
import { touchedWithoutDocs } from "../../src/docs/docs.js";
import { changes, commits, mergeBase, setGateReadTimeout, trackedFiles } from "../../src/git/gate-read.js";
import { identityFindings } from "../../src/identity/identity.js";
import { changedPromiseDocs } from "../../src/ledger/selfcheck.js";
import { changedTests } from "../../src/ledger/spec.js";
import { commentFindings } from "../../src/maintenance/comments.js";
import { branchChanges } from "../../src/maintenance/diff.js";
import { modularityFindings } from "../../src/maintenance/modularity.js";
import { HealthReadError, touchedScopes } from "../../src/maintenance/ratchet.js";
import { runStandards } from "../../src/maintenance/standards.js";
import { changedAgainstBase, unknownChanges } from "../../src/streams/pre-merge.js";
import { dropObject, git, tempDir, tempRepo, testProject } from "../helpers.js";

/**
 * Each way a git read fails makes each gate that reads git say it can't tell, never "nothing
 * changed" (#322, #307): a bad base ref, a damaged object, git missing from PATH, a timeout, and
 * a log that alone fails. An index.lock another git holds stops no read here: the gates still see
 * the branch's real changes. Each probe returns the gate's "can't tell" text, or undefined.
 */

const write = (repo: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};

/** Each test repository's branch head, read before a test takes git away. */
const heads = new Map<string, string>();
/** Each test repository's ledger, opened before a test takes git away. */
const ledgers = new Map<string, ReturnType<typeof testProject>["ledger"]>();

/** main with one commit; HEAD on a branch that adds code, a test and a doc in one commit. */
function branchRepo(): string {
  const repo = tempRepo();
  write(repo, "orchid.config.json", JSON.stringify({ standards: ["conventional-commits"], attribution: { claude: false, orchid: true } }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "chore: config");
  git(repo, "checkout", "-q", "-b", "feat/x");
  write(repo, "src/a.ts", "export const a = 1;\n// TODO: later\n");
  write(repo, "test/a.test.ts", "it('AC-1', () => {});\n");
  write(repo, "docs/guide/a.md", "# A\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: a");
  heads.set(repo, git(repo, "rev-parse", "HEAD"));
  ledgers.set(repo, testProject(repo).ledger);
  return repo;
}

type Probe = (repo: string) => string | undefined;
const why = (r: { ok: boolean; why?: string }) => (r.ok ? undefined : r.why);

/** Every gate that reads what a branch changes, by the reader it decides on. */
const PROBES: Record<string, Probe> = {
  "regression test (bugs)": (repo) => branchFiles(repo).problem,
  "self-check's changed docs": (repo) => changedPromiseDocs(repo, "main").problem,
  identity: (repo) => identityFindings(ledgers.get(repo)!, loadConfig(repo), repo).problem,
  "docs touched": (repo) => touchedWithoutDocs(repo, [{ name: "a", code: ["src/**"], docs: ["docs/guide/a.md"] }]).find((f) => /can't tell/.test(f.message))?.message,
  acceptance: (repo) => {
    const r = changedTests(repo);
    return r && !r.ok ? r.why : undefined;
  },
  ratchet: (repo) => {
    try {
      touchedScopes(repo, {});
      return undefined;
    } catch (err) {
      if (!(err instanceof HealthReadError)) throw err;
      return err.message;
    }
  },
  comments: (repo) => commentFindings(repo, 0.5).find((f) => f.kind === "unreadable")?.message,
  modularity: (repo) => modularityFindings(repo, { areas: [], window: 3, decided: () => true }).find((f) => f.kind === "unreadable")?.message,
  attribution: (repo) => {
    const r = branchCreditLines(repo, { claude: false, orchid: true });
    return r.ok ? undefined : r.why;
  },
  "conventional commits": (repo) => runStandards(repo, loadConfig(repo)).find((f) => /can't check/.test(f.message))?.message,
  "orchid check": (repo) => addedLines(repo).problem?.why,
  "pre-merge hold": (repo) => {
    const head = heads.get(repo)!;
    return unknownChanges(loadConfig(repo), head, changedAgainstBase(repo, loadConfig(repo), head))?.why;
  },
};

const restore: (() => void)[] = [];
afterEach(() => {
  for (const r of restore.splice(0)) r();
});

/** Run with PATH set to `dirs` alone (git's own folder kept out unless given). */
function withPath(dirs: string[]): void {
  const was = process.env.PATH;
  process.env.PATH = dirs.join(path.delimiter);
  restore.push(() => (process.env.PATH = was));
}

/** A `git` on PATH that stops on the subcommands named (sleeps, or fails with git's own words) and runs the real git otherwise. */
function fakeGit(behaviour: "sleep" | "fail", subcommands: string[]): string {
  const real = git(tempDir(), "--exec-path").trim();
  const dir = tempDir();
  const file = path.join(dir, "git");
  const act = behaviour === "sleep" ? "exec sleep 30" : `echo "fatal: bad object 1111111111111111111111111111111111111111" >&2; exit 128`;
  writeFileSync(
    file,
    `#!/bin/sh\nfor a in "$@"; do case "$a" in ${subcommands.join("|")}) ${act};; diff-tree|diff-index|log|merge-base|ls-files|ls-tree|rev-parse|rev-list|cat-file|config|for-each-ref|symbolic-ref) break;; esac; done\nexec "${path.join(real, "git")}" "$@"\n`,
  );
  chmodSync(file, 0o755);
  return dir;
}

describe("a failed git read makes every gate say it can't tell (#322, #307)", () => {
  it("reads a healthy branch: no gate says it can't tell, and the changes are seen", () => {
    const repo = branchRepo();
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toBeUndefined();
    expect(branchFiles(repo).files?.sort()).toEqual(["docs/guide/a.md", "src/a.ts", "test/a.test.ts"]);
  });

  it("a base ref that names a missing object: every gate says why, none reads 'no base'", () => {
    const repo = branchRepo();
    writeFileSync(path.join(repo, ".git", "refs", "heads", "main"), `${"1".repeat(40)}\n`);
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git could not read|can't/);
    expect(mergeBase(repo, ["refs/heads/main"])).toMatchObject({ ok: false, kind: "error" });
  });

  it("a damaged object (the branch's own commit gone): every gate says why", () => {
    const repo = branchRepo();
    dropObject(repo, "HEAD");
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toBeDefined();
  });

  it("a damaged tree, where the branch point is still found and only the diff fails", () => {
    const repo = branchRepo();
    dropObject(repo, "HEAD^{tree}");
    // The log needs only commits: attribution and the commit standard still read it (covered by the log-only case below).
    // The gates that compare the branch's commit (not the checkout, which git reads from the index).
    for (const gate of ["regression test (bugs)", "self-check's changed docs", "identity", "docs touched", "pre-merge hold"]) expect(PROBES[gate]!(repo), gate).toBeDefined();
    expect(changes(repo, git(repo, "rev-parse", "main"), "HEAD").ok).toBe(false);
  });

  it("git missing from PATH: every gate says git isn't there", () => {
    const repo = branchRepo();
    withPath([tempDir()]);
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git is not installed, or not on PATH/);
    expect(trackedFiles(repo)).toMatchObject({ ok: false, kind: "missing" });
  });

  it.skipIf(process.platform === "win32")("a git that never answers: every gate gives up at the timeout and says so", () => {
    const repo = branchRepo();
    withPath([fakeGit("sleep", ["merge-base", "diff-tree", "diff-index", "log", "ls-files"]), "/usr/bin", "/bin"]);
    restore.push(setGateReadTimeout(400));
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git took longer than/);
    expect(commits(repo, undefined, "HEAD")).toMatchObject({ ok: false, kind: "timeout" });
  });

  it.skipIf(process.platform === "win32")("a log that alone fails: attribution and the commit standard say so, never 'no credit lines' (#307)", () => {
    const repo = branchRepo();
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: b\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    heads.set(repo, git(repo, "rev-parse", "HEAD"));
    expect(branchCreditLines(repo, { claude: false, orchid: true })).toMatchObject({ ok: true, out: [{ switch: "claude" }] });
    withPath([fakeGit("fail", ["log"]), "/usr/bin", "/bin"]);
    expect(PROBES.attribution!(repo)).toMatch(/git could not read the commits this branch adds/);
    expect(PROBES["conventional commits"]!(repo)).toMatch(/can't check this branch's commit messages/);
  });

  it("an index.lock another git holds stops no read: the gates still see the branch's changes", () => {
    const repo = branchRepo();
    write(repo, ".git/index.lock", "");
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toBeUndefined();
    expect(branchFiles(repo).files?.sort()).toEqual(["docs/guide/a.md", "src/a.ts", "test/a.test.ts"]);
    expect(changedTests(repo)).toEqual({ ok: true, out: ["test/a.test.ts"] });
    rmSync(path.join(repo, ".git", "index.lock"));
  });
});
