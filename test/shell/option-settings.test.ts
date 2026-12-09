import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { programWrites, type Arg } from "../../src/authority/writes.js";
import { declaredSettings, settingValues, type Setting } from "../../src/shell/options.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#226 round 21): options that set one thing several ways (ln -L/-P, cp -L/-P/-H/-d/-a, rsync
 * -L/-l/--no-links, find -H/-L/-P, tar -h) are read by the table (options.ts settings, settingValues),
 * never by asking whether one of them is there. Round 20's ln read -L as "follows": `ln -LP lk h`
 * hard-links the link itself, and its text, read from h's folder, led to a key.
 *
 * - On disk: every order of every two of a setting's options (and each alone, and none) is run on a
 *   relative link in another folder; the table's answer holds what happened, and is one answer.
 *   Where a link's text moved, the writes table marks it (LinkMade.relocates) and ln places it there.
 * - No code outside options.ts asks one of those options alone.
 */

const has = (program: string) => spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;
const arg = (text: string): Arg => ({ text, source: text });

/**
 * d/rl -> ../f, f a file: run `words` in a fresh folder, and say what happened; or, where the tool
 * refused the words (exit status not 0, e.g. a coreutils that rejects `-L --logical` as one option given
 * twice), say that, with its first line of error: a refusal is no choice, so never a disagreement (#317 class 4).
 */
function run(words: string[]): string | { refused: string } {
  const dir = tempDir();
  mkdirSync(path.join(dir, "d"));
  mkdirSync(path.join(dir, "out"));
  writeFileSync(path.join(dir, "f"), "F");
  symlinkSync("../f", path.join(dir, "d", "rl"));
  const r = spawnSync(words[0]!, words.slice(1), { cwd: dir, encoding: "utf8", timeout: 10_000, env: { ...process.env, RSYNC_RSH: "false" } });
  const at = path.join(dir, "out", "r");
  if (r.status !== 0) return { refused: `exit ${r.status ?? r.signal}: ${(r.stderr || r.error?.message || "").trim().split("\n")[0]}` };
  if (words[0] === "find") return r.stdout.trim() === "" ? "followed" : "link";
  if (words[0]!.endsWith("tar")) return /->/.test(spawnSync(words[0]!, ["-tvf", path.join(dir, "x.tar")], { encoding: "utf8" }).stdout) ? "link" : "followed";
  try {
    return lstatSync(at).isSymbolicLink() ? "link" : statSync(at).isFile() ? "followed" : "other";
  } catch {
    return "none";
  }
}

/** Each program's setting: the words around its options, and what each value does to d/rl. */
const RUNS: Record<string, { words: (options: string[]) => string[]; means: Record<string, string> }> = {
  ln: { words: (o) => ["ln", ...o, "d/rl", "out/r"], means: { physical: "link", follow: "followed" } },
  cp: { words: (o) => ["cp", ...o, "d/rl", "out/r"], means: { never: "link", follow: "followed", named: "followed", default: "followed" } },
  rsync: { words: (o) => ["rsync", ...o, "d/rl", "out/r"], means: { follow: "followed", keep: "link", skip: "none" } },
  find: { words: (o) => ["find", ...o, "d/rl", "-maxdepth", "0", "-type", "l"], means: { physical: "link", follow: "followed", named: "followed" } },
  tar: { words: (o) => ["tar", ...o, "-cf", "x.tar", "d/rl"], means: { store: "link", follow: "followed" } },
  gtar: { words: (o) => ["gtar", ...o, "-cf", "x.tar", "d/rl"], means: { store: "link", follow: "followed" } },
  bsdtar: { words: (o) => ["bsdtar", ...o, "-cf", "x.tar", "d/rl"], means: { store: "link", follow: "followed", named: "followed" } },
};

/** Every option alone, none, and every order of every two. */
function orders(setting: Setting): string[][] {
  const names = Object.keys(setting.by);
  return [[], ...names.map((n) => [n]), ...names.flatMap((a) => names.filter((b) => b !== a).map((b) => [a, b]))];
}

