import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { blockingDocFindings, docsConfig } from "../../src/docs/docs.js";
import { areaReachLines, checkHits, touchedAreas } from "../../src/docs/hits.js";
import { afterMerged } from "../../src/streams/merge.js";
import { git, tempRepo, testLedger } from "../helpers.js";

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}

const commit = (repo: string, msg = "chore: x") => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
};

async function orchid(cwd: string, argv: string[]) {
  const out: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH }, out: (t) => out.push(t), err: (t) => out.push(t), echoRuns: false });
  return { code, out: out.join("\n") };
}

const PARSER = {
  name: "parser",
  code: ["src/parser/**"],
  docs: ["docs/parser.md"],
  hits: [
    { area: "board", why: "the board shows parse errors as they come" },
    { path: "schema/config.json", why: "the parser reads its keys" },
  ],
  doesNotHit: ["export"],
};

function repoWithMap(areas: unknown[]) {
  const repo = tempRepo();
  write(repo, "docs/doc-map.json", JSON.stringify({ areas }, null, 2));
  write(repo, "docs/parser.md", "<!-- orchid:description The parser. -->\n# Parser\n");
  write(repo, "docs/board.md", "<!-- orchid:description The board. -->\n# Board\n");
  write(repo, "docs/export.md", "<!-- orchid:description The export. -->\n# Export\n");
  write(repo, "schema/config.json", "{}\n");
  write(repo, "README.md", "# App\n\n[Parser](docs/parser.md), [board](docs/board.md), [export](docs/export.md).\n");
  write(repo, "src/parser/index.ts", "export const a = 1;\n");
  write(repo, "src/board/index.ts", "export const b = 1;\n");
  write(repo, "src/export/index.ts", "export const c = 1;\n");
  commit(repo);
  return repo;
}

const board = { name: "board", code: ["src/board/**"], docs: ["docs/board.md"], doesNotHit: ["export"] };
const exporter = { name: "export", code: ["src/export/**"], docs: ["docs/export.md"] };

