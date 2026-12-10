import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blobAt, changedFiles, GATE_READ_LIMIT, sameTree } from "../../src/git/gate-read.js";
import { commitTree, dropObject, git, tempRepo, treeNames } from "../helpers.js";

const write = (repo: string, file: string, text: string | Buffer) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};

describe("the gate-git reader (#322)", () => {
  // #317: Orchid's `git diff --quiet` runs with --ignore-submodules=all and calls these equal.
  it("calls a tree plus a submodule link at .claude a different tree, and a commit's own tree the same", () => {
    const repo = tempRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const linked = commitTree(repo, { ".claude": { gitlink: base } }, { parent: base, ref: "refs/heads/l" });
    const again = commitTree(repo, {}, { parent: base, ref: "refs/heads/s" });
    expect(sameTree(repo, base, linked)).toMatchObject({ ok: true, out: false });
    expect(changedFiles(repo, base, linked)).toMatchObject({ ok: true, out: [".claude"] });
    expect(sameTree(repo, base, again)).toMatchObject({ ok: true, out: true });
    expect(sameTree(repo, base, "0".repeat(40)).ok).toBe(false);
  });

  it("lists changed names as they are, not C-quoted: non-ASCII, quotes, tabs, newlines and pathspec magic", () => {
    const repo = tempRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const names = ["é/.claude/settings.json", 'a"b/.claude/settings.json', ".orchid/supervisoré/x.json", "t\tab", "new\nline", ":(exclude)z"];
    // Built with plumbing: Windows can't create quotes, tabs or newlines in a name (#317).
    const head = commitTree(repo, Object.fromEntries(names.map((n) => [n, "{}"])));
    expect(treeNames(repo, head).filter((n) => n !== "README.md" && n !== ".gitignore").sort()).toEqual([...names].sort());
    const r = changedFiles(repo, base, head);
    expect(r.ok).toBe(true);
    expect(r.ok && [...r.out].sort()).toEqual([...names].sort());
  });

  it("still lists every name a protected host's index would refuse: the gate reads objects, not the index (#317)", () => {
    const repo = tempRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const names = [".claude./settings.json", ".claude/settings.json ", ".claude/settings.json.", ".claude/settings.json:x", "ROADMAP.md.", "GIT~1/x"];
    const head = commitTree(repo, Object.fromEntries(names.map((n) => [n, "{}"])));
    const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1"];
    const was = keys.map((k) => process.env[k]);
    Object.assign(process.env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.protectNTFS", GIT_CONFIG_VALUE_0: "true", GIT_CONFIG_KEY_1: "core.protectHFS", GIT_CONFIG_VALUE_1: "true" });
    try {
      const r = changedFiles(repo, base, head);
      expect(r.ok && [...r.out].sort()).toEqual([...names].sort());
      for (const n of names) expect(blobAt(repo, head, n)).toEqual({ ok: true, out: { kind: "file", text: "{}" } });
    } finally {
      keys.forEach((k, i) => (was[i] === undefined ? delete process.env[k] : (process.env[k] = was[i])));
    }
  });

  it("says why, with fetch advice, when git can't list the changes", () => {
    const repo = tempRepo();
    const base = git(repo, "rev-parse", "HEAD");
    write(repo, "x", "x");
    git(repo, "add", "x");
    git(repo, "commit", "-q", "-m", "x");
    const head = git(repo, "rev-parse", "HEAD");
    dropObject(repo, `${head}^{tree}`);
    const r = changedFiles(repo, base, head);
    expect(r).toMatchObject({ ok: false, why: `git could not list the files ${head.slice(0, 7)} changes since ${base.slice(0, 7)}` });
    expect(!r.ok && r.fix).toMatch(/git fsck/);
  });

  it("tells a file apart from no file, a submodule link, a folder, a symlink, a file too big to read and one it can't read", () => {
    const repo = tempRepo();
    const c1 = git(repo, "rev-parse", "HEAD");
    write(repo, "dir/x", "x");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${c1},sub`);
    git(repo, "update-index", "--add", "--cacheinfo", `120000,${git(repo, "hash-object", "-w", "--stdin")},link`);
    write(repo, "exec.sh", "#!/bin/sh\n");
    git(repo, "add", "dir", "exec.sh");
    git(repo, "update-index", "--chmod=+x", "exec.sh");
    git(repo, "commit", "-q", "-m", "kinds");
    const head = git(repo, "rev-parse", "HEAD");
    expect(blobAt(repo, head, "README.md")).toEqual({ ok: true, out: { kind: "file", text: "test\n" } });
    expect(blobAt(repo, head, "exec.sh")).toEqual({ ok: true, out: { kind: "file", text: "#!/bin/sh\n" } });
    expect(blobAt(repo, head, "nothing")).toEqual({ ok: true, out: { kind: "absent" } });
    expect(blobAt(repo, head, "sub")).toEqual({ ok: true, out: { kind: "other", what: "a submodule link" } });
    expect(blobAt(repo, head, "dir")).toEqual({ ok: true, out: { kind: "other", what: "a folder" } });
    expect(blobAt(repo, head, "link")).toEqual({ ok: true, out: { kind: "other", what: "a symlink" } });
    // A pattern-like name is read as written, never as a pattern.
    expect(blobAt(repo, head, "READM?.md")).toEqual({ ok: true, out: { kind: "absent" } });
    dropObject(repo, `${head}:README.md`);
    const gone = blobAt(repo, head, "README.md");
    expect(gone).toMatchObject({ ok: false, why: `git could not show README.md at ${head.slice(0, 7)}` });
    expect(!gone.ok && gone.fix).toMatch(/git fsck/);
    const lost = blobAt(repo, "0".repeat(40), "README.md");
    expect(lost.ok).toBe(false);
  });

  it("says a file is too big to read, with advice that is not a fetch", () => {
    const repo = tempRepo();
    write(repo, "ROADMAP.md", Buffer.alloc(GATE_READ_LIMIT + 1, 0x61));
    git(repo, "add", "ROADMAP.md");
    git(repo, "commit", "-q", "-m", "big");
    const head = git(repo, "rev-parse", "HEAD");
    const r = blobAt(repo, head, "ROADMAP.md");
    expect(r).toMatchObject({ ok: false, why: `ROADMAP.md at ${head.slice(0, 7)} is larger than Orchid reads (64 MB)` });
    expect(!r.ok && r.fix).not.toMatch(/fsck|fetch/);
  });
});
