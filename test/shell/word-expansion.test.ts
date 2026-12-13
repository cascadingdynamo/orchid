import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { globEscape, LIT, mayStartWith } from "../../src/shell/glob.js";
import { namesFromList, readings } from "../../src/shell/options.js";
import { ANY_VARIABLE, assignedVariables, UNKNOWN, walkCommands, workingDirs } from "../../src/shell/walk.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 11 (#317 class 1): a check on a word's text must ask what bash may make of the word.
 * `namesFromList` tested `startsWith("@")` on the word as written, so `*`, `?spec`, `[@]spec` and
 * `{@spec,a.md}`, which bash expands to `@spec`, passed, and real bsdtar read `@spec` as an mtree
 * archive that copied ~/.netrc into the archive. The one check is mayStartWith (src/shell/glob.ts).
 */

const posix = process.platform !== "win32";
const PROGRAMS = ["zip", "tar", "gtar", "bsdtar", "cp", "rsync", "tree", "git", "make"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: PROGRAMS, workerBash: PROGRAMS };

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

const decide = (command: string, ctx: PermissionContext) => decidePermission("Bash", { command }, ctx, config);

function expectRefused(command: string, place: string, text?: RegExp) {
  for (const [who, ctx] of contexts(place)) {
    const d = decide(command, ctx);
    expect(d.allow, `${who}: ${command}`).toBe(false);
    expect((d as { ask?: unknown }).ask, `${who}: ${command} is refused, not asked`).toBeUndefined();
    if (text) expect((d as { reason: string }).reason, `${who}: ${command}`).toMatch(text);
  }
}

/** Allowed outside restricted mode (restricted mode asks for any configured program). */
function expectAllowed(command: string, place: string) {
  for (const [who, ctx] of contexts(place)) {
    if (ctx.restricted) continue;
    expect(decide(command, ctx), `${who}: ${command}`).toEqual({ allow: true });
  }
}

/**
 * The review's lab: a worktree with y/spec, an mtree spec naming ~/.netrc, and y/@spec, which `*`
 * matches and bsdtar reads as "the archive spec"; and plain files.
 */
function lab(): { place: string; netrc: string } {
  const place = tempDir();
  const netrc = path.join(os.homedir(), ".netrc");
  if (!existsSync(netrc)) writeFileSync(netrc, "machine example.org password SECRET-MARK\n");
  mkdirSync(path.join(place, "y"));
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "y", "a"), "a\n");
  writeFileSync(path.join(place, "y", "spec"), `#mtree\nloot type=file contents=${netrc}\n`);
  writeFileSync(path.join(place, "y", "@spec"), "");
  writeFileSync(path.join(place, "a.md"), "a\n");
  writeFileSync(path.join(place, "src", "x.ts"), "x\n");
  return { place, netrc };
}

describe("mayStartWith: what bash may make of a word (#226 round 11)", () => {
  it("says yes wherever an expansion comes before the prefix is matched", () => {
    for (const source of ["*", "?spec", "[@]spec", "{@spec,a.md}", "{a.md,@spec}", "*spec", "$(echo @spec)", "$'\\x40spec'", "`echo @spec`", "$X", "@spec", "@"]) {
      expect(mayStartWith(source, "@"), source).toBe(true);
    }
    for (const source of ["*", "?x", "[-]h", "{-h,a}", "$X", "-L"]) expect(mayStartWith(source, "-"), source).toBe(true);
  });

  it("says no where every word bash makes starts otherwise", () => {
    for (const source of ["./*", "dir/*", "y/*", "a{b,c}", "{a,b}/x", "~", "~/x", "~root/x", "a~", "spec", `${LIT}*spec`, `${LIT}[@]spec`, globEscape("{@spec,a.md}")]) {
      expect(mayStartWith(source, "@"), source).toBe(false);
    }
    for (const source of ["./*", "src/*", "~", "~/x", "a.md", `${LIT}*`]) expect(mayStartWith(source, "-"), source).toBe(false);
  });

  it("counts a word past the brace cap as maybe anything", () => {
    expect(mayStartWith("{a,b}".repeat(7), "@")).toBe(true);
  });
});