describe("hits and doesNotHit in the doc map (#100)", () => {
  it("accepts real areas and existing paths, and only advises on an area with neither list", () => {
    const repo = repoWithMap([PARSER, board, exporter]);
    const found = checkHits(repo, docsConfig(undefined));
    expect(blockingDocFindings(found)).toEqual([]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ advice: true, file: "docs/doc-map.json" });
    expect(found[0]!.message).toContain('"export"');
    expect(found[0]!.message).toContain("hits");
    expect(found[0]!.message).toContain("doesNotHit");
    // Several silent areas make one line naming them all, not one line each.
    const many = repoWithMap([PARSER, { ...board, doesNotHit: undefined }, exporter]);
    const advice = checkHits(many, docsConfig(undefined));
    expect(advice).toHaveLength(1);
    expect(advice[0]!.message).toMatch(/^2 areas say neither[\s\S]*"board", "export"/);
  });

  it("an unknown area or a missing path is an error that names it", () => {
    const repo = repoWithMap([
      { ...PARSER, hits: [{ area: "bord", why: "typo" }, { path: "schema/gone.json", why: "moved" }], doesNotHit: ["exports"] },
      board,
      exporter,
    ]);
    const broken = blockingDocFindings(checkHits(repo, docsConfig(undefined)));
    const text = broken.map((f) => f.message).join("\n");
    expect(broken).toHaveLength(3);
    expect(text).toContain('"bord"');
    expect(text).toContain('"schema/gone.json"');
    expect(text).toContain('"exports"');
    expect(broken.every((f) => f.file === "docs/doc-map.json" && f.line !== undefined)).toBe(true);
  });

  it("an entry needs exactly one of area or path, and a reason; an area can't both hit and not hit another", () => {
    const repo = repoWithMap([
      { ...PARSER, hits: [{ area: "board", path: "schema/config.json", why: "both" }, { area: "board" }, { area: "export", why: "x" }], doesNotHit: ["export"] },
      board,
      exporter,
    ]);
    const text = blockingDocFindings(checkHits(repo, docsConfig(undefined))).map((f) => f.message).join("\n");
    expect(text).toContain("one of area or path");
    expect(text).toContain("reason");
    expect(text).toContain('both hits and does not hit "export"');
  });

  it("docs check --strict fails on an unknown name and passes with advice alone", async () => {
    const repo = repoWithMap([PARSER, board, exporter]);
    const ok = await orchid(repo, ["docs", "check", "--strict"]);
    expect(ok.out.split("\n")[0]).toBe("Docs: nothing broken.");
    expect(ok.out).toMatch(/Advice \(never fails the check\):[\s\S]*"export" says neither/);
    expect(ok.code).toBe(0);
    write(repo, "docs/doc-map.json", JSON.stringify({ areas: [{ ...PARSER, doesNotHit: ["nowhere"] }, board, exporter] }));
    commit(repo);
    const bad = await orchid(repo, ["docs", "check", "--strict"]);
    expect(bad.out.split("\n")[0]).toContain('"nowhere"');
    expect(bad.code).toBe(1);
  });

  it("finds the areas a set of files or folders touches", () => {
    const areas = [PARSER, board, exporter];
    expect(touchedAreas(["src/parser/index.ts"], areas).map((a) => a.name)).toEqual(["parser"]);
    expect(touchedAreas(["src/parser/"], areas).map((a) => a.name)).toEqual(["parser"]);
    expect(touchedAreas(["src/parser/**"], areas).map((a) => a.name)).toEqual(["parser"]);
    expect(touchedAreas(["src/"], areas).map((a) => a.name)).toEqual(["parser", "board", "export"]);
    expect(touchedAreas(["src/parserx.ts", "README.md"], areas)).toEqual([]);
  });

  it("the review lines leave out a does-not-hit area the diff itself touches", () => {
    const alone = areaReachLines([PARSER], "review").join("\n");
    expect(alone).toMatch(/## Don't wander into these\n[\s\S]*- export \(a change in parser does not reach it\)/);
    const lines = areaReachLines([PARSER, exporter], "review").join("\n");
    expect(lines).toContain("board");
    expect(lines).not.toContain("Don't wander");
  });

  it("a malformed map never breaks a brief: bad entries are skipped there, and docs check reports them", async () => {
    const bad = [
      { name: "a", code: "src/a", docs: ["docs/parser.md"], hits: "abc", doesNotHit: "export" },
      { name: "b", code: ["src/b/**"], docs: ["docs/parser.md"], hits: [null, 7, { area: "board" }, { path: 3, why: "x" }, { area: "export", why: "kept" }], doesNotHit: [null, 4, "board"] },
      null,
      "c",
      { code: ["src/parser/**"] },
      PARSER,
      board,
      exporter,
    ] as never[];
    expect(touchedAreas(["src/a/x.ts", "src/b/x.ts", "src/parser/x.ts"], bad).map((a) => a.name)).toEqual(["b", "parser"]);
    const task = areaReachLines(bad, "task").join("\n");
    expect(task).toContain("also hits export: kept");
    expect(task).toContain("does not hit: board");
    expect(task).not.toContain("abc");
    expect(task).not.toContain("null");
    expect(() => areaReachLines(bad, "review")).not.toThrow();
    const repo = repoWithMap(bad);
    await orchid(repo, ["task", "add", "T1", "Parse config files"]);
    await orchid(repo, ["stream", "open", "parser", "--task", "T1", "--owns", "src/parser/**"]);
    const next = await orchid(repo, ["next"]);
    expect(next.out).toMatch(/^Continue stream parser with T1/);
    expect(next.out).toContain("board: the board shows parse errors as they come");
    const check = await orchid(repo, ["docs", "check", "--strict"]);
    expect(check.code).toBe(1);
    expect(check.out).toContain("hits is a list");
    expect(check.out).toContain("not an area entry");
  });
});

describe("briefs carry hits and doesNotHit (#100)", () => {
  it("the brief for a task in an area shows both lists", async () => {
    const repo = repoWithMap([PARSER, board, exporter]);
    await orchid(repo, ["task", "add", "T1", "Parse config files"]);
    expect((await orchid(repo, ["stream", "open", "parser", "--task", "T1", "--owns", "src/parser/**"])).out).toBe("parser: open");
    const next = await orchid(repo, ["next"]);
    expect(next.out).toMatch(/^Continue stream parser with T1/);
    expect(next.out).toContain("parser");
    expect(next.out).toContain("board: the board shows parse errors as they come");
    expect(next.out).toContain("schema/config.json: the parser reads its keys");
    expect(next.out).toMatch(/[Dd]oes not hit: export/);
  });

  it("the blind review prompt gets them as check these too and don't wander into these", async () => {
    const repo = repoWithMap([PARSER, board, exporter]);
    const start = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "orchid/parser");
    write(repo, "src/parser/index.ts", "export const a = 2;\n");
    commit(repo, "feat: parse more");
    git(repo, "checkout", "-q", "main");
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    ledger.addStream({ id: "parser", branch: "orchid/parser" });
    ledger.setSetting("stream.start:parser", start);
    ledger.addTask({ id: "T1", title: "Parse more", status: "done", stream_id: "parser" });
    ledger.updateStream("parser", { status: "merged" });
    afterMerged(ledger, "parser", repo);
    const brief = await orchid(repo, ["review", "brief", "parser"]);
    expect(brief.code).toBe(0);
    expect(brief.out).toMatch(/Check these too[\s\S]*board: the board shows parse errors as they come[\s\S]*schema\/config\.json: the parser reads its keys/);
    expect(brief.out).toMatch(/Don't wander into these[\s\S]*export/);
  });
});
