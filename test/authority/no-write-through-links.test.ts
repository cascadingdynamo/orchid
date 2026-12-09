import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dir = path.join(import.meta.dirname, "..", "..", "src", "authority");
const code = (file: string) =>
  readFileSync(path.join(dir, file), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

const WRITES = /\b(writeFile|writeFileSync|appendFileSync|renameSync|rename|openSync|copyFileSync|createWriteStream|mkdirSync|rmSync|unlinkSync|symlinkSync|linkSync|truncateSync)\b/;

describe("the daemon never writes through a symlink (#317)", () => {
  const users = readdirSync(dir).filter((f) => f.endsWith(".ts") && code(f).some((l) => /\b(realpath|readlink)(Sync)?\b/.test(l)));

  it("only three files look at where a link leads", () => {
    // real-path.ts judges where an agent's path really goes (read only); git-repo.ts reads a symlinked
    // HEAD as git does when it finds a repository (read only); protected-write.ts words the owner's notice.
    expect(users.sort()).toEqual(["git-repo.ts", "protected-write.ts", "real-path.ts"]);
  });

  it("real-path.ts and git-repo.ts, which read links to judge a path, have no way to write", () => {
    expect(code("real-path.ts").filter((l) => WRITES.test(l))).toEqual([]);
    expect(code("git-repo.ts").filter((l) => WRITES.test(l))).toEqual([]);
  });

  it("protected-write.ts reads a link only in linkTarget, and its write calls never take a link or its target", () => {
    const lines = code("protected-write.ts");
    expect(lines.filter((l) => /readlink(Sync)?\(/.test(l))).toHaveLength(1);
    expect(lines.filter((l) => /realpath/.test(l))).toEqual([]);
    expect(lines.filter((l) => WRITES.test(l) && /\b(link|target|linkTarget)\b/.test(l))).toEqual([]);
  });
});
