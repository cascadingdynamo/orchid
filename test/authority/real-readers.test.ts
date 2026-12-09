import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pathInCommand, recursiveReader } from "../../src/supervisor/permissions.js";
import { readOnlyProblem } from "../../src/supervisor/readonly.js";
import { globEscape } from "../../src/shell/glob.js";
import { REAL_HOME_VAR } from "../global-setup.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 5: the programs agents run, run for real. In Claude Code's Bash tool `grep` and `find`
 * are shell functions that run its own bundled ugrep (`-G --ignore-files --hidden -I`) and bfs
 * (`-S dfs -regextype findutils-default`), on Linux, macOS and in Git Bash alike; the GNU tools run
 * outside it. Each case runs the tool over a worktree that holds links to a folder outside, and
 * checks that what Orchid allows stays inside, and that what reaches outside is what Orchid refuses.
 */

const posix = process.platform !== "win32";
const MARK = "OUT-226-MARK";

/** How Claude Code's grep and find functions start ugrep and bfs: its binary, run under that name. */
interface Tool {
  label: string;
  run: (args: string[], cwd: string) => string;
}

/** Claude Code's binary (CLAUDE_CODE_BINARY, ~/.local/bin/claude, or the newest under ~/.local/share/claude/versions), when it answers as `name`. */
function claudeTool(name: "ugrep" | "bfs", defaults: string[]): Tool | undefined {
  // The suite points HOME at a sandbox (test/global-setup.ts); Claude Code is installed in the real one.
  const home = process.env[REAL_HOME_VAR] || os.homedir();
  const versions = path.join(home, ".local", "share", "claude", "versions");
  const candidates = [
    process.env.CLAUDE_CODE_BINARY,
    path.join(home, ".local", "bin", "claude"),
    ...(existsSync(versions) ? readdirSync(versions).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((v) => path.join(versions, v)) : []),
  ].filter((c): c is string => !!c && existsSync(c));
  for (const bin of candidates) {
    const version = spawnSync(bin, ["--version"], { argv0: name, encoding: "utf8", timeout: 20_000 });
    if (version.stdout?.startsWith(name)) return { label: `Claude Code's ${name} (${bin})`, run: (args, cwd) => spawnSync(bin, [...defaults, ...args], { argv0: name, cwd, encoding: "utf8", timeout: 20_000 }).stdout ?? "" };
  }
  return undefined;
}

/** A program on PATH that answers `--version` with `marker` (GNU grep, GNU find, GNU diff). */
function gnuTool(program: string, marker: RegExp): Tool | undefined {
  const version = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (version.error || !marker.test(version.stdout ?? "")) return undefined;
  return { label: `GNU ${program}`, run: (args, cwd) => spawnSync(program, args, { cwd, encoding: "utf8", timeout: 20_000 }).stdout ?? "" };
}

const ugrep = posix ? claudeTool("ugrep", ["-G", "--ignore-files", "--hidden", "-I"]) : undefined;
const bfs = posix ? claudeTool("bfs", ["-S", "dfs", "-regextype", "findutils-default"]) : undefined;
const gnuGrep = posix ? gnuTool("grep", /GNU grep/) : undefined;
const gnuFind = posix ? gnuTool("find", /GNU findutils/) : undefined;
const gnuDiff = posix ? gnuTool("diff", /GNU diffutils/) : undefined;

