import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyApproved, moveToArchive, requestArchive } from "../../src/archive/archive.js";
import { CaseCollisionError, findCaseCollision, refuseCaseCollisions } from "../../src/archive/case-collision.js";
import { OWNER } from "../../src/authority/index.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { applyAdopt, surveyProject, writeAdoptDrafts } from "../../src/setup/adopt.js";
import { FakeSessionProbe, git, onCleanup, tempRepo } from "../helpers.js";

function put(repo: string, rel: string, text = "x\n") {
  mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  writeFileSync(path.join(repo, rel), text);
}

/** Commit `rel`, then remove it from disk only: git still tracks it, the folder doesn't show it. */
function trackedOnly(repo: string, rel: string) {
  put(repo, rel);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: tracked");
  rmSync(path.join(repo, rel));
}

function project(repo: string) {
  const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
  onCleanup(() => p.close());
  return p;
}

const DAY = new Date("2026-12-05T10:00:00Z");

describe("case-only name collisions (#99)", () => {
  it("finds a case-only twin on disk or in git's index, in the name or a folder, and not the source itself", () => {
    const repo = tempRepo();
    put(repo, "docs/Context.md");
    expect(findCaseCollision(repo, "docs/context.md")).toMatchObject({ target: "docs/context.md", existing: "docs/Context.md", where: "disk" });
    expect(findCaseCollision(repo, "Docs/new.md")).toMatchObject({ existing: "docs", where: "disk" });
    expect(findCaseCollision(repo, "docs/Context.md")).toBeUndefined();
    expect(findCaseCollision(repo, "docs/other.md")).toBeUndefined();
    // A pure case-change rename: the only twin is the file being moved.
    expect(findCaseCollision(repo, "docs/context.md", { source: "docs/Context.md" })).toBeUndefined();

    trackedOnly(repo, "notes/Plan.md");
    expect(existsSync(path.join(repo, "notes/Plan.md"))).toBe(false);
    expect(findCaseCollision(repo, "notes/plan.md")).toMatchObject({ existing: "notes/Plan.md", where: "git" });
    expect(findCaseCollision(repo, "NOTES/x.md")).toMatchObject({ existing: "notes", where: "disk" });
    rmSync(path.join(repo, "notes"), { recursive: true, force: true });
    expect(findCaseCollision(repo, "NOTES/x.md")).toMatchObject({ existing: "notes", where: "git" });
    expect(findCaseCollision(repo, "notes/plan.md", { source: "notes/Plan.md" })).toBeUndefined();

    // Two files of one move that differ only in case.
    expect(() => refuseCaseCollisions(repo, [{ to: "out/A.md" }, { to: "out/a.md" }])).toThrow(/out\/a\.md and out\/A\.md differ only in letter case \(out\/A\.md is moving there too\)/);
  });

  it("refuses an archive move onto a case-only twin on disk, naming both paths, and moves nothing", () => {
    const repo = tempRepo();
    put(repo, "docs/old.md", "mine\n");
    put(repo, ".archive/2026-12-05/docs/Old.md", "archived earlier\n");
    const err = (() => {
      try {
        moveToArchive(repo, ["docs/old.md"], { reason: "finished", by: "worker" }, DAY);
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).toBeInstanceOf(CaseCollisionError);
    expect(err!.message).toMatch(/\.archive\/2026-12-05\/docs\/old\.md and \.archive\/2026-12-05\/docs\/Old\.md differ only in letter case \(\.archive\/2026-12-05\/docs\/Old\.md is on disk\)/);
    expect(readFileSync(path.join(repo, "docs/old.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(path.join(repo, ".archive/2026-12-05/docs/Old.md"), "utf8")).toBe("archived earlier\n");
  });

  it("refuses an archive move onto a case-only twin found only in git's index", () => {
    const repo = tempRepo();
    trackedOnly(repo, ".archive/2026-12-05/docs/Old.md");
    put(repo, "docs/old.md", "mine\n");
    expect(() => moveToArchive(repo, ["docs/old.md"], { reason: "finished", by: "worker" }, DAY)).toThrow(
      /\.archive\/2026-12-05\/docs\/old\.md and \.archive\/2026-12-05\/docs\/Old\.md differ only in letter case \(\.archive\/2026-12-05\/docs\/Old\.md is tracked by git\)/,
    );
    expect(existsSync(path.join(repo, "docs/old.md"))).toBe(true);
  });

  it("refuses the request before asking, and an approved move that would collide is recorded as blocked", () => {
    const repo = tempRepo();
    put(repo, "docs/old.md");
    const p = project(repo);
    const r = requestArchive(p.ledger, repo, { paths: ["docs/old.md"], reason: "the plan is finished", by: "worker" });
    const today = new Date().toISOString().slice(0, 10);
    put(repo, `.archive/${today}/docs/OLD.md`);
    p.ledger.answerQuestion(r.question!, "yes", OWNER);
    expect(applyApproved(p.ledger, repo)).toEqual([]);
    expect(existsSync(path.join(repo, "docs/old.md"))).toBe(true);
    const [after] = (JSON.parse(p.ledger.getSetting("archive.index")!) as string[]).map((id) => JSON.parse(p.ledger.getSetting(`archive.req:${id}`)!));
    expect(after).toMatchObject({ status: "blocked" });
    expect(after.blocked).toMatch(new RegExp(`\\.archive/${today}/docs/OLD\\.md`));

    put(repo, "docs/new2.md");
    put(repo, `.archive/${today}/docs/New2.md`);
    expect(() => requestArchive(p.ledger, repo, { paths: ["docs/new2.md"], reason: "the plan is finished", by: "worker" })).toThrow(/docs\/new2\.md and .*docs\/New2\.md differ only in letter case/);
    expect(p.ledger.listQuestions()).toHaveLength(1);
  });

  it("still archives a normal move", () => {
    const repo = tempRepo();
    put(repo, "docs/old.md", "old\n");
    put(repo, ".archive/2026-12-05/docs/other.md");
    expect(moveToArchive(repo, ["docs/old.md"], { reason: "finished", by: "worker" }, DAY)).toBe(".archive/2026-12-05");
    expect(readFileSync(path.join(repo, ".archive/2026-12-05/docs/old.md"), "utf8")).toBe("old\n");
  });

  it("refuses to apply adoption drafts onto a case-only twin on disk or in git, naming both, and copies nothing", () => {
    const disk = tempRepo();
    writeAdoptDrafts(disk, surveyProject(disk));
    put(disk, "roadmap.md", "# Mine\n");
    expect(() => applyAdopt(disk)).toThrow(/ROADMAP\.md and roadmap\.md differ only in letter case \(roadmap\.md is on disk\)/);
    expect(existsSync(path.join(disk, "orchid.config.json"))).toBe(false);

    const tracked = tempRepo();
    writeAdoptDrafts(tracked, surveyProject(tracked));
    trackedOnly(tracked, "Docs/guide.md");
    rmSync(path.join(tracked, "Docs"), { recursive: true, force: true });
    expect(() => applyAdopt(tracked)).toThrow(/docs\/.* and Docs differ only in letter case \(Docs is tracked by git\)/);
    expect(existsSync(path.join(tracked, "orchid.config.json"))).toBe(false);

    const fine = tempRepo();
    writeAdoptDrafts(fine, surveyProject(fine));
    expect(applyAdopt(fine).copied.sort()).toEqual(["ROADMAP.md", "docs/principles.md", "orchid.config.json"]);
  });

  it("refuses to write adoption drafts onto a case-only twin in .orchid/adopt", () => {
    const repo = tempRepo();
    put(repo, ".orchid/adopt/plan.md");
    expect(() => writeAdoptDrafts(repo, surveyProject(repo))).toThrow(/\.orchid\/adopt\/PLAN\.md and \.orchid\/adopt\/plan\.md differ only in letter case/);
  });
});
