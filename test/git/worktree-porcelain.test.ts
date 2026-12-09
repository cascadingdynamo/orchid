import { realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { projectPlaces } from "../../src/authority/places.js";
import { GitWorktreeSource, parseWorktreePorcelain } from "../../src/git/worktrees.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * Worktree paths may hold any byte but NUL. `git worktree list --porcelain` prints them raw, one
 * per line, so a path with a CR or LF in it reads as extra `worktree` lines naming folders that are
 * not worktrees. Orchid lists worktrees with `-z`, split at NUL as git writes it (#165 review).
 */
function repoWithOddWorktrees() {
  const repo = tempRepo();
  const parent = realpathSync(tempDir());
  const names = ["a\rworktree " + path.join(parent, "evil"), "b\nworktree " + path.join(parent, "evil2"), "c "];
  const places = names.map((n, i) => {
    const p = path.join(parent, n);
    git(repo, "worktree", "add", "-q", "-b", `w${i}`, p);
    return p;
  });
  return { repo: realpathSync(repo), places, parent };
}

/**
 * Windows refuses every control character in a file name (CR and LF alike), and its path layer drops a
 * trailing space, so none of these paths can exist there; the NUL parsing below runs everywhere.
 */
const oddNamesAllowed = process.platform !== "win32";

describe("worktree listing with odd paths", () => {
  it.skipIf(!oddNamesAllowed)("projectPlaces lists exactly the worktrees, never a folder named inside a path", () => {
    const { repo, places, parent } = repoWithOddWorktrees();
    const got = projectPlaces(repo);
    expect(got).not.toContain(path.join(parent, "evil"));
    expect(got).not.toContain(path.join(parent, "evil2"));
    for (const p of places) expect(got).toContain(p);
    expect(got.filter((p) => p !== repo)).toEqual(places);
  });

  it.skipIf(!oddNamesAllowed)("GitWorktreeSource lists the same worktrees, with their branches", () => {
    const { repo, places } = repoWithOddWorktrees();
    const list = new GitWorktreeSource(repo).list();
    expect(list.map((w) => w.path)).toEqual([repo, ...places]);
    expect(list.map((w) => w.branch)).toEqual(["main", "w0", "w1", "w2"]);
  });

  it("parses NUL-separated porcelain blocks", () => {
    const out = "worktree /r\0HEAD abc\0branch refs/heads/main\0\0worktree /r/x\ny\0HEAD def\0detached\0prunable gone\0\0";
    expect(parseWorktreePorcelain(out)).toEqual([
      { path: "/r", head: "abc", branch: "main", bare: false, detached: false, main: true, prunable: false },
      { path: "/r/x\ny", head: "def", bare: false, detached: true, main: false, prunable: true },
    ]);
  });
});
