import path from "node:path";
import { describe, expect, it } from "vitest";
import { OwnerWatch } from "../../src/authority/watch.js";
import Database from "../../src/db/sqlite.js";
import { Ledger } from "../../src/ledger/ledger.js";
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
/** A forged owner action that recorded stream `id` as merged, written past the CLI. */
function forgeMerge(repo: string, id: string) {
  rawWrite(repo, "UPDATE streams SET status = 'merged' WHERE id = ?", id);
  rawWrite(
    repo,
    "INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-12-09T01:00:00.000Z', 'owner', 'owner.action', ?)",
    JSON.stringify({ action: "stream.merged", argv: ["stream", "update", id, "--status", "merged"] }),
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
      expect(found[0]!.what).toMatch(/stream x stays merged, not back to open: stream y took its branch orchid\/w/);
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
      expect(found[0]!.what).toContain(`stream x stays merged, not back to open: stream y took its place ${w}`);
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });
});
