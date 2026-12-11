import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makePlace } from "../../src/git/daemon-git.js";
import { bringBackStreams } from "../../src/streams/bring-back.js";
import { git, tempRepo, testLedger } from "../helpers.js";

const commitIn = (place: string, file: string) => {
  writeFileSync(path.join(place, file), `${file}\n`);
  git(place, "-c", "core.hooksPath=/dev/null", "add", file);
  git(place, "-c", "core.hooksPath=/dev/null", "-c", "user.name=a", "-c", "user.email=a@x", "commit", "-qm", file);
  return git(place, "rev-parse", "HEAD").trim();
};

function setup() {
  const repo = tempRepo();
  const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  ledger.addStream({ id: "s1", lane: "feature", branch: "orchid/s1", worktree: place });
  return { repo, place, ledger, alternates: path.join(place, ".git", "objects", "info", "alternates") };
}

describe("bringing streams' commits back into the main repository (#537)", () => {
  it("brings a stream back through the sandbox's empty alternates placeholder", () => {
    const t = setup();
    writeFileSync(t.alternates, "");
    const sha = commitIn(t.place, "a.txt");
    const told: string[] = [];
    expect(bringBackStreams(t.ledger, t.repo, "main", (l) => told.push(l))).toEqual({ brought: ["s1"], problems: [] });
    expect(git(t.repo, "rev-parse", "refs/heads/orchid/s1").trim()).toBe(sha);
    expect(told).toEqual([]);
  });

  it("says a stream it can't bring back, naming it and the cause, once per cause; again after it worked", () => {
    const t = setup();
    commitIn(t.place, "a.txt");
    writeFileSync(t.alternates, "/elsewhere/.git/objects\n");
    const told: string[] = [];
    const pass = () => bringBackStreams(t.ledger, t.repo, "main", (l) => told.push(l));
    const first = pass();
    expect(first.brought).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^Stream s1's commits can't reach the main repository: Orchid runs no git in .*alternates borrows objects from elsewhere\. Its branch orchid\/s1 there stays where it was/);
    expect(t.ledger.listEvents({ kind: "stream.bring_back_failed" })).toHaveLength(1);
    // The same cause again: nothing new to say.
    pass();
    pass();
    expect(told).toHaveLength(1);
    expect(t.ledger.listEvents({ kind: "stream.bring_back_failed" })).toHaveLength(1);
    // Fixed: it comes back, and a later failure is said again.
    writeFileSync(t.alternates, "");
    const sha = git(t.place, "rev-parse", "HEAD").trim();
    expect(pass().brought).toEqual(["s1"]);
    expect(git(t.repo, "rev-parse", "refs/heads/orchid/s1").trim()).toBe(sha);
    writeFileSync(t.alternates, "/elsewhere/.git/objects\n");
    pass();
    expect(told).toHaveLength(2);
  });

  it("says a branch the clone no longer has", () => {
    const t = setup();
    git(t.place, "branch", "-q", "-m", "orchid/s1", "renamed");
    const told: string[] = [];
    expect(bringBackStreams(t.ledger, t.repo, "main", (l) => told.push(l)).brought).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^Stream s1's commits can't reach the main repository: git could not fetch orchid\/s1 from .*s1 \(fatal: couldn't find remote ref refs\/heads\/orchid\/s1\)\./);
  });

  it("leaves a failure unsaid for a caller that can't pass it on, so the next one that can says it", () => {
    const t = setup();
    writeFileSync(t.alternates, "/elsewhere/.git/objects\n");
    expect(bringBackStreams(t.ledger, t.repo, "main")).toEqual({ brought: [], problems: [] });
    expect(t.ledger.listEvents({ kind: "stream.bring_back_failed" })).toEqual([]);
    const told: string[] = [];
    bringBackStreams(t.ledger, t.repo, "main", (l) => told.push(l));
    expect(told).toHaveLength(1);
  });
});