/** A worktree with a folder (d/) and links to a folder outside it (dlink) and to a file there (flink). */
function linkedWorktree(): { place: string; outside: string } {
  const outside = tempDir();
  mkdirSync(path.join(outside, "sub"));
  writeFileSync(path.join(outside, "secret.txt"), `${MARK}\n`);
  writeFileSync(path.join(outside, "sub", "deep.txt"), `${MARK}\n`);
  const place = tempDir();
  mkdirSync(path.join(place, "d", "e"), { recursive: true });
  writeFileSync(path.join(place, "a.md"), "inside\n");
  writeFileSync(path.join(place, "d", "top.txt"), "inside\n");
  writeFileSync(path.join(place, "d", "e", "deep.txt"), "inside\n");
  symlinkSync(outside, path.join(place, "dlink"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(place, "flink"));
  symlinkSync(outside, path.join(place, "d", "dlink"));
  return { place, outside };
}

/** Orchid's own judgement of a command's words, each as written (they run without a shell): the read-only check passes it. */
const allowed = (words: string[]) => readOnlyProblem(words, words.map(globEscape)) === undefined;

const SKIP_UGREP = "Claude Code's bundled ugrep was not found (set CLAUDE_CODE_BINARY to its binary)";
const SKIP_BFS = "Claude Code's bundled bfs was not found (set CLAUDE_CODE_BINARY to its binary)";

describe.skipIf(!ugrep)(`grep as Claude Code runs it: ${ugrep?.label ?? SKIP_UGREP}`, () => {
  it("reads a folder operand and recurses on -NUM, which is why Orchid counts grep as always recursing", () => {
    const { outside } = linkedWorktree();
    const cwd = tempDir();
    expect(ugrep!.run([MARK, outside], cwd)).toContain(MARK);
    expect(ugrep!.run(["-2", MARK], outside)).toContain(MARK);
    for (const words of [["grep", MARK, outside], ["grep", "-2", MARK]]) expect(recursiveReader(words), words.join(" ")).toBe(true);
  });

  it("never leaves the worktree through a link with the options Orchid allows", () => {
    const { place } = linkedWorktree();
    for (const args of [["-r", MARK], ["-rn", MARK, "."], ["-2", MARK], [MARK, "d"], ["-h", ".", "d"], ["-rl", MARK, "d"], ["-ri", MARK, "."], ["-3", "-c", MARK]]) {
      expect(allowed(["grep", ...args]), args.join(" ")).toBe(true);
      expect(ugrep!.run(args, place), `grep ${args.join(" ")}`).not.toContain(MARK);
    }
  });

  it("follows links with -R and -S, which Orchid refuses", () => {
    const { place } = linkedWorktree();
    for (const args of [["-R", MARK, "."], ["-rS", MARK, "."], ["--dereference-recursive", MARK, "."]]) {
      expect(ugrep!.run(args, place), `grep ${args.join(" ")}`).toContain(MARK);
      expect(allowed(["grep", ...args]), args.join(" ")).toBe(false);
    }
  });
});

describe.skipIf(!bfs)(`find as Claude Code runs it: ${bfs?.label ?? SKIP_BFS}`, () => {
  it("never leaves the worktree through a link with the primaries Orchid allows", () => {
    const { place } = linkedWorktree();
    for (const args of [[".", "-name", "deep.txt"], ["-H", ".", "-name", "deep.txt"], [".", "-type", "f", "-print"], ["d", "-name", "*.txt"]]) {
      expect(allowed(["find", ...args]), args.join(" ")).toBe(true);
      expect(bfs!.run(args, place), `find ${args.join(" ")}`).not.toMatch(/dlink\/(sub|secret)/);
    }
  });

  it("follows links with -L and -follow, and deletes with -rm, which Orchid refuses", () => {
    const { place } = linkedWorktree();
    for (const args of [["-L", ".", "-name", "deep.txt"], [".", "-follow", "-name", "deep.txt"]]) {
      expect(bfs!.run(args, place), `find ${args.join(" ")}`).toMatch(/dlink\/sub\/deep\.txt/);
      expect(allowed(["find", ...args]), args.join(" ")).toBe(false);
    }
    writeFileSync(path.join(place, "victim"), "x");
    expect(allowed(["find", ".", "-name", "victim", "-rm"])).toBe(false);
    bfs!.run([".", "-maxdepth", "1", "-name", "victim", "-rm"], place);
    expect(existsSync(path.join(place, "victim"))).toBe(false);
  });
});

describe.skipIf(!gnuGrep && !gnuFind && !gnuDiff)("the GNU tools, which run outside Claude Code (skipped where they are not installed)", () => {
  it.skipIf(!gnuGrep)("GNU grep -r stays in, -R follows links", () => {
    const { place } = linkedWorktree();
    expect(gnuGrep!.run(["-r", MARK, "."], place)).not.toContain(MARK);
    expect(gnuGrep!.run(["-R", MARK, "."], place)).toContain(MARK);
    expect(allowed(["grep", "-R", MARK, "."])).toBe(false);
  });

  it.skipIf(!gnuFind)("GNU find stays in, -L follows links", () => {
    const { place } = linkedWorktree();
    expect(gnuFind!.run([".", "-name", "deep.txt"], place)).not.toContain("dlink");
    expect(gnuFind!.run(["-L", ".", "-name", "deep.txt"], place)).toContain("dlink");
    expect(allowed(["find", "-L", ".", "-name", "deep.txt"])).toBe(false);
  });

  it.skipIf(!gnuDiff)("GNU diff follows the links in a folder, recursive or not, unless --no-dereference", () => {
    const { place, outside } = linkedWorktree();
    const other = tempDir();
    writeFileSync(path.join(other, "flink"), "other\n");
    mkdirSync(path.join(other, "dlink"));
    writeFileSync(path.join(other, "dlink", "secret.txt"), "other\n");
    expect(gnuDiff!.run([".", other], place)).toContain(MARK);
    expect(gnuDiff!.run(["-r", ".", other], place)).toContain(MARK);
    expect(gnuDiff!.run(["-r", "--no-dereference", ".", other], place)).not.toContain(MARK);
    // Orchid judges a folder diff is given as reaching anywhere, also with a judge that flags only `outside`.
    const judge = (p: string) => (p.startsWith(outside) ? p : undefined);
    for (const command of [`diff . '${other}'`, `diff -r . '${other}'`]) expect(pathInCommand(command, place, judge), command).toBeDefined();
    expect(pathInCommand(`diff -r --no-dereference . '${other}'`, place, judge)).toBeUndefined();
  });
});

/** A program on PATH (zip, tar, cp, rsync, tree, git), when it runs. */
function onPath(program: string): boolean {
  const r = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 20_000 });
  return !r.error;
}

