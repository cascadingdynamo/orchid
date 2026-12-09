import { mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LineDisk, STEADY } from "../../src/authority/line-disk.js";
import { spellings } from "../../src/authority/real-path.js";
import { shq, tempDir } from "../helpers.js";

/**
 * Guard (#317 class 1, #226 round 19): every question about what a line does to a path (disturbed,
 * relinked, linked, where a link it makes leads) is asked through ONE entry point, DiskView.at, which
 * asks it of every spelling of the path: as written, and after each link on disk. Rounds 15 to 18
 * asked the raw questions of the path as written, and a link already on disk (`rr -> r`) led around
 * them. The raw questions are a private field of DiskView; this guard fails if code outside
 * line-disk.ts names them, so none can come back as a method or helper asked of one spelling.
 */

const root = path.join(import.meta.dirname, "..", "..");
const sources = readdirSync(path.join(root, "src"), { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => path.posix.join("src", f.split(path.sep).join("/")));

describe("one entry point for every link question (#317 class 1, round 19)", () => {
  it("no code outside line-disk.ts asks a raw link question", () => {
    const raw = /\.(disturbed|relinked|linkedAt|through)\s*\(/;
    const found = sources
      .filter((f) => f !== "src/authority/line-disk.ts")
      .flatMap((f) =>
        readFileSync(path.join(root, f), "utf8")
          .split("\n")
          .flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && raw.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])),
      );
    expect(found).toEqual([]);
  });

  it("a view has no raw question to call, only at()", () => {
    const view = new LineDisk("ln -s .claude r && cp a b", "/r").any();
    for (const name of ["disturbed", "relinked", "linkedAt", "through"]) expect(name in view, name).toBe(false);
    expect(typeof view.at).toBe("function");
  });

  it("spells a path through each link on disk, a dangling one too", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "q"));
    symlinkSync("r", path.join(dir, "rr"));
    symlinkSync("q", path.join(dir, "qq"));
    symlinkSync("../rr", path.join(dir, "q", "up"));
    const all = spellings(path.join(dir, "qq", "up", "x"));
    expect(all[0]).toBe(path.join(dir, "qq", "up", "x"));
    expect(all.map((s) => path.resolve(s))).toContain(path.join(dir, "r", "x"));
    expect(all.map((s) => path.resolve(s))).toContain(path.join(dir, "rr", "x"));
  });

  it("asks every question of every spelling: a link on disk to a name the line makes", () => {
    const dir = tempDir();
    symlinkSync("r", path.join(dir, "rr"));
    const view = new LineDisk(`ln -s .claude r && cp a ${shq(dir)}/rr/x`, dir).any();
    const at = view.at(path.join(dir, "rr", "settings.json"));
    expect(at.linked).toBe(true);
    expect(at.relinked).toBe(true);
    expect(at.disturbed).toBe(true);
    // A command's own names count under every spelling: the cp writes rr/x, which is r/x.
    const cp = new LineDisk("cp a rr/x", dir).any();
    expect(cp.at(path.join(dir, "r")).disturbed).toBe(true);
    expect(cp.at(path.join(dir, "q")).disturbed).toBe(false);
    expect(STEADY.at(path.join(dir, "rr", "x")).linked).toBe(false);
  });
});
