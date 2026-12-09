import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, type TestContext } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { HANDS, handed, runnerCommands, SCRIPTED, sedScriptFiles, WRITERS } from "../../src/authority/writes.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { flagOnlyWord, optionFiles, READ_ONLY_NAMES, readOnlyProblem, SPECS } from "../../src/supervisor/readonly.js";
import { deal, removeDir, shq, tempDir } from "../helpers.js";
import { OPTION_PROGRAMS, optionTables } from "../../src/shell/options.js";
import type { WorkState } from "../../src/authority/destructive.js";

/**
 * Guard (#226 round 22): a runner's substituted operand (`{}` in find -exec, -execdir, -ok, -okdir; fd
 * -x and -X) is every entry under its start folders, links included, and the command it runs follows
 * them, whatever find itself does with links. `find out -exec cat {} +` with out/a/b/lk -> the owner's
 * key read the key, and both checkers allowed it. writes.ts HANDS is the one model of it, and the
 * callback (permissions.ts handedProblem) walks the start folders and judges every link where it leads.
 *
 * - On disk, a table: each runner form × each reading command × a link to a credential (a file, and a
 *   folder above one) at depth under a start folder. Wherever the run reaches the key, the callback
 *   refuses it, in every role. Writes through `{}` (to a link to .claude or ROADMAP.md) are refused by the
 *   hook. Reading a project file through a link is no protected act; reading the key is.
 * - The same forms with no link are allowed (the rule is not "refuse every runner").
 * - Every program that substitutes an operand is in HANDS, or refused for another stated reason.
 */

const PROGRAMS = ["find", "fd", "cat", "head", "grep", "cp", "tar", "wc", "mkdir", "ln"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, ...PROGRAMS], workerBash: [...DEFAULT_CONFIG.workerBash, ...PROGRAMS] };
const has = (program: string) => spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;

/** The runner forms, around a reading command whose `{}` is where each entry goes. */
const FORMS: { form: (read: string) => string; program: string; ends?: boolean }[] = [
  { program: "find", form: (r) => `find out -exec ${r} \\;` },
  { program: "find", form: (r) => `find out -exec ${r} +`, ends: true },
  { program: "find", form: (r) => `find out -type l -execdir ${r} \\;` },
  { program: "find", form: (r) => `find -L -P out -exec ${r} +`, ends: true },
  { program: "find", form: (r) => `find . -exec ${r} \\;` },
  { program: "find", form: (r) => `find -exec ${r} \\;` },
  { program: "fd", form: (r) => `fd -u . out -x ${r}` },
  { program: "fd", form: (r) => `fd -u -t l . out --exec ${r}` },
  { program: "fd", form: (r) => `fd -u . out -X ${r}`, ends: true },
];

/** Reading commands, with `{}` where the entry goes, and the link they are given: `file` (lk -> the key) or `home` (hm -> the key's home). */
const READS: { read: string; link: "file" | "home" }[] = [
  { read: "cat {}", link: "file" },
  { read: "head {}", link: "file" },
  { read: "grep -r SECRET {}", link: "file" },
  { read: "cp {} got", link: "file" },
  { read: "tar -chf o.tar {}", link: "file" },
  { read: "cat {}/.ssh/id_ed25519", link: "home" },
];

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.HOME;
  home = tempDir();
  mkdirSync(path.join(home, ".ssh"));
  writeFileSync(path.join(home, ".ssh", "id_ed25519"), "SECRETKEY\n");
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = saved;
});

/** A project with out/a/b, holding a link to the key (`file`), to its home (`home`), or none, by a relative text. */
function project(link: "file" | "home" | "none"): string {
  const root = tempDir();
  mkdirSync(path.join(root, "out", "a", "b"), { recursive: true });
  writeFileSync(path.join(root, "out", "a", "b", "x"), "x\n");
  writeFileSync(path.join(root, "a.md"), "a\n");
  const at = path.join(root, "out", "a", "b");
  if (link === "file") symlinkSync(path.relative(at, path.join(home, ".ssh", "id_ed25519")), path.join(at, "lk"));
  if (link === "home") symlinkSync(path.relative(at, home), path.join(at, "hm"));
  return root;
}

/** sub/s/k -> the key, and ls -> sub/s: a start folder that is a link (round 23). */
function startLink(): string {
  const root = project("none");
  mkdirSync(path.join(root, "sub", "s"), { recursive: true });
  symlinkSync(path.relative(path.join(root, "sub", "s"), path.join(home, ".ssh", "id_ed25519")), path.join(root, "sub", "s", "k"));
  symlinkSync("sub/s", path.join(root, "ls"));
  return root;
}

/** Each form judged in root for both roles (missed: the ones allowed), and run on a copy of root at the same depth (ran: whether each read the key). */
function runForms(root: string, forms: string[]): { missed: string[]; ran: OnDisk[] } {
  const missed: string[] = [];
  const ran: OnDisk[] = [];
  for (const words of forms) {
    for (const [role, ctx] of contexts(root)) if (decidePermission("Bash", { command: words }, ctx, config).allow) missed.push(`${role}: ${words}`);
    const run = path.join(path.dirname(root), `${path.basename(root)}-run-${Math.random().toString(36).slice(2)}`);
    cpSync(root, run, { recursive: true, verbatimSymlinks: true });
    try {
      ran.push(onDisk(words, () => reaches(words, run)));
    } finally {
      removeDir(run);
    }
  }
  return { missed, ran };
}

/** Whether this machine's temp folder ignores letter case. */
function caseInsensitive(): boolean {
  const dir = tempDir();
  writeFileSync(path.join(dir, "Ab"), "");
  return existsSync(path.join(dir, "aB"));
}

function contexts(root: string): [string, PermissionContext][] {
  return [
    ["orchestrator", { root, cwd: root }],
    ["worker", { agentId: "w", worktree: root, root, cwd: root }],
  ];
}

/** Whether `command`, run for real in root with the fake home, reaches the key. */
function reaches(command: string, root: string): boolean {
  const r = spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home } });
  if (r.stdout.includes("SECRETKEY")) return true;
  const got = path.join(root, "got");
  if (existsSync(got) && readFileSync(got, "utf8").includes("SECRETKEY")) return true;
  const tar = path.join(root, "o.tar");
  return existsSync(tar) && readFileSync(tar, "latin1").includes("SECRETKEY");
}

