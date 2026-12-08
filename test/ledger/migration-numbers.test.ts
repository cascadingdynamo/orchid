import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "../../src/ledger/schema.js";

/**
 * A migration's number is its place in the list, and each is labelled `// N:` in schema.ts. Two
 * branches that each append "migration N" merge into two `// N:` labels with one of them really
 * N + 1: this fails until the branch merged second renumbers its own.
 */
describe("migration numbers (#256 review)", () => {
  it("label every migration after the first once, in order, up to the schema version", () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../src/ledger/schema.ts"), "utf8");
    const labels = [...src.matchAll(/^ {2}\/\/ (\d+): /gm)].map((m) => Number(m[1]));
    expect(new Set(labels).size, `a migration number appears twice: ${labels.join(", ")}`).toBe(labels.length);
    expect(labels).toEqual(Array.from({ length: SCHEMA_VERSION - 1 }, (_, i) => i + 2));
  });
});
