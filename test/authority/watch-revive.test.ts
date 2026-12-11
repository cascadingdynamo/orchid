import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OwnerWatch } from "../../src/authority/watch.js";
import Database from "../../src/db/sqlite.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { readPlace } from "../../src/ledger/stream-place.js";
import { git, tempRepo } from "../helpers.js";

/**
 * The owner watch puts a stream's status back after a forged owner action only by the place and
 * branch rule (#374; #317 class 5): a stream another live stream has taken the branch or place of
 * in the meantime stays where it is, and the owner is told once.
 */

const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));
/** A write straight to the database file, as a program an agent runs could make. */
function rawWrite(repo: string, sql: string, ...args: (string | number | null)[]) {
  const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.prepare(sql).run(...args);
  db.close();
}
/** A forged owner action that recorded stream `id` as merged (or dropped), written past the CLI. */
function forgeMerge(repo: string, id: string, status: "merged" | "dropped" = "merged") {
  rawWrite(repo, "UPDATE streams SET status = ? WHERE id = ?", status, id);
  rawWrite(
    repo,
    "INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-12-09T01:00:00.000Z', 'owner', 'owner.action', ?)",
    JSON.stringify({ action: `stream.${status}`, argv: ["stream", "update", id, "--status", status] }),
  );
}

function watched(repo: string) {
  const l = ledgerOf(repo);
  return { l, watch: new OwnerWatch(l, repo) };
}