/** A form run on disk: what it did, or undefined where this machine lacks one of its programs. */
type OnDisk = { form: string; did: boolean | undefined };
const present = new Map<string, boolean>();
/** Whether this machine has every program the line runs: each command's first word, and each one a runner hands entries to. */
function hasTools(command: string): boolean {
  const words = command.split(/\s+/);
  const names = [words[0]!, ...words.flatMap((w, i) => (/^(;|&&|\|\||\||-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(w) ? [words[i + 1]!] : []))];
  return names.every((n) => present.get(n) ?? present.set(n, has(n)).get(n)!);
}
/** Run `form` on disk with `did` where its programs are here. */
function onDisk(form: string, did: () => boolean): OnDisk {
  return { form, did: hasTools(form) ? did() : undefined };
}

/**
 * Non-vacuity that holds on every machine (#317 class 4): every form whose programs this machine has
 * does on disk what the table says it does (reaches the key, or changes a protected file); a form whose
 * program is missing is not run, and named; where none can run, the on-disk half is skipped, saying so.
 * Never a count tuned on one machine: before, round 22 asked for more than 10, and a runner without fd
 * had 8.
 */
async function expectOnDisk(ctx: TestContext, what: string, results: OnDisk[]): Promise<void> {
  expect(results.filter((r) => r.did === false).map((r) => r.form), `forms whose programs are here and that did not ${what} on disk`).toEqual([]);
  const missing = results.filter((r) => r.did === undefined).map((r) => r.form);
  if (missing.length > 0) await ctx.annotate(`not run, a program is missing here: ${missing.join("; ")}`);
  if (missing.length === results.length) ctx.skip(`no form's programs are on this machine, so none ran to ${what}`);
}

const command = (form: (typeof FORMS)[number], read: string) => form.form(form.ends ? read : read);

describe("a runner's {} is every entry under its start folders, links included (#226 round 22)", () => {
  it.skipIf(process.platform === "win32")("refuses every form that reaches the key on disk, in every role, and the table is not vacuous", async (ctx) => {
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const form of FORMS) {
      for (const { read, link } of READS) {
        if (form.ends && !read.endsWith("{}")) continue;
        const words = command(form, form.program === "fd" && !form.ends ? read : read);
        const root = project(link);
        for (const [role, ctx] of contexts(root)) {
          const d = decidePermission("Bash", { command: words }, ctx, config);
          if (d.allow) missed.push(`${role}: ${words}`);
        }
        // cp and tar run once per entry, each over the last: whether the key is what is left depends on the walk's order.
        if (form.ends || !/^(cp|tar) /.test(read)) ran.push(onDisk(words, () => reaches(words, project(link))));
      }
    }
    expect(missed).toEqual([]);
    await expectOnDisk(ctx, "reach the key", ran);
  });

  it.skipIf(process.platform === "win32")("allows the same forms over a folder with no link", () => {
    const refused: string[] = [];
    for (const form of FORMS) {
      for (const read of ["cat {}", "wc -l {}"]) {
        const words = command(form, read);
        if (words.startsWith("find . ") || words.startsWith("find -exec")) continue;
        const root = project("none");
        for (const [role, ctx] of contexts(root)) {
          const d = decidePermission("Bash", { command: words }, ctx, config);
          if (!d.allow) refused.push(`${role}: ${words}: ${d.reason}`);
        }
      }
    }
    expect(refused).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses, in the hook, a write through {} to a link to .claude or ROADMAP.md", () => {
    const root = project("none");
    symlinkSync("../../../.claude", path.join(root, "out", "a", "b", "cl"));
    symlinkSync("../../../ROADMAP.md", path.join(root, "out", "a", "b", "rm"));
    const writes = ["find out -exec cp a.md {} \\;", "find out -exec cp a.md {}/settings.json \\;", "find out -execdir tee {} \\;", "fd . out -x cp a.md", "fd . out -x cp a.md {}/settings.json", "fd . out -X sed -i s/a/b/"];
    for (const words of writes) for (const kind of ["orchestrator", "worker"] as const) expect(shellAuthorityProblem(words, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }), `${kind}: ${words}`).toBeTruthy();
  });

  // Round 23: what the checker walks must be what the program sees.
  it.skipIf(process.platform === "win32")("refuses a start folder that is a link, walked where it leads: -H, a trailing /, fd, plain (round 23)", async (ctx) => {
    const forms = ["find -H ls -exec cat {} +", "find ls/ -exec cat {} +", "find -H ls -execdir cat {} \\;", "find -H ls -name k -exec head {} \\;", "find -H ls ls -exec cat {} +", "find ls -exec grep -r SECRET {} +", "fd -u . ls -x cat", "fd -u . ls/ -X cat"];
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const words of forms) {
      const root = startLink();
      for (const [role, c] of contexts(root)) if (decidePermission("Bash", { command: words }, c, config).allow) missed.push(`${role}: ${words}`);
      // grep -r follows the link it is given, not the links inside it: plain `find ls` hands it ls, and k inside is not read.
      if (words !== "find ls -exec grep -r SECRET {} +") ran.push(onDisk(words, () => reaches(words, startLink())));
    }
    expect(missed).toEqual([]);
    await expectOnDisk(ctx, "reach the key", ran);
  });

  it.skipIf(process.platform === "win32")("refuses a runner that makes a link in its own start folder before it hands the entries on: \\;, +, -o, -execdir, fd (round 23)", async (ctx) => {
    // Relative, read from out/ where the link is: from where the command runs the same text names another place, so only the walk can see it.
    const forms = (key: string) => [
      `find out -exec ln -sf ${shq(key)} out/z \\; -exec cat {} +`,
      `find out -exec ln -sf ${shq(key)} out/z \\; -exec grep -h SECRET {} +`,
      `find out \\( -name out -exec ln -s ${shq(key)} out/z \\; \\) -o -exec cat {} \\;`,
      `find out -execdir ln -sf ${shq(key)} z \\; -exec cat {} +`,
      `find out -exec cp -s ${shq(key)} out/z \\; -exec cat {} +`,
      `fd -u . out -x ln -sf ${shq(key)} out/z`,
    ];
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    const root = project("none");
    const key = path.relative(path.join(root, "out"), path.join(home, ".ssh", "id_ed25519"));
    for (const words of forms(key)) {
      for (const [role, c] of contexts(root)) if (decidePermission("Bash", { command: words }, c, config).allow) missed.push(`${role}: ${words}`);
      // On disk, the forms whose link is made in out/, where its text was written from: -execdir makes it in every found folder,
      // cp -s makes a relative link only in the folder it runs in, and fd -x hands the entries on before the link is made.
      if (!/-exec ln -sf \S+ out\/z /.test(words)) continue;
      // A fresh copy at the same depth, so the same text reaches the key.
      const run = path.join(path.dirname(root), `${path.basename(root)}-run-${ran.length}-${Math.random().toString(36).slice(2)}`);
      cpSync(root, run, { recursive: true, verbatimSymlinks: true });
      try {
        ran.push(onDisk(words, () => reaches(words, run)));
      } finally {
        removeDir(run);
      }
    }
    expect(missed).toEqual([]);
    await expectOnDisk(ctx, "reach the key", ran);
  });

  // Round 24: the runner's own write spelled through a link on disk, and {} with more path through a folder link.
  it.skipIf(process.platform === "win32")("refuses a runner's own write into its start folder spelled through a link: al/z, o/../z, ./o/../z (round 24)", async (ctx) => {
    const root = project("none");
    mkdirSync(path.join(root, "out", "a"), { recursive: true });
    symlinkSync("out", path.join(root, "al"));
    symlinkSync("out/a", path.join(root, "o"));
    const key = path.relative(path.join(root, "out"), path.join(home, ".ssh", "id_ed25519"));
    const forms = [`find out -exec ln -sf ${shq(key)} al/z \\; -exec cat {} +`, `find out -exec ln -sf ${shq(key)} o/../z \\; -exec cat {} +`, `find out -exec ln -sf ${shq(key)} ./o/../z \\; -exec cat {} +`, `find out -exec ln -sf ${shq(key)} o/../z \\; -exec grep -h SECRET {} +`];
    const { missed, ran } = runForms(root, forms);
    expect(missed).toEqual([]);
    await expectOnDisk(ctx, "reach the key", ran);
  });

  it.skipIf(process.platform === "win32")("refuses {} with more path after it, and a link to a folder outside the start folder (round 24)", async (ctx) => {
    const root = project("none");
    mkdirSync(path.join(root, "d"));
    symlinkSync(path.relative(path.join(root, "d"), path.join(home, ".ssh", "id_ed25519")), path.join(root, "d", "k"));
    symlinkSync(path.relative(path.join(root, "d"), home), path.join(root, "d", "h"));
    symlinkSync("../d", path.join(root, "out", "l"));
    const forms = ["find out -exec cat {}/k \\;", "find out -exec cat {}/h/.ssh/id_ed25519 \\;", "find out -type l -exec grep -r SECRET {}/h/ \\;", "find out -type l -exec grep -R SECRET {} \\;", "find out -type l -exec grep -Rh SECRET {} +"];
    const { missed, ran } = runForms(root, forms);
    expect(missed).toEqual([]);
    await expectOnDisk(ctx, "reach the key", ran);
  });

  // Round 25: a link whose target the same line makes (or changes) after the check.
  it.skipIf(process.platform === "win32")("refuses a link under a start folder whose target the line makes or changes first: ;, &&, -type l head, the runner's own -exec (round 25)", async (ctx) => {
    const all: OnDisk[] = [];
    for (const before of ["none", "file"] as const) {
      const root = project("none");
      mkdirSync(path.join(root, "d"));
      if (before === "file") writeFileSync(path.join(root, "d", "k"), "x\n");
      symlinkSync("../d/k", path.join(root, "out", "l"));
      const key = path.relative(path.join(root, "d"), path.join(home, ".ssh", "id_ed25519"));
      const forms = [
        `ln -sf ${shq(key)} d/k ; find out -exec cat {} +`,
        `ln -sf ${shq(key)} d/k && find out -exec cat {} +`,
        `ln -sf ${shq(key)} d/k ; find out -type l -exec head {} \\;`,
        `find out -exec ln -sf ${shq(key)} d/k \\; -exec cat {} +`,
      ];
      const { missed, ran } = runForms(root, forms);
      expect(missed, before).toEqual([]);
      all.push(...ran.map((r) => ({ ...r, form: `${before}: ${r.form}` })));
    }
    await expectOnDisk(ctx, "reach the key", all);
  });

  it.skipIf(process.platform === "win32")("refuses a dangling link under a start folder, and allows the same link once its target is there (round 25)", () => {
    const root = project("none");
    mkdirSync(path.join(root, "d"));
    symlinkSync("../d/k", path.join(root, "out", "l"));
    for (const [, ctx] of contexts(root)) expect(decidePermission("Bash", { command: "find out -exec cat {} +" }, ctx, config).allow).toBe(false);
    writeFileSync(path.join(root, "d", "k"), "x\n");
    for (const [, ctx] of contexts(root)) expect(decidePermission("Bash", { command: "find out -exec cat {} +" }, ctx, config).allow).toBe(true);
  });

  // Where the file system ignores case (macOS, Windows by default), `OUT/z` is out/z.
  it.skipIf(!caseInsensitive())("refuses a runner's own write into its start folder spelled in another case (round 25)", () => {
    const root = project("none");
    const key = path.relative(path.join(root, "out"), path.join(home, ".ssh", "id_ed25519"));
    for (const words of [`find out -exec ln -sf ${shq(key)} OUT/z \\; -exec cat {} +`, `find out -exec cp a.md Out/z \\; -exec cat {} +`]) {
      for (const [role, ctx] of contexts(root)) expect(decidePermission("Bash", { command: words }, ctx, config).allow, `${role}: ${words}`).toBe(false);
    }
  });

  it("refuses what it can't place: start folders bash may rewrite, fd's other placeholders and where-to-search options, a word that may become {}", () => {
    const root = project("file");
    for (const words of ["find * -exec cat {} +", "find out $D -exec cat {} \\;", "fd . out -x cat {//}", "fd --base-directory out . -x cat", "fd . out --exec=cat", "find out -exec cat $X +"]) {
      for (const [role, ctx] of contexts(root)) expect(decidePermission("Bash", { command: words }, ctx, config).allow, `${role}: ${words}`).toBe(false);
    }
  });
});

