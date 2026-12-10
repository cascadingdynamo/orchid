import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DocArea } from "../../src/docs/docs-config.js";
import { GATE_PRIMITIVES, gateUses, gateUsers, isSecurityCode, reviewGaps, SECURITY_CODE } from "../../src/docs/review-coverage.js";
import { ownsPath } from "../../src/streams/next.js";

/**
 * Security-review coverage (#340, part of #317). Code that feeds a security or authority decision
 * (SECURITY_CODE) is held for a blind review before merge only when an area of docs/doc-map.json
 * marked `"review": "before-merge"` owns it, and a file in no area is held by nothing. The map is
 * read from disk and src/ is walked, so a new file or a new area is checked without touching this test.
 * The hand-kept list is backed by a derived rule: a file that imports a gate primitive
 * (GATE_PRIMITIVES) or compares with the owner's id is security code too.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const areas = (JSON.parse(readFileSync(path.join(root, "docs/doc-map.json"), "utf8")) as { areas: DocArea[] }).areas;
const srcFiles = (readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
  .filter((d) => d.isFile())
  .map((d) => path.relative(root, path.join(d.parentPath, d.name)).split(path.sep).join("/"))
  .sort();
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
/** Security files outside src/ (plugin hooks, the reviewer's brief, this test, package files). */
const otherSecurity = tracked.filter((f) => !f.startsWith("src/") && isSecurityCode(f));
const users = gateUsers(srcFiles.filter((f) => f.endsWith(".ts")).map((file) => ({ file, text: readFileSync(path.join(root, file), "utf8") })));

describe("security-review coverage of Orchid's own doc map", () => {
  it("walks src/", () => {
    expect(srcFiles.length).toBeGreaterThan(100);
    expect(srcFiles).toContain("src/shell/shell.ts");
  });

  it("puts every src/ file in some area", () => {
    expect(reviewGaps(areas, srcFiles).unmapped).toEqual([]);
  });

  it("holds every file that feeds a security decision in a before-merge area", () => {
    expect(reviewGaps(areas, [...srcFiles, ...otherSecurity]).unheld).toEqual([]);
  });

  it("holds every file that uses a gate primitive in a before-merge area", () => {
    expect(users.size).toBeGreaterThan(10);
    expect(users.get("src/actors/owner-state.ts")).toContain("src/authority/owner-only.ts:requireOwner");
    expect(users.get("src/discord/control.ts")).toContain("ownerId comparison");
    const unheld = reviewGaps(areas, [], SECURITY_CODE, users.keys()).unheld;
    expect(unheld.map((f) => `${f}: ${users.get(f)!.join(", ")}`)).toEqual([]);
  });

  it("holds the files outside src/ that can switch checks off", () => {
    for (const f of ["plugin/hooks/hooks.json", "plugin/agents/blind-reviewer.md", "test/docs/review-coverage.test.ts", "package.json", "package-lock.json"]) expect(otherSecurity).toContain(f);
  });

  it("names primitives that exist, each with a reason", () => {
    for (const p of GATE_PRIMITIVES) {
      expect(p.why.trim()).not.toBe("");
      const text = readFileSync(path.join(root, p.module), "utf8");
      for (const n of p.names) expect(new RegExp(`export\\s+(?:const|(?:async\\s+)?function|class)\\s+${n}\\b`).test(text), `${p.module} exports ${n}`).toBe(true);
    }
  });

  it("fails when an owner check lands in a file of a plain area (mutation)", () => {
    const file = "src/streams/board.ts";
    const mutated = `import { requireOwner } from "../authority/index.js";\n${readFileSync(path.join(root, file), "utf8")}\nrequireOwner(who, "pause");\n`;
    const mutant = gateUsers([{ file, text: mutated }]);
    expect(mutant.get(file)).toEqual(["src/authority/owner-only.ts:requireOwner"]);
    expect(reviewGaps(areas, [file], SECURITY_CODE, mutant.keys()).unheld).toEqual([file]);
  });

  it("says why for every entry, and every entry names code that exists", () => {
    for (const entry of SECURITY_CODE) {
      expect(entry.why.trim(), entry.code.join(", ")).not.toBe("");
      for (const glob of entry.code) expect(tracked.some((f) => ownsPath([glob], f)) || srcFiles.some((f) => ownsPath([glob], f)), `${glob} matches no file`).toBe(true);
    }
  });
});

