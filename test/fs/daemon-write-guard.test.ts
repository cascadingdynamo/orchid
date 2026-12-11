import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#333, #273; part of #317, class 2): the daemon writes where an agent could have left a
 * link (an agent's place, the protected files, a place's .git/info/exclude) only through
 * src/fs/daemon-write.ts, which never follows one. A write through an fs call that follows a link
 * in those modules fails here, and so does a new caller of the protected writers that is not
 * listed, so someone looks at where it writes.
 */
const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const code = (file: string) =>
  readFileSync(path.join(SRC, file), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

/** The modules that write into places agents can write: every write goes through the helper. */
const WRITERS = ["fs/daemon-write.ts", "authority/protected-write.ts", "git/admin.ts"];

/**
 * fs calls that follow a link at the name or on the way: a write to a path (`writeFileSync(` with a
 * path, not a descriptor), appends, copies, streams, and a recursive mkdir. `openSync` is the
 * helper's own, with O_NOFOLLOW, checked below.
 */
const FOLLOWS = /\b(writeFileSync|appendFileSync|copyFileSync|cpSync|createWriteStream|writeFile|appendFile|copyFile)\(|\bmkdirSync\([^)]*recursive/;

/** Who may call the protected writers, by module: each writes under a root it names. */
const PROTECTED_CALLERS = ["authority/after-edit.ts", "authority/watch.ts", "init.ts", "setup/adopt.ts", "setup/wizard.ts", "skills/manage.ts", "attribution/attribution.ts", "streams/generated.ts", "backup/snapshot.ts"];

describe("the daemon's writes where agents can write never follow a link (#333, #273)", () => {
  it("knows a link-following write when it sees one", () => {
    expect(FOLLOWS.test(`writeFileSync(path.join(dir, f), empty);`)).toBe(true);
    expect(FOLLOWS.test(`mkdirSync(dir, { recursive: true });`)).toBe(true);
    expect(FOLLOWS.test(`copyFileSync(from, tmp, fsConstants.COPYFILE_EXCL)`)).toBe(true);
    expect(FOLLOWS.test(`replaceFile(file, text, root);`)).toBe(false);
    expect(FOLLOWS.test(`mkdirSync(at);`)).toBe(false);
  });

  it("writes in those modules only through src/fs/daemon-write.ts", () => {
    const found = WRITERS.flatMap((f) => code(f).filter((l) => FOLLOWS.test(l)).map((l) => `${f}: ${l.trim()}`));
    expect(found).toEqual([]);
  });

  it("opens a file to write only in the helper, and never without O_NOFOLLOW and O_EXCL", () => {
    const opens = files(SRC).flatMap((f) => code(rel(f)).filter((l) => /\bopenSync\(/.test(l) && /O_WRONLY|O_RDWR|O_CREAT|"w|'w/.test(l)).map((l) => ({ file: rel(f), line: l.trim() })));
    const inWriters = opens.filter((o) => WRITERS.includes(o.file));
    // replaceFile's, and writeTreeAt's (a name in a folder open on a descriptor, #537 re-review).
    expect(inWriters.map((o) => o.file)).toEqual(["fs/daemon-write.ts", "fs/daemon-write.ts"]);
    for (const o of inWriters) expect(o.line).toMatch(/O_NOFOLLOW/), expect(o.line).toMatch(/O_EXCL/);
  });

  it("renames over a name only after checking its folders again", () => {
    const lines = code("fs/daemon-write.ts");
    const rename = lines.findIndex((l) => /\brenameSync\(/.test(l));
    const again = lines.findIndex((l) => /\bcheckAgain\(dir/.test(l));
    expect(again).toBeGreaterThan(-1);
    expect(again).toBeLessThan(rename);
    // The one other rename is writeTreeAt's, from a name to a name inside one folder held open on a
    // descriptor (/proc/self/fd), which no link swapped in can redirect.
    const renames = lines.filter((l) => /\brenameSync\(/.test(l));
    expect(renames).toHaveLength(2);
    expect(renames[1]).toMatch(/renameSync\(at\(fd, tmp\), at\(fd, name\)\)/);
  });

  it("lists every caller of the protected writers", () => {
    const callers = files(SRC)
      .map(rel)
      .filter((f) => !WRITERS.includes(f) && code(f).some((l) => /\b(writeProtected|restoreFile|removeProtected|replaceFile|safeFolder|removeName)\(/.test(l)));
    expect(callers.sort()).toEqual([...PROTECTED_CALLERS].sort());
  });
});
