import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { programHardLinks, programWrites, WRITERS, type Arg } from "../../src/authority/writes.js";
import { knownIdentity } from "../same-file.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#317 class 1, #226 round 20): whether a command makes a link is the table's answer
 * (writes.ts Written.link, programHardLinks), never a program's name compared elsewhere. Round 19's
 * review found `find . -exec ln -s .claude r \; && cp evil r/settings.json` writing settings.json:
 * the table returned find's inner names, but line-disk.ts decided "makes links" from the outer name.
 *
 * - No authority module, and not the callback, compares a program's name with a link maker's.
 * - Table-driven, on disk: every program of the table is run for real with the options that may make
 *   a link; wherever one appears, its names carry the mark, directly and under every runner the table
 *   reads (find -exec, -execdir, -ok, -okdir).
 */

const root = path.join(import.meta.dirname, "..", "..");
const LINK_MAKERS = "ln|cp|mv|rsync";
/** A comparison of a word with a link maker's name, either way round, or a list of them asked for one. */
const COMPARES = new RegExp(`[=!]==\\s*"(${LINK_MAKERS})"|"(${LINK_MAKERS})"\\s*[=!]==|\\[[^\\]]*"(${LINK_MAKERS})"[^\\]]*\\]\\.(includes|indexOf)\\(|new Set\\(\\[[^\\]]*"(${LINK_MAKERS})"`);

/**
 * Comparisons that decide something other than link-making, each with why. destructive.ts decides what
 * a command destroys (an overwrite, --delete); permissions.ts's cpDestination finds the word cp writes,
 * which it follows no link in, for the follow-links refusal.
 */