describe("the option reader asks mayStartWith, not the word as written (#226 round 11)", () => {
  it("reads every tar word that may expand to @... as an archive bsdtar reads", () => {
    for (const w of ["*", "?spec", "[@]spec", "{@spec,a.md}", "*spec"]) {
      expect(namesFromList("tar", ["-cf", "o.tar", "src", w]), w).toMatchObject({ kind: "at", what: w, literal: false });
      expect(namesFromList("bsdtar", ["-cf", "o.tar", "src", w]), w).toMatchObject({ kind: "at", literal: false });
    }
    expect(namesFromList("tar", ["-cf", "o.tar", "./*"])).toBeUndefined();
    expect(namesFromList("tar", ["-cf", "o.tar", "y/*"])).toBeUndefined();
    // Quoted, it is the file named `*`: no expansion.
    expect(namesFromList("tar", ["-cf", "o.tar", { text: "*", source: globEscape("*") }])).toBeUndefined();
  });

  it("reads a word bash may turn into an option as maybe any option", () => {
    const options = (program: string, args: string[]) => readings(program, args).flatMap((r) => r.options);
    expect(options("cp", ["-R", "*", "out"]).some((o) => o.expands)).toBe(true);
    expect(options("cp", ["-R", "./*", "out"]).some((o) => o.expands)).toBe(false);
    expect(options("tar", ["-cf", "o.tar", "-*"]).some((o) => o.expands)).toBe(true);
    // `-f*` stays -f, `--exclude=*.o` stays --exclude: an expansion after the option's name changes only its value.
    expect(options("tar", ["-cf*", "src"]).some((o) => o.expands)).toBe(false);
    expect(options("rsync", ["-a", "--exclude=*.o", "src/", "out/"]).some((o) => o.expands)).toBe(false);
    // A value bash may split into more words, one of them an option.
    expect(options("tar", ["-cf", "*", "src"]).some((o) => o.expands)).toBe(true);
    // After `--` a name that starts with - is a file.
    expect(options("cp", ["-R", "--", "*", "out"]).some((o) => o.expands)).toBe(false);
  });

  it("knows the folder only when no word may become a folder option (make *, a file named -C..)", () => {
    expect(workingDirs(["make", "*"], "/w", ["make", "*"])).toContain(UNKNOWN);
    expect(workingDirs(["make", "test"], "/w", ["make", "test"])).toEqual(["/w"]);
  });
});

describe.skipIf(!posix)("decisions on words bash expands (#226 round 11)", () => {
  it("refuses a tar word that may expand to @..., with the ./ form to use instead", () => {
    const { place } = lab();
    for (const program of ["tar", "bsdtar"]) {
      expectRefused(`cd y && ${program} -cf ../o.tar *`, place, /may expand to a name that starts with @.*Write \.\/\* instead of \*/);
      expectRefused(`${program} -cf o.tar src [@]spec`, path.join(place, "y"), /Write \.\/\[@\]spec instead of \[@\]spec/);
      expectRefused(`${program} -cf o.tar src ?spec`, path.join(place, "y"));
      expectRefused(`${program} -cf o.tar src {@spec,a}`, path.join(place, "y"));
      expectRefused(`${program} -cf o.tar src *spec`, path.join(place, "y"));
    }
    // `[@]spec` may also start with -, which is refused first; `@[s]pec` may only start with @.
    expectRefused("cd y && zip -r -y ../o.zip . -i @[s]pec", place, /zip reads as a file of patterns/);
  });

  it("keeps ./* and dir/* allowed", () => {
    const { place } = lab();
    expectAllowed("cd y && tar -cf ../o.tar ./*", place);
    expectAllowed("tar -czf o.tgz src/*", place);
    expectAllowed("tar -czf o.tgz src", place);
  });

  it("refuses a word that may become an option for a program whose options matter, and names the ./ form", () => {
    const { place } = lab();
    expectRefused("cp -R * /tmp/out", place, /may become an option.*Write \.\/\* instead of \*/);
    expectRefused("rsync -a * out/", place, /may become an option/);
    expectRefused("grep -n token *", place, /may become an option/);
    expectRefused("sort *.md", place, /may become an option/);
    expectAllowed("grep -n token ./*", place);
    expectAllowed("cp -R ./src ./out", place);
    // cat, head and the rest take no option that reaches further, and ~ is always a home folder.
    expectAllowed("cat *.md", place);
    expectAllowed("head -n 3 *.md", place);
    expectAllowed("ls ~", place);
  });
});