describe("the owner watch revives a stream only by the place and branch rule (#374)", () => {
  it("puts a stream back when nothing took its branch meanwhile", () => {
    const repo = tempRepo();
    const { l, watch } = watched(repo);
    l.addStream({ id: "x", branch: "orchid/x" });
    watch.start();
    try {
      forgeMerge(repo, "x");
      const found = watch.check();
      expect(found).toHaveLength(1);
      expect(found[0]!.what).toMatch(/put back stream x merged -> open/);
      expect(l.getStream("x")!.status).toBe("open");
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  it("forged drop, another stream claims the branch, then the watch looks: one live holder, and the owner is told once", () => {
    const repo = tempRepo();
    const { l, watch } = watched(repo);
    l.addStream({ id: "x", branch: "orchid/w" });
    watch.start();
    try {
      forgeMerge(repo, "x");
      // X is not live, so Y's claim of its branch is allowed.
      l.addStream({ id: "y", branch: "orchid/w" });
      const found = watch.check();
      expect(l.getStream("x")!.status).toBe("merged");
      expect(l.getStream("y")!.status).toBe("open");
      expect(l.listStreams().filter((s) => s.status !== "merged" && s.status !== "dropped").map((s) => s.id)).toEqual(["y"]);
      expect(found).toHaveLength(1);
      expect(found[0]!.what).toContain("x stays merged because y now works on branch orchid/w. To bring x back, finish or drop y, then run `orchid stream update x --status open`.");
      // The rule's CLI advice is never pasted into an owner alert.
      expect(found[0]!.what).not.toMatch(/Use another branch|one branch belongs to one stream/);
      expect(found[0]!.what).not.toMatch(/put back stream x/);
      // Told once: the next look is quiet, and X stays where it is.
      expect(watch.check()).toEqual([]);
      expect(l.getStream("x")!.status).toBe("merged");
    } finally {
      watch.stop();
      l.close();
    }
  });

  it("the same for a place: a stream that took X's place keeps it", () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    const w = path.join(places, "w");
    git(repo, "worktree", "add", "-q", "-b", "orchid/w", w);
    const { l, watch } = watched(repo);
    l.addStream({ id: "x", worktree: w });
    watch.start();
    try {
      forgeMerge(repo, "x");
      l.addStream({ id: "y", worktree: w });
      const found = watch.check();
      expect(l.getStream("x")!.status).toBe("merged");
      expect(l.getStream("y")!.status).toBe("open");
      expect(found).toHaveLength(1);
      expect(found[0]!.what).toContain(`x stays merged because y now works in place ${w}. To bring x back, finish or drop y, then run \`orchid stream update x --status open\`.`);
      expect(found[0]!.what).not.toMatch(/is in stream y's place/);
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  // #410: the rule judges both directions, so a stream that took a place inside X's (or holding it) keeps it too.
  for (const [what, yPlace, tail] of [
    ["inside X's", (w: string) => path.join(w, "sub"), (w: string) => `, inside x's place ${w}`],
    ["holding X's", (w: string) => path.dirname(w), (w: string) => `, which holds x's place ${w}`],
  ] as const) {
    it(`a stream that took a place ${what} keeps it, and the owner is told which place and how`, () => {
      const repo = tempRepo();
      const w = path.join(`${repo}-worktrees`, "deep", "w");
      const { l, watch } = watched(repo);
      l.addStream({ id: "x", worktree: w });
      watch.start();
      try {
        forgeMerge(repo, "x", "dropped");
        l.addStream({ id: "y", worktree: yPlace(w) });
        const found = watch.check();
        expect(l.getStream("x")!.status).toBe("dropped");
        expect(found).toHaveLength(1);
        expect(found[0]!.what).toContain(`x stays dropped because y now works in place ${yPlace(w)}${tail(w)}. To bring x back, finish or drop y, then run \`orchid stream update x --status open\`.`);
        expect(watch.check()).toEqual([]);
      } finally {
        watch.stop();
        l.close();
      }
    });
  }

  /**
   * Only another live holder refuses a put-back. What X's own place has checked out is not a
   * reason: an agent could detach HEAD in its own place, forge a drop and make it stick, and a git
   * read that fails for a moment would make the drop permanent.
   */
  function placed(checkout: (repo: string, w: string) => void, made = true) {
    const repo = tempRepo();
    const w = path.join(`${repo}-worktrees`, "w");
    if (made) git(repo, "worktree", "add", "-q", "-b", "orchid/x", w);
    const { l, watch } = watched(repo);
    l.addStream({ id: "x", branch: "orchid/x", worktree: w });
    checkout(repo, w);
    return { repo, w, l, watch };
  }
  const cases: [string, (repo: string, w: string) => void, boolean?][] = [
    ["has a detached HEAD (mid-rebase)", (_repo, w) => git(w, "checkout", "-q", "--detach")],
    ["has another branch checked out", (_repo, w) => git(w, "checkout", "-q", "-b", "elsewhere")],
    // Recorded before its place was there; then a folder that is no git checkout appears at it.
    [
      "git cannot read",
      (_repo, w) => {
        mkdirSync(w, { recursive: true });
        expect(readPlace(w)).toMatchObject({ there: true, failed: expect.any(String) });
      },
      false,
    ],
  ];
  for (const [what, checkout, made] of cases) {
    it(`a forged drop of a stream whose own place ${what} is put back`, () => {
      const { repo, l, watch } = placed(checkout, made);
      watch.start();
      try {
        forgeMerge(repo, "x", "dropped");
        const found = watch.check();
        expect(l.getStream("x")!.status).toBe("open");
        expect(found).toHaveLength(1);
        expect(found[0]!.what).toMatch(/put back stream x dropped -> open/);
        expect(found[0]!.what).not.toMatch(/stays dropped/);
        expect(watch.check()).toEqual([]);
      } finally {
        watch.stop();
        l.close();
      }
    });
  }

  it("a detached place with another live stream on its branch: still refused, by the holder", () => {
    const { repo, w, l, watch } = placed((_repo, place) => git(place, "checkout", "-q", "--detach"));
    watch.start();
    try {
      forgeMerge(repo, "x", "dropped");
      l.addStream({ id: "y", branch: "orchid/x" });
      const found = watch.check();
      expect(l.getStream("x")!.status).toBe("dropped");
      expect(found).toHaveLength(1);
      expect(found[0]!.what).toContain("x stays dropped because y now works on branch orchid/x. To bring x back, finish or drop y, then run `orchid stream update x --status open`.");
      expect(found[0]!.what).not.toContain(w + " already exists");
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });
});