const OTHER_QUESTIONS: [file: string, line: RegExp][] = [
  ["src/authority/destructive.ts", /name === "rsync" && \(?(unlisted \|\| )?args\.some\(\(a\) => a\.startsWith\("--delete"\)/],
  ["src/authority/destructive.ts", /\(name === "mv" \|\| name === "cp"\) && !noClobber\(/],
  ["src/authority/destructive.ts", /^const isCp = name === "cp";$/],
  ["src/authority/destructive.ts", /^const moves = \(name/],
  ["src/authority/destructive.ts", /^if \(unlisted && \(\(BLIND\.has\(name\)/],
  ["src/authority/destructive.ts", /^const copies = hidden >= 0 && name === "cp"/],
  ["src/authority/destructive.ts", /if \(name === "mv"\) for \(const w of p\.slice\(0, -1\)\)/],
  ["src/supervisor/permissions.ts", /programName\(words\[0\] \?\? ""\) !== "cp" \|\| words\.length < 3/],
  ["src/authority/destructive.ts", /^const DELETERS = new Set\(/],
  // git's own subcommands (`git mv`), not programs.
  ["src/authority/bash.ts", /^const TREE_WRITERS = new Set\(\["checkout"/],
  ["src/authority/bash.ts", /^const CHECKOUT_FAMILY = new Set\(\["checkout"/],
  // Recursive readers that read only the operands they are given (round 11).
  ["src/supervisor/permissions.ts", /^const NEEDS_OPERANDS = new Set\(\["cp", "rsync"\]\);/],
  // The restricted-mode list of programs that write a file, which refuses them all alike.
  ["src/supervisor/restricted.ts", /^const WRITERS = new Set\(\["cp", "mv", "install", "ln", "rsync"/],
];

const files = [
  ...readdirSync(path.join(root, "src", "authority")).map((f) => `src/authority/${f}`),
  "src/supervisor/permissions.ts",
  "src/supervisor/readonly.ts",
  "src/supervisor/restricted.ts",
].filter((f) => f.endsWith(".ts") && f !== "src/authority/writes.ts");

/** Lines in `f` that compare a program's name with a link maker's, less the comparisons for other questions. */
function comparisons(f: string, text = readFileSync(path.join(root, f), "utf8")): string[] {
  return text.split("\n").flatMap((l, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(l) || !COMPARES.test(l)) return [];
    if (OTHER_QUESTIONS.some(([file, line]) => file === f && line.test(l.trim()))) return [];
    return [`${f}:${i + 1}: ${l.trim()}`];
  });
}

const args = (words: string[]): Arg[] => words.map((text) => ({ text, source: text }));

/** A scratch tree: plain files, links to a file and a folder, a folder, and a target folder. */
function scratch(): string {
  const dir = tempDir();
  mkdirSync(path.join(dir, "d"));
  mkdirSync(path.join(dir, "out"));
  for (const f of ["f", "f2", "d/g"]) writeFileSync(path.join(dir, f), `${f}\n`);
  symlinkSync("f", path.join(dir, "lk"));
  symlinkSync("d", path.join(dir, "dl"));
  return dir;
}

/** Every link in the tree: a symbolic link with where it leads, a file with more than one name with its identity. */
function links(dir: string): Set<string> {
  const out = new Set<string>();
  const visit = (rel: string) => {
    const st = lstatSync(path.join(dir, rel));
    if (st.isSymbolicLink()) out.add(`${rel} -> ${readlinkSync(path.join(dir, rel))}`);
    else if (st.isDirectory()) for (const name of readdirSync(path.join(dir, rel))) visit(path.join(rel, name));
    else if (st.nlink > 1) out.add(`${rel} #${knownIdentity(path.join(dir, rel), { lstat: true })}`);
  };
  for (const name of readdirSync(dir)) visit(name);
  return out;
}

/** The links `words` made, run for real in a fresh scratch tree. */
function made(words: string[]): string[] {
  const dir = scratch();
  const before = links(dir);
  spawnSync(words[0]!, words.slice(1), { cwd: dir, timeout: 10_000, stdio: "ignore", env: { ...process.env, HOME: dir, RSYNC_RSH: "false" } });
  return [...links(dir)].filter((l) => !before.has(l));
}

/**
 * Per program of the table, the lines run for real: every option that may make, copy or move a link
 * (round 17's lists), and a plain use. A program whose names Orchid can't tell (tar, patch) is the line
 * rule's "anywhere", not read here; one that writes no name it can link is run plain.
 */
const CASES: Record<string, string[][]> = {
  ln: [["-s", "f", "r"], ["f", "r"], ["-sf", "lk", "r"], ["-sr", "d", "out/r"], ["-s", "f", "out/"], ["-sT", "d", "r"], ["-sb", "f", "lk"]],
  cp: [["-s", "f", "r"], ["-P", "lk", "r"], ["-a", "lk", "r"], ["-d", "lk", "r"], ["-l", "f", "r"], ["-R", "dl", "r"], ["-sT", "f", "r"], ["-b", "f", "lk"], ["--preserve=links", "-R", "d", "r"], ["f", "r"]],
  mv: [["lk", "r"], ["-b", "f", "lk"], ["lk", "out/"], ["f", "r"]],
  rsync: [["-l", "lk", "r"], ["-a", "lk", "r"], ["-a", "dl", "r"], ["-H", "f", "r"], ["-b", "f", "lk"], ["f", "r"]],
  install: [["f", "r"], ["lk", "r"]],
  tee: [["r"]],
  rm: [["f"]],
  unlink: [["f"]],
  shred: [["f2"]],
  truncate: [["-s0", "f2"]],
  touch: [["r"]],
  mkdir: [["r"], ["-p", "out/r"]],
  dd: [["if=f", "of=r"]],
  sed: [["-i", "s/f/g/", "f2"]],
  perl: [["-i", "-pe", "s/f/g/", "f2"]],
  ed: [["f2"]],
  ex: [["-s", "f2"]],
  sort: [["-o", "r", "f"]],
  uniq: [["f", "r"]],
  find: [[".", "-maxdepth", "0", "-fprint", "r"]],
  // fd's commands carry their own marks through the same reading as find's (writes.ts fdRead); fd makes no link itself.
  fd: [],
  fdfind: [],
  tree: [["-o", "r"]],
  tar: [],
  gtar: [],
  bsdtar: [],
  zip: [["r.zip", "f"]],
  xxd: [["f", "r"]],
  patch: [],
};

/**
 * The options a source-and-target program is run with, on a relative link in another folder (d/rl ->
 * ../f) copied, moved or linked to out/r: a relocation leaves a link at out/r (or out/r/rl) whose text is
 * still `../f`, read from out/ now.
 */
const RELOCATE: Record<string, string[][]> = {
  ln: [[], ["-P"], ["-f"], ["-L"]],
  cp: [["-P"], ["-d"], ["-a"], ["-l"], ["-R"], ["--no-dereference"], ["-Pl"], []],
  mv: [[], ["-f"]],
  rsync: [["-l"], ["-a"], ["--links"], []],
  install: [[]],
};

/** The rest of the table, and why none puts a link's text in another folder. */
const NO_RELOCATION: Record<string, string> = {
  tee: "writes content", rm: "removes", unlink: "removes", shred: "writes content", truncate: "writes content", touch: "makes an empty file", mkdir: "makes a folder",
  dd: "writes content", sed: "writes content", perl: "writes content", ed: "writes content", ex: "writes content", sort: "writes content",
  uniq: "writes content", find: "a runner: its commands' marks are checked through RUNNERS", fd: "a runner: its command's marks come through the same reading (writes.ts fdRead)", fdfind: "fd, by its Debian name", tree: "writes content", zip: "writes an archive",
  xxd: "writes content",
  // Extracting may make any link: their names are unknown to the line rule (line-disk.ts NAMES_UNKNOWN, "anywhere"),
  // and the callback asks the owner before any extraction.
  tar: "extracts names Orchid can't tell", gtar: "extracts names Orchid can't tell", bsdtar: "extracts names Orchid can't tell", patch: "names Orchid can't tell",
};

/** Whether `words` put d/rl's text (`../f`) at a new name, run for real. */
function relocates(words: string[]): boolean {
  const dir = scratch();
  symlinkSync("../f", path.join(dir, "d", "rl"));
  spawnSync(words[0]!, words.slice(1), { cwd: dir, timeout: 10_000, stdio: "ignore", env: { ...process.env, HOME: dir, RSYNC_RSH: "false" } });
  return ["out/r", "out/r/rl"].some((rel) => {
    try {
      return lstatSync(path.join(dir, rel)).isSymbolicLink() && readlinkSync(path.join(dir, rel)) === "../f";
    } catch {
      return false;
    }
  });
}

/** The runners the table reads, around a command: find's four ways to run one. */
const RUNNERS = ["-exec", "-execdir", "-ok", "-okdir"].map((primary) => (inner: string[]) => [".", "-maxdepth", "0", primary, ...inner, ";"]);

const installed = (program: string) => process.platform !== "win32" && spawnSync("sh", ["-c", `command -v ${program}`], { stdio: "ignore" }).status === 0;

describe("whether a command makes a link is the table's answer (#317 class 1, round 20)", () => {
  it("no authority module, and not the callback, compares a program's name with a link maker's", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.flatMap((f) => comparisons(f))).toEqual([]);
  });

  it("the guard sees the comparisons round 19 made", () => {
    const old = ['  const copier = name === "cp" || name === "mv" || name === "rsync";', '  if (name === "ln") return x;', '  const hard = (name === "ln" && y) || ("cp" === name);', '  const L = new Set(["ln", "cp"]);'];
    for (const line of old) expect(comparisons("src/authority/line-disk.ts", line), line).toHaveLength(1);
  });

  it("covers every program of the table", () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(WRITERS).sort());
  });

  // Every program of the table, in turn, so each test stays short on a loaded machine.
  it.skipIf(process.platform === "win32").each(Object.keys(CASES).filter((p) => CASES[p]!.length > 0))("%s: every line that makes a link on disk carries the mark, directly and under every runner", (program) => {
    if (!installed(program)) return;
    const missing: string[] = [];
    let seen = 0;
    for (const words of CASES[program]!) {
      const found = made([program, ...words]);
      if (!found.length) continue;
      seen++;
      const line = `${program} ${words.join(" ")} (made ${found.join(", ")})`;
      const marked = (name: string, w: string[]) => {
        const writes = programWrites(name, args(w));
        // A refusal (a string) counts: the line rule reads it as writing anywhere.
        return typeof writes === "string" || writes.some((x) => x.link !== undefined);
      };
      if (!marked(program, words)) missing.push(line);
      for (const run of RUNNERS) if (!marked("find", run([program, ...words]))) missing.push(`find ${run([program, ...words]).join(" ")}`);
    }
    // The link makers do make links here: the guard is not vacuous for them.
    if (["ln", "cp", "mv", "rsync"].includes(program)) expect(seen, `${program}: the harness sees links`).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  // Round 20 review of 68723c39: a symbolic link's TEXT put in another folder is a link there, read from there.
  it.skipIf(process.platform === "win32").each(Object.keys(RELOCATE))("%s: every line that relocates a link on disk marks it, directly and under every runner", (program) => {
    if (!installed(program)) return;
    const missing: string[] = [];
    let seen = 0;
    for (const options of RELOCATE[program]!) {
      const words = [...options, "d/rl", "out/r"];
      if (!relocates([program, ...words])) continue;
      seen++;
      const marked = (name: string, w: string[]) => {
        const writes = programWrites(name, args(w));
        return typeof writes === "string" || writes.some((x) => x.link?.relocates === true);
      };
      if (!marked(program, words)) missing.push(`${program} ${words.join(" ")}`);
      for (const run of RUNNERS) if (!marked("find", run([program, ...words]))) missing.push(`find ${run([program, ...words]).join(" ")}`);
    }
    if (program !== "install") expect(seen, `${program}: the harness sees a relocated link`).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it("names every program of the table as one that may relocate a link or one that can't", () => {
    expect([...Object.keys(RELOCATE), ...Object.keys(NO_RELOCATION)].sort()).toEqual(Object.keys(WRITERS).sort());
  });

  it("carries ln's target and the hard links through find", () => {
    const [w] = programWrites("find", args([".", "-exec", "ln", "-s", ".claude", "r", ";"])) as Exclude<ReturnType<typeof programWrites>, string>;
    expect(w?.link).toMatchObject({ how: "link", target: { source: { text: ".claude" }, from: "link" } });
    expect(programHardLinks("find", args([".", "-exec", "ln", ".claude/settings.json", "h", ";"]))).toEqual([{ source: { text: ".claude/settings.json", source: ".claude/settings.json" } }]);
    expect(programHardLinks("find", args([".", "-execdir", "cp", "-l", "x", "h", ";"]))).toEqual([{ source: { text: "x", source: "x" }, unplaced: true }]);
    expect(programHardLinks("find", args([".", "-exec", "rsync", "--link-dest=dist", "a", "b", ";"]))).toEqual([{ source: { text: "dist", source: "dist" }, folder: true }]);
    // A copy with only options that make no link carries no mark, under find too.
    expect((programWrites("find", args([".", "-exec", "cp", "-v", "a", "r", ";"])) as { link?: unknown }[]).some((x) => x.link)).toBe(false);
  });
});