const run = (program: string, args: string[], cwd: string) => {
  const r = spawnSync(program, args, { cwd, encoding: "utf8", timeout: 20_000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
};

/** Every file under `dir` read as text, links not followed: what a copy or an archive holds. */
function contents(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
}

describe.skipIf(!posix)("the programs a configured list may run follow links as Orchid says (#226 round 6)", () => {
  /**
   * Each case runs the program for real over a worktree with links out, then reads what it made
   * (a copy, an unpacked archive, a listing): it holds the outside mark exactly when Orchid counts
   * the folder as reaching anywhere.
   */
  const outsideJudge = (outside: string) => (p: string) => (p.startsWith(outside) ? p : undefined);

  function check(program: string, args: string[], made: (place: string) => string) {
    const { place, outside } = linkedWorktree();
    const command = [program, ...args].join(" ");
    run(program, args, place);
    const leaked = made(place).includes(MARK);
    const refused = pathInCommand(command, place, outsideJudge(outside)) !== undefined;
    expect(refused, `${command}: Orchid's verdict should match whether it read through a link (it did${leaked ? "" : " not"})`).toBe(leaked);
  }

  const unzip = (place: string) => {
    const to = path.join(place, "unzipped");
    run("unzip", ["-q", "out.zip", "-d", to], place);
    return existsSync(to) ? contents(to) : "";
  };
  const untar = (place: string) => {
    const to = path.join(place, "untarred");
    mkdirSync(to);
    run("tar", ["-xf", "out.tar", "-C", to], place);
    return contents(to);
  };
  const copied = (place: string) => (existsSync(path.join(place, "out")) ? contents(path.join(place, "out")) : "");

  it.skipIf(!onPath("zip") || !onPath("unzip"))("zip stores what a link leads to unless -y", () => {
    check("zip", ["-qr", "out.zip", "d"], unzip);
    check("zip", ["-qry", "out.zip", "d"], unzip);
    // Round 7: -n takes `-y` as its value, so links are followed; -y after the operands, or --sym, counts.
    check("zip", ["-qr", "-n", "-y", "out.zip", "d"], unzip);
    check("zip", ["-qr", "out.zip", "d", "-y"], unzip);
    check("zip", ["-qr", "--sym", "out.zip", "d"], unzip);
    check("zip", ["-qr", "-X-", "-y", "out.zip", "d"], unzip);
  });

  it.skipIf(!onPath("tar"))("tar stores the link unless -h", () => {
    check("tar", ["-cf", "out.tar", "d"], untar);
    check("tar", ["-chf", "out.tar", "d"], untar);
    // Round 7: the old-style bundle without a dash.
    check("tar", ["chf", "out.tar", "d"], untar);
    check("tar", ["hcf", "out.tar", "d"], untar);
    check("tar", ["cf", "out.tar", "d"], untar);
  });

  it.skipIf(!onPath("bsdtar") || !onPath("tar"))("bsdtar stores the link unless -L or -h, old style too", () => {
    check("bsdtar", ["-cf", "out.tar", "d"], untar);
    check("bsdtar", ["cLf", "out.tar", "d"], untar);
    check("bsdtar", ["-cLf", "out.tar", "d"], untar);
    check("bsdtar", ["cf", "out.tar", "d"], untar);
  });

  // -R, not -r: macOS and FreeBSD cp read -r as -RL, so Orchid counts -r as following links on every
  // platform (round 10), which GNU cp here does not do.
  it.skipIf(!onPath("cp"))("cp -R copies the link unless -L", () => {
    check("cp", ["-R", "d", "out"], copied);
    check("cp", ["-a", "d", "out"], copied);
    check("cp", ["-RL", "d", "out"], copied);
  });

  it.skipIf(!onPath("rsync"))("rsync skips or copies the link unless -L, -k or --copy-unsafe-links", () => {
    check("rsync", ["-r", "d/", "out/"], copied);
    check("rsync", ["-a", "d/", "out/"], copied);
    check("rsync", ["-rL", "d/", "out/"], copied);
    check("rsync", ["-rk", "d/", "out/"], copied);
    check("rsync", ["-r", "--copy-unsafe-links", "d/", "out/"], copied);
  });

  it.skipIf(!onPath("git"))("git diff --no-index shows a link as the path it holds, never what it leads to", () => {
    const { place, outside } = linkedWorktree();
    const other = tempDir();
    expect(run("git", ["diff", "--no-index", "d", other], place)).not.toContain(MARK);
    expect(run("git", ["diff", "--no-index", "flink", "/dev/null"], place)).not.toContain(MARK);
    expect(pathInCommand(`git diff --no-index d '${other}'`, place, outsideJudge(outside))).toBeUndefined();
  });
});

describe.skipIf(!posix || !onPath("bash"))("Orchid's glob candidates hold every path bash expands (#226 round 7)", () => {
  /**
   * Runs real bash over a folder whose names hold glob characters, with globskipdots off (as bash
   * 5.1 and earlier) and dotglob on, the widest it reads: every path bash prints must be among what
   * Orchid judges for the same word (expandWord), so Orchid is never narrower than bash.
   */
  const words = [
    "in/*", "in/[[:alpha:]]*", "in/[[=n=]]etrc", "in/[[.n.]]etrc", "in/[!a]etrc", "in/[]n]etrc", "in/[n-]etrc", "e/'[n]'*", "e/\\[n\\]*", "e/\\**",
    "e/'*'s*", "e/q\\?", "e/q?", "e/*", "src/.?/.?", "src/.[.]/*", "src/sub/.[.]/*", "*/n*", "?n/*", "in/['n ']etrc", "in/[n\\ ]etrc", "e/{x}", "e/\\{x\\}",
  ];

  it("expands each word no narrower than bash", async () => {
    const { expandWord } = await import("../../src/shell/walk.js");
    const { globUnescape } = await import("../../src/shell/glob.js");
    const { parseShell } = await import("../../src/shell/shell.js");
    const place = tempDir();
    for (const d of ["in", "e", "src/sub"]) mkdirSync(path.join(place, d), { recursive: true });
    for (const f of ["in/netrc", "in/.hidden", "e/[n]etrc", "e/q?", "e/*star", "e/{x}", "e/n", "src/sub/x"]) writeFileSync(path.join(place, f), "");
    for (const word of words) {
      const r = spawnSync("bash", ["-c", `shopt -u globskipdots 2>/dev/null; shopt -s dotglob; printf '%s\\n' ${word}`], { cwd: place, encoding: "utf8", timeout: 20_000 });
      const printed = (r.stdout ?? "").split("\n").filter(Boolean);
      const parsed = parseShell(`cat ${word}`);
      if (!parsed.ok) throw new Error(parsed.error);
      const item = parsed.script.list.pipelines[0]!.items[0]!;
      if (item.kind !== "command") throw new Error("not a command");
      const result = expandWord(place, item.words[1]!.source);
      if (!("paths" in result)) throw new Error(`${word}: ${result.why}`);
      const ours = new Set(result.paths.map(globUnescape));
      for (const p of printed) expect(ours.has(path.join(place, p)) || ours.has(`${place}/${p}`), `${word}: bash printed ${p}`).toBe(true);
    }
  });
});
