import { describe, expect, it } from "vitest";
import { importSpecifier, importSpecifiers, reExportSpecifiers, resolveImport } from "../../src/maintenance/imports.js";

describe("shared import reading", () => {
  it("finds every kind of import specifier", () => {
    expect(importSpecifier(`import { a } from "./a.js";`)).toBe("./a.js");
    expect(importSpecifier(`const m = await import("./lazy.js");`)).toBe("./lazy.js");
    expect(importSpecifier(`const x = require('pkg');`)).toBe("pkg");
    expect(importSpecifier(`import "./side.css";`)).toBe("./side.css");
    expect(importSpecifier(`const s = "from './nowhere'";`)).toBeUndefined();
    expect(importSpecifiers(`import a from "pkg"; import b from "./b.js";\nexport { c } from "../c.js";\n`)).toEqual(["pkg", "./b.js", "../c.js"]);
  });

  it("finds re-exports, the type-only ones included", () => {
    const text = [`export * from "./a.js";`, `export * as b from "./b.js";`, `export { c, d } from "./c.js";`, `export type { E } from "./e.js";`, `export type * from "./f.js";`, `import { g } from "./g.js";`, `export { h };`].join("\n");
    expect(reExportSpecifiers(text)).toEqual(["./a.js", "./b.js", "./c.js", "./e.js", "./f.js"]);
  });

  it("resolves a relative import against any file check: .js to .ts, a folder to its index", () => {
    const files = new Set(["src/a.ts", "src/ui/index.tsx", "src/plain.js"]);
    const has = (f: string) => files.has(f);
    expect(resolveImport("src/b.ts", "./a.js", has)).toBe("src/a.ts");
    expect(resolveImport("src/x/b.ts", "../ui", has)).toBe("src/ui/index.tsx");
    expect(resolveImport("src/b.ts", "./plain.js", has)).toBe("src/plain.js");
    expect(resolveImport("src/b.ts", "./missing.js", has)).toBeUndefined();
    expect(resolveImport("src/b.ts", "pkg", has)).toBeUndefined();
    // The caller's extension list limits the candidates.
    expect(resolveImport("src/x/b.ts", "../ui", has, [".ts"], [".ts", ".js"])).toBeUndefined();
  });
});