describe("options that set one thing, read by the table (#226 round 21)", () => {
  const declared = declaredSettings();

  it("declares the settings the link-making and link-following programs have", () => {
    expect(declared.map((d) => `${d.program} ${d.name}`).sort()).toEqual(expect.arrayContaining(["cp links", "find links", "ln links", "rsync links", "tar links"]));
  });

  for (const { program, name, setting } of declared) {
    const how = RUNS[program];
    if (how === undefined) continue;
    it.skipIf(process.platform === "win32" || !has(program))(`${program} ${name}: every order of every two is read as it runs, on disk`, async ({ annotate }) => {
      const wrong: string[] = [];
      const refused: string[] = [];
      let ran = 0;
      for (const options of orders(setting)) {
        const words = how.words(options);
        const seen = run(words);
        // The tool refused these words here: skipped, with its reason, never counted as what it chose.
        if (typeof seen !== "string") {
          refused.push(`${words.join(" ")}: ${seen.refused}`);
          continue;
        }
        ran++;
        const values = settingValues(program, words.slice(1), name)!;
        // Two options given plainly: Orchid is sure, and right (`tar` may be GNU tar or bsdtar: right in one reading, the other's answer kept too).
        if ((values.size !== 1 && program !== "tar") || ![...values].some((v) => how.means[v] === seen)) wrong.push(`${words.join(" ")}: did "${seen}", read as ${[...values].join("|")}`);
        // A link's text moved to out/: the writes table marks it, and ln places its target there.
        if (seen === "link" && program !== "find" && !program.endsWith("tar")) {
          const writes = programWrites(program, words.slice(1).map(arg));
          if (typeof writes !== "string" && !writes.some((w) => w.link?.relocates)) wrong.push(`${words.join(" ")}: a link moved, not marked`);
          if (typeof writes !== "string" && program === "ln" && writes.some((w) => w.link?.target?.from === "cwd")) wrong.push(`${words.join(" ")}: read as the file named`);
        }
        if (seen === "followed" && program === "ln" && typeof programWrites("ln", words.slice(1).map(arg)) !== "string") {
          const writes = programWrites("ln", words.slice(1).map(arg)) as Exclude<ReturnType<typeof programWrites>, string>;
          if (writes.some((w) => w.link?.target?.from === "relocate")) wrong.push(`${words.join(" ")}: read as the link moved`);
        }
      }
      if (refused.length > 0) await annotate(`skipped, refused by this machine's ${program}: ${refused.join("; ")}`);
      expect(wrong).toEqual([]);
      // Not vacuous: the tool ran some orders here.
      expect(ran, `${program} ran none of the orders: ${refused.join("; ")}`).toBeGreaterThan(0);
    });
  }

  it("reads an order it can't see as every value: a word bash may rewrite, an option after an operand, a word from xargs", () => {
    expect(settingValues("ln", ["-L", "-*", "a", "b"], "links")!.size).toBe(2);
    expect(settingValues("ln", ["-L", "a", "b", "-P"], "links")!.size).toBe(2);
    expect(settingValues("ln", [{ text: "-L", source: "-L" }, { text: "-P", source: "-P", made: true } as never, "a", "b"], "links")!.size).toBe(2);
    expect(settingValues("find", ["-L", "d", "-P"], "links")!.size).toBe(3);
    expect(settingValues("rsync", ["--no-links", "a", "b", "-L"], "links")).toContain("follow");
  });
});

/** Lines outside options.ts that ask whether one of a setting's options is there, each with why that is not a reading of the setting. */
const ASKS_ONE = /\b(surelyHas|mayHave|given)\(\s*"([\w-]+)"/;
const ALLOWED: [file: string, line: RegExp, why: string][] = [
  ["src/supervisor/permissions.ts", /recurses: given\("cp", \["-r", "-R", "-a"/, "whether cp copies folders: -a recurses whatever -L says"],
  ["src/supervisor/permissions.ts", /recurses: given\("rsync", \["-r", "-a"/, "whether rsync copies folders: -a recurses whatever -L says"],
];

describe("no reader asks one option of a setting alone (#226 round 21)", () => {
  const root = path.join(import.meta.dirname, "..", "..");
  const members = new Map<string, Set<string>>();
  for (const { program, setting } of declaredSettings()) for (const n of Object.keys(setting.by)) (members.get(program) ?? members.set(program, new Set()).get(program)!).add(n);
  const files = (dir: string): string[] =>
    readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : e.name.endsWith(".ts") ? [`${dir}/${e.name}`] : []));

  it("finds each in options.ts", () => {
    const found: string[] = [];
    for (const f of files("src").filter((f) => f !== "src/shell/options.ts")) {
      readFileSync(path.join(root, f), "utf8").split("\n").forEach((l, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
        const ask = ASKS_ONE.exec(l);
        const named = ask && members.get(ask[2]!);
        const one = named && [...l.matchAll(/"(-[\w-]+)"/g)].some((m) => named.has(m[1]!));
        const bare = /\.includes\("-[HLP]"\)/.test(l);
        if ((one || bare) && !ALLOWED.some(([file, line]) => file === f && line.test(l))) found.push(`${f}:${i + 1}: ${l.trim()}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("lists nothing that is no longer there", () => {
    const stale = ALLOWED.filter(([file, line]) => !readFileSync(path.join(root, file), "utf8").split("\n").some((l) => line.test(l)));
    expect(stale).toEqual([]);
  });
});