describe("reviewGaps", () => {
  const set = [{ code: ["src/auth/**"], why: "who may do what" }];
  const held: DocArea = { name: "auth", code: ["src/auth/**"], docs: [], review: "before-merge" };

  it("finds a security file whose only area isn't held", () => {
    const loose: DocArea = { name: "auth", code: ["src/auth/**"], docs: [] };
    expect(reviewGaps([loose], ["src/auth/check.ts"], set)).toEqual({ unmapped: [], unheld: ["src/auth/check.ts"] });
  });

  it("finds a security file in no area as both unmapped and unheld", () => {
    expect(reviewGaps([], ["src/auth/new.ts"], set)).toEqual({ unmapped: ["src/auth/new.ts"], unheld: ["src/auth/new.ts"] });
  });

  it("finds any other file in no area", () => {
    expect(reviewGaps([held], ["src/auth/check.ts", "src/board/new.ts"], set)).toEqual({ unmapped: ["src/board/new.ts"], unheld: [] });
  });

  it("is satisfied by any one held area, beside unheld ones", () => {
    const docs: DocArea = { name: "docs", code: ["src/**"], docs: [] };
    expect(reviewGaps([docs, held], ["src/auth/check.ts"], set)).toEqual({ unmapped: [], unheld: [] });
  });

  it("finds a new area that takes a security file without the hold, when no held area owns it", () => {
    const narrowHeld: DocArea = { name: "auth", code: ["src/auth/check.ts"], docs: [], review: "before-merge" };
    const fresh: DocArea = { name: "tokens", code: ["src/auth/tokens.ts"], docs: [] };
    expect(reviewGaps([narrowHeld, fresh], ["src/auth/check.ts", "src/auth/tokens.ts"], set).unheld).toEqual(["src/auth/tokens.ts"]);
  });
});

describe("gateUses", () => {
  it("reads named, renamed, namespace, re-exported and dynamic imports, and skips type-only ones", () => {
    const f = "src/x/a.ts";
    expect(gateUses(f, `import { actor as callerOf, agentPath } from "../authority/index.js";`)).toEqual(["src/authority/actor.ts:actor"]);
    expect(gateUses(f, `import * as auth from "../authority/owner-only.js";`)).toEqual(["src/authority/owner-only.ts:*"]);
    expect(gateUses(f, `export { ciVerdict } from "../github/ci.js";`)).toEqual(["src/github/ci.ts:ciVerdict"]);
    expect(gateUses(f, `const { keyMatches } = await import("../dashboard-access.js");`)).toEqual(["src/dashboard-access.ts:*"]);
    expect(gateUses(f, `import type { Actor } from "../authority/actor.js";\nimport { type Actor as A } from "../authority/actor.js";`)).toEqual([]);
    expect(gateUses(f, `import { execGit } from "../git/daemon-git.js";`)).toEqual([]);
  });

  it("finds a comparison with the owner's id either way round", () => {
    expect(gateUses("src/x/a.ts", "if (msg.authorId === this.options.ownerId) go();")).toEqual(["ownerId comparison"]);
    expect(gateUses("src/x/a.ts", "if (ownerId !== id) return;")).toEqual(["ownerId comparison"]);
    expect(gateUses("src/x/a.ts", "const o = { ownerId: env.ID };")).toEqual([]);
  });

  it("doesn't count the module that defines a primitive, or its barrel", () => {
    expect(gateUses("src/authority/index.ts", `export { requireOwner } from "./owner-only.js";`)).toEqual([]);
  });
});