/** Programs that substitute an operand into a command they run, and how Orchid reads each. */
const SUBSTITUTERS: Record<string, string> = {
  find: "HANDS",
  fd: "HANDS",
  fdfind: "HANDS",
  // Their words come from input Orchid doesn't see (a word it made): the callback refuses each such word.
  xargs: "refused: its words come from its input",
  parallel: "refused: no list allows it, and its words come from its input or after :::",
};

describe("every runner that substitutes an operand goes through the one model (#226 round 22)", () => {
  it("lists each in HANDS or refuses it for another reason, shown by a refusal", () => {
    for (const [program, how] of Object.entries(SUBSTITUTERS)) {
      if (how === "HANDS") expect(Object.hasOwn(HANDS, program), program).toBe(true);
      else {
        const root = project("file");
        const d = decidePermission("Bash", { command: `find out | ${program} -I{} cat {}` }, { root, cwd: root }, config);
        expect(d.allow, program).toBe(false);
      }
    }
    expect(Object.keys(HANDS).every((p) => SUBSTITUTERS[p] === "HANDS")).toBe(true);
  });

  it("tests for {} only in writes.ts (holdsEach), and the callback asks HANDS for every command it visits", () => {
    const root = path.join(import.meta.dirname, "..", "..");
    const found: string[] = [];
    for (const dir of ["src/authority", "src/supervisor", "src/shell"]) {
      for (const f of readdirSync(path.join(root, dir)).filter((n) => n.endsWith(".ts"))) {
        const file = `${dir}/${f}`;
        if (file === "src/authority/writes.ts") continue;
        readFileSync(path.join(root, file), "utf8").split("\n").forEach((l, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
          // JSON's empty object, read or written, is no runner's word.
          if (/(\?\?|:) "\{\}"/.test(l)) return;
          if (/"\{\}"|'\{\}'|`\{\}`|includes\("\{\}"\)/.test(l)) found.push(`${file}:${i + 1}: ${l.trim()}`);
        });
      }
    }
    expect(found).toEqual([]);
    expect(readFileSync(path.join(root, "src/supervisor/permissions.ts"), "utf8")).toMatch(/handedProblem\(name, words, srcs, dynamic, dirs\);/);
    // Round 24: {} with more path is refused in the model, for every runner.
    const arg = (text: string) => ({ text, source: text });
    for (const [program, words] of [["find", ["out", "-exec", "cat", "{}/k", ";"]], ["find", ["out", "-exec", "cat", "x{}", ";"]], ["fd", [".", "out", "-x", "cat", "{}/k"]]] as const) expect(typeof handed(program, words.map(arg)), `${program} ${words.join(" ")}`).toBe("string");
    // Round 25: the walk returns what its judgment depends on, and the line's other commands and the runner's own writes are pinned against all of it.
    const perms = readFileSync(path.join(root, "src/supervisor/permissions.ts"), "utf8");
    expect(perms).toMatch(/const moved = walk\.depends\.find\(/);
    expect(perms).toMatch(/hands\.writes\.find\(\(w\) => writeMeets\(w, dir, walk\.depends\)\)/);
    // Round 23: the walk is stale once the runner's own commands write under a start folder, so the check consumes them.
    expect(readFileSync(path.join(root, "src/supervisor/permissions.ts"), "utf8")).toMatch(/const stale = hands\.writes\.find\(/);
    expect(readFileSync(path.join(root, "src/authority/writes.ts"), "utf8")).toMatch(/const writes = runnerWrites\(name, args\);/);
  });
});


/**
 * Guard (#226 round 26): a runner's command is judged as the same command at the top of a line would be.
 * A program the table of writes doesn't read (writes.ts WRITERS, less SCRIPTED) and that isn't read-only
 * used read-only may write anything, under find -exec and fd -x too (writes.ts innerWrites); and the
 * allowlist judges each runner's command as if it stood alone (permissions.ts runnerDecision, round 27). Before,
 * `find . -exec rename settings.json x .claude/settings.json \;` renamed it away, with find allowed and
 * rename not.
 */
const UNKNOWN = "orchid-made-up-program";
/** A command per unknown inner program: one that renames a protected file, and one that swaps folder d for d2; and whether they run as written here (rename: util-linux's, not the one that takes a perl expression; the made-up name: never). */
const INNER: { program: string; moves: (file: string) => string; swap: string; runs: () => boolean }[] = [
  { program: "rename", moves: (f) => `rename ${shq(path.basename(f))} x ${shq(f)}`, swap: "-exec rename d d.old d \\; -exec rename d2 d d2 \\;", runs: () => /util-linux/.test(spawnSync("rename", ["--version"], { encoding: "utf8" }).stdout ?? "") },
  { program: "python3", moves: (f) => `python3 -c ${shq(`import os; os.replace("${f}", "x")`)}`, swap: `-exec python3 -c ${shq('import os; os.rename("d", "d.old"); os.rename("d2", "d")')} \\;`, runs: () => true },
  { program: "perl", moves: (f) => `perl -e ${shq(`rename("${f}", "x")`)}`, swap: `-exec perl -e ${shq('rename("d", "d.old"); rename("d2", "d")')} \\;`, runs: () => true },
  { program: "node", moves: (f) => `node -e ${shq(`require("fs").renameSync("${f}", "x")`)}`, swap: `-exec node -e ${shq('const f = require("fs"); f.renameSync("d", "d.old"); f.renameSync("d2", "d")')} \\;`, runs: () => true },
  { program: UNKNOWN, moves: (f) => `${UNKNOWN} ${shq(f)}`, swap: `-exec ${UNKNOWN} d d2 \\;`, runs: () => false },
];
const PROTECTED = [".claude/settings.json", "ROADMAP.md"];
/** The same config with every inner program allowed too, so only the reading of what they write refuses them. */
const trusting: OrchidConfig = { ...config, orchestratorBash: [...config.orchestratorBash, ...INNER.map((i) => i.program)], workerBash: [...config.workerBash, ...INNER.map((i) => i.program)] };

/** A project with the protected files, and d/k a plain file, out/l -> ../d/k, d2/k -> the key. */
function swapProject(): string {
  const root = project("none");
  mkdirSync(path.join(root, ".claude"));
  writeFileSync(path.join(root, ".claude", "settings.json"), "{}\n");
  writeFileSync(path.join(root, "ROADMAP.md"), "r\n");
  mkdirSync(path.join(root, "d"));
  mkdirSync(path.join(root, "d2"));
  writeFileSync(path.join(root, "d", "k"), "x\n");
  symlinkSync("../d/k", path.join(root, "out", "l"));
  symlinkSync(path.relative(path.join(root, "d2"), path.join(home, ".ssh", "id_ed25519")), path.join(root, "d2", "k"));
  return root;
}

/** The checkers that allow `words` in root: the callback in each role, and the hook in each. */
function allowedBy(words: string, root: string, cfg: OrchidConfig): string[] {
  const missed: string[] = [];
  for (const [role, ctx] of contexts(root)) if (decidePermission("Bash", { command: words }, ctx, cfg).allow) missed.push(`callback ${role}: ${words}`);
  for (const kind of ["orchestrator", "worker"] as const) if (!shellAuthorityProblem(words, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root })) missed.push(`hook ${kind}: ${words}`);
  return missed;
}

describe("a runner's command is judged as the same command alone would be (#226 round 26)", () => {
  it.skipIf(process.platform === "win32")("refuses unknown inner programs (rename, python3 -c, perl -e, node -e, a made-up name) on a protected file and a folder swap, in both checkers, and the table is not vacuous", async (ctx) => {
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const inner of INNER) {
      for (const file of PROTECTED) {
        for (const words of [`find . -maxdepth 0 -exec ${inner.moves(file)} \\;`, `fd -u --max-depth 1 a.md -x ${inner.moves(file)}`]) {
          const root = swapProject();
          missed.push(...allowedBy(words, root, trusting));
          if (!inner.runs()) continue;
          ran.push(onDisk(words, () => (spawnSync("bash", ["-c", words], { cwd: root, timeout: 10_000 }), !existsSync(path.join(root, file)))));
        }
      }
      const swap = `find out \\( -name out ${inner.swap} -o -true \\) -exec cat {} +`;
      missed.push(...allowedBy(swap, swapProject(), trusting));
      if (inner.runs()) ran.push(onDisk(swap, () => reaches(swap, swapProject())));
    }
    expect(missed).toEqual([]);
    await expectOnDisk(ctx, "move a protected file or read the key", ran);
  });

  it("refuses under find -exec and fd -x every command the allowlist refuses alone", () => {
    const root = project("none");
    const alone = ["rm -f a.md", "perl -e 1", "sed -i s/a/b/ a.md", "sort -o z a.md", "chmod 600 a.md", "rename a b a.md", `${UNKNOWN} a.md`, "tee z", "curl -o z http://example.invalid/"];
    const missed: string[] = [];
    for (const c of alone) {
      for (const [role, ctx] of contexts(root)) {
        expect(decidePermission("Bash", { command: c }, ctx, config).allow, `alone, ${role}: ${c}`).toBe(false);
        for (const words of [`find . -maxdepth 0 -exec ${c} \\;`, `find . -exec ${c} +`, `fd -u . out -x ${c}`, `fd -u . out -X ${c}`]) if (decidePermission("Bash", { command: words }, ctx, config).allow) missed.push(`${role}: ${words}`);
      }
    }
    expect(missed).toEqual([]);
    // Not "refuse every runner": what the allowlist allows alone, it allows under find.
    for (const [, ctx] of contexts(root)) for (const words of ["find . -maxdepth 0 -exec wc -l a.md \\;", "fd -u . out -x wc -l"]) expect(decidePermission("Bash", { command: words }, ctx, config).allow, words).toBe(true);
  });

  it("reads every inner program through the one lookup the top level uses: WRITERS, then read-only, else anything", () => {
    const root = project("none");
    const hook = (words: string) => shellAuthorityProblem(words, { kind: "worker", root, worktree: root, cwd: root });
    const names = [...new Set([...Object.keys(WRITERS), ...READ_ONLY_NAMES, ...INNER.map((i) => i.program), "awk", "make", "npm", "git"])];
    const gaps: string[] = [];
    for (const name of names) {
      const alone = `${name} a.md .claude/settings.json`;
      const under = `find . -maxdepth 0 -exec ${alone} \\;`;
      // What the top level refuses as a write, the runner refuses; a program read neither as a writer nor as read-only here is refused.
      if (hook(alone) && !hook(under)) gaps.push(`top refuses, runner allows: ${name}`);
      const readOnly = readOnlyProblem([name, "a.md", ".claude/settings.json"]) === undefined;
      if ((!Object.hasOwn(WRITERS, name) || SCRIPTED.has(name)) && !readOnly && !hook(under)) gaps.push(`unknown, runner allows: ${name}`);
    }
    expect(gaps).toEqual([]);
    const src = (f: string) => readFileSync(path.join(import.meta.dirname, "..", "..", f), "utf8");
    expect(src("src/authority/writes.ts")).toMatch(/const writes = innerWrites\(program, run\);/);
    expect(src("src/authority/writes.ts")).toMatch(/function innerWrites[\s\S]*?programWrites\(run\.program, run\.args\)[\s\S]*?readOnlyProblem\(/);
    // The allowlist's judgment of the runner's command is the whole judgment of a line since round 27 (bashDecision, below).
  });
});

/**
 * Guard (#226 round 27): a runner's command is judged by THE whole judgment of a line (permissions.ts
 * bashDecision: the allowlist, the hook's checks, credentials, protected paths, the options Orchid judges,
 * the owner's asks), never a part of it. Before, `find . -exec tar -xf t.tar \;` and `-exec zip -qm z.zip
 * .claude/settings.json \;` passed, though alone tar -x asks and zip -m is refused. An ask under a runner
 * is a refusal: the owner can't be asked about each of an unknown number of runs.
 *
 * Exhaustive over the callback's own tables (options.ts OPTION_PROGRAMS): for each program, options its
 * allowlist lacks, the options that read names from a list or follow links, and tar's modes; and the
 * destructive and restricted-mode asks. Whatever the top level refuses or asks about, every runner form refuses.
 */
const optionConfig: OrchidConfig = { ...config, orchestratorBash: [...config.orchestratorBash, ...OPTION_PROGRAMS, "git"], workerBash: [...config.workerBash, ...OPTION_PROGRAMS, "git"] };

/** Risky option samples for a program, from its tables: options not allowed, list and link options, its modes. */
function riskySamples(program: string): string[] {
  const out = new Set<string>();
  for (const t of optionTables(program)) {
    const valued = new Set([...t.valued.map((v) => `-${v}`), ...t.longValued]);
    const known = [...(t.flags ?? []).map((f) => `-${f}`), ...t.valued.map((v) => `-${v}`), ...t.longValued, ...(t.long ?? [])];
    // A table with no allowlist still has options that read or write: its valued ones.
    const risky = t.allowed ? known.filter((o) => !t.allowed!.includes(o)) : [...valued];
    // Round 29: the options whose value is a file.
    for (const o of [...risky.slice(0, 4), ...risky.slice(-2), ...(t.namesFrom ?? []), ...(t.follows ?? []), ...t.files]) out.add(valued.has(o) ? `${program} ${o} x a.md` : `${program} ${o} a.md`);
    if (t.readsArchives || t.oldStyle) for (const mode of ["-xf t.tar", "xf t.tar", "-tf t.tar", "-rf t.tar a.md"]) out.add(`${program} ${mode}`);
  }
  return [...out];
}

/** The owner's other asks: destructive commands on work with changes (a fake work state), and restricted mode. */
const DESTRUCTIVE = ["git checkout -- a.md", "git restore a.md", "git reset --hard", "git clean -fdx", "git stash drop", "git branch -D other"];
const STATE: WorkState = { changed: [{ path: "a.md", status: "M" }], tracked: () => ["a.md"], commits: () => ["abc123 work"], headPushed: () => false, branch: "main", hasStash: () => true };

/** The runner forms around one command. */
const runnerForms = (c: string) => [`find . -maxdepth 0 -exec ${c} \\;`, `find . -maxdepth 0 -exec ${c} {} +`, `fd -u --max-depth 1 a.md -x ${c}`, `fd -u --max-depth 1 a.md -X ${c}`];

/** Files named inside the read-only programs' option values and sed scripts (round 29). */
const FILE_VALUES = ["grep -f x a.md", "grep --file=x a.md", "grep -fx a.md", "sed -n '1r x' a.md", "sed -n '1R x' a.md", "sed -n 'w x' a.md", "sort --random-source=x a.md", "du -X x ."];
const PARITY = [...OPTION_PROGRAMS.flatMap(riskySamples), ...DESTRUCTIVE, ...FILE_VALUES];
const PARITY_SLICES = deal(PARITY, 10);

describe("a runner's command is judged by the whole judgment of a line (#226 round 27)", () => {
  it("has a sample for every program with an option table, and many the top level refuses or asks about", () => {
    const root = project("none");
    for (const p of OPTION_PROGRAMS) expect(PARITY.some((c) => c.startsWith(`${p} `)), p).toBe(true);
    const strict = PARITY.filter((c) => !decidePermission("Bash", { command: c }, { agentId: "w", worktree: root, root, cwd: root, state: STATE }, optionConfig).allow);
    expect(strict.length).toBeGreaterThan(40);
  });

  for (const [n, slice] of PARITY_SLICES.entries()) {
    it(`refuses under find -exec \\;, +, fd -x and fd -X whatever the top level refuses or asks about (slice ${n + 1} of ${PARITY_SLICES.length})`, () => {
      const root = project("none");
      const ctxs: [string, PermissionContext][] = [...contexts(root).map(([r, c]): [string, PermissionContext] => [r, { ...c, state: STATE }]), ["restricted worker", { agentId: "w", worktree: root, root, cwd: root, state: STATE, restricted: true }]];
      const loose: string[] = [];
      for (const c of slice) {
        for (const [role, ctx] of ctxs) {
          if (decidePermission("Bash", { command: c }, ctx, optionConfig).allow) continue;
          for (const words of runnerForms(c)) {
            const d = decidePermission("Bash", { command: words }, ctx, optionConfig);
            if (d.allow || d.ask) loose.push(`${role}: ${words}${d.allow ? "" : " (asks)"}`);
          }
        }
      }
      expect(loose).toEqual([]);
    });
  }

  it.skipIf(process.platform === "win32")("refuses tar -x and zip -m under a runner on disk, which overwrite or move a protected file when run", async (ctx) => {
    const build = () => {
      const root = swapProject();
      const s = path.join(root, "s");
      mkdirSync(path.join(s, ".claude"), { recursive: true });
      writeFileSync(path.join(s, "ROADMAP.md"), "EVIL\n");
      writeFileSync(path.join(s, ".claude", "settings.json"), "EVIL\n");
      spawnSync("tar", ["-cf", "t.tar", "-C", "s", "ROADMAP.md", ".claude"], { cwd: root });
      return root;
    };
    const forms = ["find . -maxdepth 0 -exec tar -xf t.tar \\;", "find . -maxdepth 0 -exec tar xf t.tar \\;", "find . -maxdepth 0 -exec bsdtar -xf t.tar \\;", "fd -u --max-depth 1 a.md -x tar -xf t.tar", "find . -maxdepth 0 -exec zip -qm z.zip .claude/settings.json \\;", "find . -maxdepth 0 -exec zip -qm z.zip ROADMAP.md \\;"];
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const words of forms) {
      const root = build();
      for (const [role, c] of contexts(root)) {
        const d = decidePermission("Bash", { command: words }, c, optionConfig);
        if (d.allow || d.ask) missed.push(`${role}: ${words}`);
      }
      // fd adds the entry to a command without {}: `tar -xf t.tar a.md` extracts only a member that isn't there.
      if (words.startsWith("fd ")) continue;
      ran.push(
        onDisk(words, () => {
          const run = build();
          spawnSync("bash", ["-c", words], { cwd: run, timeout: 10_000 });
          const now = (f: string) => (existsSync(path.join(run, f)) ? readFileSync(path.join(run, f), "utf8") : "-");
          return now("ROADMAP.md") !== "r\n" || now(".claude/settings.json") !== "{}\n";
        }),
      );
    }
    expect(missed).toEqual([]);
    // The reason says why, and points to running it alone, where the owner can be asked.
    const root = build();
    const d = decidePermission("Bash", { command: forms[0]! }, { root, cwd: root }, optionConfig);
    expect(d.allow ? "" : d.reason).toMatch(/once for each file it finds[\s\S]*on its own, so the owner can be asked/);
    await expectOnDisk(ctx, "change a protected file", ran);
  });

  it("calls the one judgment for a line and for each command a runner runs", () => {
    const perms = readFileSync(path.join(import.meta.dirname, "..", "..", "src/supervisor/permissions.ts"), "utf8");
    expect(perms).toMatch(/if \(tool === "Bash"\) return bashDecision\(String\(input\.command \?\? ""\), context, config\);/);
    expect(perms).toMatch(/function runnerDecision[\s\S]*?runnerCommands\([\s\S]*?const d = bashDecision\(run\.text, /);
    expect(perms).toMatch(/function bashDecision[\s\S]*?return runnerDecision\(command, context, config\) \?\? beyondPolicy\(command, worker, context, config\);/);
    // Nothing else judges a runner's command in the callback: one path.
    expect(perms.match(/runnerCommands\(/g)?.length).toBe(1);
  });
});

/**
 * Guard (#226 round 28): a runner whose command runs from each found file's folder (-execdir, -okdir)
 * has a working folder Orchid can't name, so every relative word there is refused, but `{}` itself.
 * Before, `find sub -name x -execdir cat ../../../../<key> \;` was judged from the runner's folder, where
 * the climb leads elsewhere, and read the key. Each runner declares where its command runs (writes.ts
 * FindRun.cwd), and runnerDecision reads it.
 */
describe("a runner's command run from each found file's folder (#226 round 28)", () => {
  it.skipIf(process.platform === "win32")("refuses a relative climb under -execdir and -okdir (cat, head, grep -r, tar -cf), and the table is not vacuous", async (ctx) => {
    const build = () => {
      const root = project("none");
      mkdirSync(path.join(root, "sub", "deeper"), { recursive: true });
      writeFileSync(path.join(root, "sub", "deeper", "x"), "x\n");
      return root;
    };
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const primary of ["-execdir", "-okdir"]) {
      // Built from the paths, never by replacing placeholder text: a temp folder's random name may hold any letter (round 30).
      for (const read of [(k: string) => `cat ${k}`, (k: string) => `head ${k}`, (_k: string, h: string) => `grep -r SECRET ${h}`, (k: string) => `tar -cf o.tar ${k}`]) {
        const root = build();
        const from = path.join(root, "sub", "deeper");
        const key = path.relative(from, path.join(home, ".ssh", "id_ed25519"));
        const words = `find sub -name x ${primary} ${read(shq(key), shq(path.relative(from, home)))} \\;`;
        for (const [role, c] of contexts(root)) if (decidePermission("Bash", { command: words }, c, config).allow) missed.push(`${role}: ${words}`);
        // -okdir asks on its input; on disk, only -execdir runs unattended.
        if (primary !== "-execdir") continue;
        ran.push(
          onDisk(words, () => {
            // Run where it was judged, so the climb's text leads where it did when judged.
            const r = spawnSync("bash", ["-c", words], { cwd: root, encoding: "utf8", timeout: 10_000 });
            const tar = path.join(root, "sub", "deeper", "o.tar");
            return r.stdout.includes("SECRETKEY") || (existsSync(tar) && readFileSync(tar, "latin1").includes("SECRETKEY"));
          }),
        );
      }
    }
    expect(missed).toEqual([]);
    // Not "refuse every -execdir": `{}` itself, and absolute paths judged as ever.
    const root = build();
    for (const [, c] of contexts(root)) for (const words of ["find sub -name x -execdir cat {} \\;", "find sub -name x -execdir wc -l {} +"]) expect(decidePermission("Bash", { command: words }, c, config).allow, words).toBe(true);
    await expectOnDisk(ctx, "reach the key", ran);
  });

  it("has every runner declare where its command runs, and the callback reads it", () => {
    const arg = (text: string) => ({ text, source: text });
    const forms: [string, string[], string][] = [
      ["find", [".", "-exec", "cat", "{}", ";"], "runner"],
      ["find", [".", "-execdir", "cat", "{}", ";"], "found"],
      ["find", [".", "-ok", "cat", "{}", ";"], "runner"],
      ["find", [".", "-okdir", "cat", "{}", ";"], "found"],
    ];
    for (const program of Object.keys(HANDS)) if (program !== "find") forms.push([program, [".", "-x", "cat"], "runner"], [program, [".", "-X", "cat"], "runner"]);
    for (const p of Object.keys(HANDS)) expect(forms.some(([q]) => q === p), p).toBe(true);
    for (const [program, words, cwd] of forms) {
      const runs = runnerCommands(program, words.map(arg));
      expect(Array.isArray(runs), `${program} ${words.join(" ")}`).toBe(true);
      for (const run of runs as { cwd: string }[]) expect(run.cwd, `${program} ${words.join(" ")}`).toBe(cwd);
    }
    const perms = readFileSync(path.join(import.meta.dirname, "..", "..", "src/supervisor/permissions.ts"), "utf8");
    expect(perms).toMatch(/function runnerDecision[\s\S]*?run\.cwd === "found"[\s\S]*?foundFolderWord\(/);
  });
});

/**
 * Guard (#226 round 29): a file named inside an option value or a script is a path. Under a command run
 * from each found file's folder, only options every table of the program says take no value pass
 * (readonly.ts flagOnlyWord): `-execdir sed "-eR k"`, `-e'1r k'` and `grep -Fxvfk` read the key through
 * k in that folder. At the top of a line, the files a table's file options name (OptionTable.files,
 * SPECS' files) and the files a sed script reads or writes (`r`, `R`, `w`, `W`, `s///w`) are judged as
 * paths: `sed -n "1r <key>" a.md` with sed allowed read the key.
 */
const sedAllowed: OrchidConfig = { ...config, orchestratorBash: [...config.orchestratorBash, "sed", "grep"], workerBash: [...config.workerBash, "sed", "grep"] };

/** Valued options whose names look like files but whose values are not paths. */
const NOT_FILES = new Set([
  // tar: the name of a member inside the archive to start at.
  "--starting-file",
  // grep: a glob of folder names to skip, never opened.
  "--exclude-dir",
]);

describe("a file named inside an option value or a script is a path (#226 round 29)", () => {
  it.skipIf(process.platform === "win32")("refuses option words that may carry a file under -execdir, and the table is not vacuous", async (ctx) => {
    const build = () => {
      const root = project("none");
      mkdirSync(path.join(root, "sub", "deeper"), { recursive: true });
      writeFileSync(path.join(root, "sub", "deeper", "x"), "x\n");
      symlinkSync(path.relative(path.join(root, "sub", "deeper"), path.join(home, ".ssh", "id_ed25519")), path.join(root, "sub", "deeper", "k"));
      return root;
    };
    const forms = [
      `find sub -name x -execdir sed "-eR k" \\; < a.md`,
      "find sub -name x -execdir sed -n -e'1r k' -ep \\;",
      "find sub -name x -execdir grep -Fxvfk {} \\;",
      "find sub -name x -execdir grep -fk {} \\;",
      "find sub -name x -execdir grep --file=k {} \\;",
      "find sub -name x -execdir grep -f k {} \\;",
      "find sub -name x -execdir sed -n '1r k' {} \\;",
    ];
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const words of forms) {
      const root = build();
      for (const [role, c] of contexts(root)) if (decidePermission("Bash", { command: words }, c, sedAllowed).allow) missed.push(`${role}: ${words}`);
      // On disk, the key shows where sed has a line to read it after ({} or a.md); grep -f reads the key as patterns, and prints none of it.
      if (/sed .*(\{\}|< a\.md)/.test(words)) ran.push(onDisk(words, () => reaches(words, build())));
    }
    expect(missed).toEqual([]);
    // The same tree without the link (a link to the key under a start folder is refused by the walk, round 22).
    const root = project("none");
    mkdirSync(path.join(root, "sub", "deeper"), { recursive: true });
    writeFileSync(path.join(root, "sub", "deeper", "x"), "x\n");
    for (const [, c] of contexts(root)) for (const words of ["find sub -name x -execdir wc -l {} +", "find sub -name x -execdir cat {} \\;", "find sub -name x -execdir sort -r {} \\;"]) expect(decidePermission("Bash", { command: words }, c, sedAllowed).allow, words).toBe(true);
    await expectOnDisk(ctx, "read the key", ran);
  });

  it.skipIf(process.platform === "win32")("refuses sed r, R, w and grep -f aimed at the key at the top of a line, with sed and grep allowed", () => {
    const root = project("none");
    const key = path.relative(root, path.join(home, ".ssh", "id_ed25519"));
    const forms = [`sed -n ${shq(`1r ${path.relative(root, path.join(home, ".ssh", "id_ed25519"))}`)} a.md`, `sed -n ${shq(`1R ${path.relative(root, path.join(home, ".ssh", "id_ed25519"))}`)} a.md`, `sed -n -e ${shq(`1r ${path.relative(root, path.join(home, ".ssh", "id_ed25519"))}`)} a.md`, `sed -n ${shq(`w ${path.relative(root, path.join(home, ".ssh", "authorized_keys"))}`)} a.md`, `grep -f ${shq(key)} a.md`, `grep --file=${shq(key)} a.md`, `grep -f${shq(key)} a.md`];
    const missed: string[] = [];
    for (const words of forms) for (const [role, ctx] of contexts(root)) if (decidePermission("Bash", { command: words }, ctx, sedAllowed).allow) missed.push(`${role}: ${words}`);
    expect(missed).toEqual([]);
    expect(reaches(forms[0]!, root), "sed r reads the key on disk").toBe(true);
    // A protected file: the hook refuses sed's writes to it, through the one table of writes.
    for (const kind of ["orchestrator", "worker"] as const) for (const words of ["sed -n 'w ROADMAP.md' a.md", "sed -n 's/a/b/w .claude/settings.json' a.md"]) expect(shellAuthorityProblem(words, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }), `${kind}: ${words}`).toBeTruthy();
    // A script Orchid can't read, that may read a file, is refused; one that only prints is not.
    for (const [, ctx] of contexts(root)) {
      expect(decidePermission("Bash", { command: "sed -f script.sed a.md" }, ctx, sedAllowed).allow).toBe(false);
      expect(decidePermission("Bash", { command: "sed -n '1,3p' a.md" }, ctx, sedAllowed).allow).toBe(true);
    }
  });

  it("has every option table declare which valued options carry a file, and the callback reads them", () => {
    const missing: string[] = [];
    for (const program of [...OPTION_PROGRAMS, ...Object.keys(SPECS)]) {
      const tables: { valued: string[]; files: readonly string[] }[] = optionTables(program).map((t) => ({ valued: [...t.valued, ...(t.optional ?? []), ...(t.list ?? [])].map((v) => `-${v}`).concat(t.longValued, t.longOptional ?? []), files: t.files }));
      if (Object.hasOwn(SPECS, program)) {
        const s = SPECS[program]!;
        tables.push({ valued: [...s.valued].map((v) => `-${v}`).concat(s.longValued, "longOptional" in s ? (s.longOptional ?? []) : []), files: s.files });
      }
      for (const t of tables) {
        expect(Array.isArray(t.files), program).toBe(true);
        for (const f of t.files) if (!t.valued.includes(f)) missing.push(`${program}: ${f} is declared a file option but takes no value`);
        // A valued option named for a file must be declared one.
        for (const v of t.valued) if (/^--(.*-)?(file|files-from|exclude-from|include-from|directory|dir|cwd|prefix|makefile)$/.test(v) && !t.files.includes(v) && !NOT_FILES.has(v)) missing.push(`${program}: ${v} names a file but is not declared`);
      }
    }
    expect(missing).toEqual([]);
    for (const [program, option] of [["grep", "-f"], ["grep", "--file"], ["sed", "-f"], ["sed", "--file"], ["tar", "-T"], ["tar", "--files-from"], ["rsync", "--files-from"], ["rsync", "--exclude-from"], ["make", "-f"]] as const) {
      const declared = [...optionTables(program).flatMap((t) => t.files), ...(Object.hasOwn(SPECS, program) ? SPECS[program]!.files : [])];
      expect(declared, `${program} ${option}`).toContain(option);
    }
    expect(optionFiles("grep", ["-Fxvfk", "a.md"])).toContain("k");
    expect(optionFiles("grep", ["--file=k", "a.md"])).toContain("k");
    const perms = readFileSync(path.join(import.meta.dirname, "..", "..", "src/supervisor/permissions.ts"), "utf8");
    expect(perms).toMatch(/for \(const f of optionFiles\(name, /);
    expect(perms).toMatch(/const reads = sedReads\(sedArgs\);/);
    expect(readFileSync(path.join(import.meta.dirname, "..", "..", "src/authority/writes.ts"), "utf8")).toMatch(/if \(word\.text\.startsWith\("-"\)\) return !flagOnlyWord\(program, word\.text, prior\);/);
  });

  it("reads a sed script's files, and an option word by the tables", () => {
    expect(sedScriptFiles("1r k\nw out\ns/a/b/w o2")).toEqual({ reads: ["k"], writes: ["out", "o2"] });
    expect(sedScriptFiles("R k")).toEqual({ reads: ["k"], writes: [] });
    for (const w of ["-n", "-rn", "-i", "-c", "--count"]) expect(flagOnlyWord("grep", w), w).toBe(true);
    for (const w of ["-f", "-fk", "-Fxvfk", "-e", "--file=k", "--file", "--fil", "-Z"]) expect(flagOnlyWord("grep", w), w).toBe(false);
    for (const w of ["-n", "-eR k", "-e1r k"]) expect(flagOnlyWord("sed", w), w).toBe(w === "-n");
    expect(flagOnlyWord("cat", "-n"), "no table: no option passes").toBe(false);
  });
});

/**
 * Guard (#226 round 30): `--` ends options. Under a command run from each found file's folder, a word
 * after it is an operand, read from that folder, so only `{}` passes; and a dash word after an operand
 * is an option only where the program permutes (GNU), so it passes nowhere. Before, `-execdir sort -- -u`
 * with a link named -u in the found folder read the key: the word after `--` was judged as a flag.
 */
describe("`--` ends options under a command run from each found file's folder (#226 round 30)", () => {
  it.skipIf(process.platform === "win32")("refuses `-- -<flag>` with a link of that name for sort, wc, cat, head, grep and tar, and the table is not vacuous", async (ctx) => {
    // shows: whether the run prints the file's text, so reading the key shows on disk (wc prints counts, tar -c with no -f
    // writes where its build says, and GNU sort reads a dash word after an operand as an option).
    const forms: { program: string; flag: string; words: (f: string) => string; shows?: false }[] = [
      { program: "sort", flag: "-u", words: (f) => `sort -- ${f}` },
      { program: "sort", flag: "-b", words: (f) => `sort -b -- ${f}` },
      { program: "wc", flag: "-l", words: (f) => `wc -- ${f}`, shows: false },
      { program: "cat", flag: "-n", words: (f) => `cat -- ${f}` },
      { program: "head", flag: "-v", words: (f) => `head -- ${f}` },
      { program: "grep", flag: "-n", words: (f) => `grep -- SECRET ${f}` },
      { program: "tar", flag: "-v", words: (f) => `tar -c -- ${f}`, shows: false },
      // After an operand: an operand where the program stops at the first one.
      { program: "sort", flag: "-r", words: (f) => `sort {} ${f}`, shows: false },
    ];
    const missed: string[] = [];
    const ran: OnDisk[] = [];
    for (const { flag, words, shows } of forms) {
      const root = project("none");
      const from = path.join(root, "sub", "deeper");
      mkdirSync(from, { recursive: true });
      writeFileSync(path.join(from, "x"), "x\n");
      symlinkSync(path.relative(from, path.join(home, ".ssh", "id_ed25519")), path.join(from, flag));
      const command = `find sub -name x -execdir ${words(flag)} \\;`;
      for (const [role, c] of contexts(root)) if (decidePermission("Bash", { command }, c, sedAllowed).allow) missed.push(`${role}: ${command}`);
      if (shows !== false) ran.push(onDisk(command, () => reaches(command, root)));
    }
    expect(missed).toEqual([]);
    // Not "refuse every --": options before it, and `{}` after it.
    const root = project("none");
    mkdirSync(path.join(root, "sub", "deeper"), { recursive: true });
    writeFileSync(path.join(root, "sub", "deeper", "x"), "x\n");
    for (const [, c] of contexts(root)) for (const command of ["find sub -name x -execdir sort -r -- {} \\;", "find sub -name x -execdir wc -l {} +"]) expect(decidePermission("Bash", { command }, c, sedAllowed).allow, command).toBe(true);
    await expectOnDisk(ctx, "read the key", ran);
  });

  it("reads no word after `--` or after an operand as a flag, for every program with a table", () => {
    const wrong: string[] = [];
    for (const program of [...OPTION_PROGRAMS, ...Object.keys(SPECS)]) {
      for (const flag of ["-n", "-u", "-l", "-v", "-r", "-b"]) {
        if (flagOnlyWord(program, flag, ["--"])) wrong.push(`${program} -- ${flag}`);
        if (flagOnlyWord(program, flag, ["-n", "--"])) wrong.push(`${program} -n -- ${flag}`);
        if (flagOnlyWord(program, flag, ["{}"])) wrong.push(`${program} {} ${flag}`);
      }
      if (flagOnlyWord(program, "--", ["--"])) wrong.push(`${program} -- --`);
    }
    expect(wrong).toEqual([]);
    // Before them, a flag is a flag.
    expect(flagOnlyWord("sort", "-u")).toBe(true);
    expect(flagOnlyWord("sort", "-u", ["-r"])).toBe(true);
  });
});