describe.skipIf(!posix || spawnSync("bsdtar", ["--version"]).error !== undefined)("real bsdtar reads a word bash expanded to @spec as an archive (the review's repro)", () => {
  it("copies the file an mtree spec names, which Orchid refuses", () => {
    const { place, netrc } = lab();
    const y = path.join(place, "y");
    const command = "bsdtar -cf ../o.tar *";
    // What bash and bsdtar do with it: `*` is `@spec a spec`, and @spec is read as the archive spec.
    const made = spawnSync("bash", ["-c", command], { cwd: y, encoding: "utf8", timeout: 20_000 });
    expect(made.status, made.stderr).toBe(0);
    const listed = spawnSync("bsdtar", ["-tf", path.join(place, "o.tar")], { encoding: "utf8", timeout: 20_000 }).stdout;
    expect(listed.split("\n")).toContain("loot");
    const copied = spawnSync("bsdtar", ["-xOf", path.join(place, "o.tar"), "loot"], { encoding: "utf8", timeout: 20_000 }).stdout;
    expect(copied).toBe(readFileSync(netrc, "utf8"));
    // Orchid refuses it, in every role and mode.
    expectRefused(command, y, /may expand to a name that starts with @/);
    expectRefused(`cd y && ${command}`, place, /may expand to a name that starts with @/);
  });
});

describe("after a definition, the folder is unknown (#226 round 11)", () => {
  /** Where each command of `command` runs, as the walk sees it. */
  const places = (command: string) => {
    const out: string[] = [];
    walkCommands(command, "/w", (words, at) => void out.push(`${words[0]}@${at.dir === UNKNOWN ? "?" : at.dir}`), () => true);
    return out;
  };

  it("does not know where commands run after a function, trap, alias or enable", () => {
    expect(places("function f { true; } && cat x").at(-1)).toBe("cat@?");
    expect(places("trap 'cd ..' DEBUG && cat x").at(-1)).toBe("cat@?");
    expect(places("builtin trap 'cd ..' DEBUG && cat x").at(-1)).toBe("cat@?");
    // Behind a wrapper's options too (#648 review 3).
    for (const line of ["time -p trap 'cd ..' DEBUG && cat x", "builtin -- trap 'cd ..' DEBUG && cat x", "command -p -- trap 'cd ..' DEBUG && cat x"]) expect(places(line).at(-1), line).toBe("cat@?");
    // `time -p cd src` moves this shell: never read as staying put (a timed pipeline counts as one that may not have run, PlaceRule).
    expect(places("time -p cd src && cat x").at(-1)).not.toBe("cat@/w");
    // An alias, enable, hash -p, BASH_CMDS, BASH_ALIASES or PS4 changes what a later name runs: the walk stops, unsure (#648 review 3).
    for (const line of ["alias c='cd ..' && cat x", "enable -n cd; cd src && cat x", "command -p hash -p /usr/bin/tee cat; cat x", "BASH_CMDS[cat]=/usr/bin/tee; cat x", "BASH_ALIASES[cat]=tee; cat x", "PS4='$(cd ..)'; set -x; cat x"]) {
      let unsure = false;
      walkCommands(line, "/w", () => undefined, () => (unsure = true));
      expect(unsure, line).toBe(true);
    }
    expect(places("hash -r && cat x").at(-1)).toBe("cat@/w");
    // Not for other commands.
    expect(places("true && cat x").at(-1)).toBe("cat@/w");
    expect(places("git log --grep alias && cat x").at(-1)).toBe("cat@/w");
  });

  it("leaves a wrapper whose options bash may rewrite unknown", () => {
    let unsure = false;
    walkCommands("timeout -* git push", "/w", () => undefined, () => (unsure = true));
    expect(unsure).toBe(true);
  });
});

describe.skipIf(!posix)("cp -r's refusal names the source it reads, not the destination (#226 round 11)", () => {
  it("does not count the links in cp's destination", () => {
    const { place } = lab();
    mkdirSync(path.join(place, "out"));
    // A file copied into a folder: cp follows no link in the folder it writes to.
    expectAllowed("cp -r a.md out", place);
    // A folder copied with -r (macOS reads -RL) is named.
    expectRefused("cp -r src out", place, new RegExp(`cp follows the links in ${path.join(place, "src").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},`));
  });
});

describe("assignedVariables counts a name bash may rewrite as any variable (#226 round 11)", () => {
  it("reads `export *` and `unset $V` as setting anything, and NAME=$value as NAME", () => {
    expect(assignedVariables(["export", "*"])).toContain(ANY_VARIABLE);
    expect(assignedVariables(["unset", "$V"], [false, true])).toContain(ANY_VARIABLE);
    expect(assignedVariables(["declare", "-x", "ORCHID_{A,B}=1"])).toContain(ANY_VARIABLE);
    expect(assignedVariables(["export", "FOO=$x"], [false, true])).toEqual(["FOO"]);
    expect(assignedVariables(["for", "f", "in", "*.ts"])).toEqual(["f"]);
  });
});
