import { readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";

import path from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentRepoGit, execGit, HARDENED_FETCH, spawnGit } from "../../src/git/daemon-git.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { fileUrl } from "./local-url.js";
import { gitProgram } from "../../src/git/process.js";
import { placeJail } from "../../src/authority/place-jail.js";

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

describe("one way to run git", () => {
  it("names the folder every git runs in, never the process's own (PR #283 round 5)", () => {
    // execGit, spawnGit and agentRepoGit take a cwd their callers must give (GitOptions; placedCwd
    // refuses none at run time). The git started inside daemon-git.ts names one too, or passes on
    // the options placedCwd checked. It starts every git through src/git/process.ts (#364, #375),
    // whose options type requires a cwd.
    const text = readFileSync(path.join(SRC, "git", "daemon-git.ts"), "utf8");
    const unnamed: string[] = [];
    const calls = [...text.matchAll(/\b(gitProcess|gitProcessOut)\(/g)];
    expect(calls.length).toBeGreaterThan(10);
    expect(readFileSync(path.join(SRC, "git", "process.ts"), "utf8")).toMatch(/options: SpawnSyncOptions & \{ cwd: string \}/);
    for (const m of calls) {
      // Not in a comment.
      if (/^\s*(\/\/|\*)/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index))) continue;
      const call = text.slice(m.index, text.indexOf(";", m.index));
      if (!/\bcwd\b|\.\.\.options\b/.test(call)) unnamed.push(call.slice(0, 120));
    }
    expect(unnamed).toEqual([]);
    expect(text).not.toMatch(/process\.cwd\(\)/);
  });

  it("starts git only through src/git/process.ts", () => {
    const raw = /\b(execFileSync|spawnSync|execFile|spawn|execSync|exec)\(\s*["'`]git["'`\s]/;
    const offenders = files(SRC).filter((f) => rel(f) !== "git/process.ts" && raw.test(readFileSync(f, "utf8")));
    expect(offenders.map(rel)).toEqual([]);
  });

  /**
   * The check above reads text; this one reads how child_process reaches each file (PR #283 round 3).
   * A TypeScript AST would be stronger, but the compiler here is the native one (TypeScript 7), which
   * has no JavaScript API, and some 45 modules start programs (the owner's tools, browsers, claude),
   * so a short list of modules allowed to import child_process is not feasible. Instead:
   * - child_process comes in only as named imports, never aliased, a namespace, a default, require() or import();
   * - an imported function is only ever called, never passed on or renamed (which would hide its calls);
   * - every call names its program as a literal that is not git, or is one listed here with its reason,
   *   so a new call that could start git from a variable fails until someone looks at it.
   */
  it("starts no program from a variable that could be git, except the calls listed with their reason", () => {
    const VARIABLE_PROGRAMS: Record<string, string[]> = {
      // The OS's opener for the dashboard link: open, xdg-open or cmd /c start.
      "dashboard-link.ts": ["program"],
      // The owner's job and check commands, through their shell.
      "jobs/exec.ts": ["posixShell("],
      "maintenance/health.ts": ["posixShell("],
      // The measured arm's command, the owner's.
      "measure/grade.ts": ["cmd === \"node\" ? process.execPath : programPath(cmd!"],
      // whoami and icacls on Windows, each by its absolute path (moved here from setup/env.ts by #303).
      "setup/private-file.ts": ["cmd"],
      // The claude CLI, and which/where to find it.
      "supervisor/auth.ts": ["program"],
      // The update's shell: git goes to spawnGit on the same line.
      "update/update.ts": ["program"],
      // The keeper starts the daemon: node itself.
      "cli/app.ts": ["process.execPath"],
      // The share check's worker: Orchid's own scan script, forked with node (#288).
      "ledger/artifact-scan.ts": ["file"],
      // The jail (bwrap or sandbox-exec, by absolute path) around cat reading a clone's HEAD or index (#537 review).
      "authority/place-jail.ts": ["words[0]!"],
    };
    // A child_process function passed on as a value, with its reason: the forge CLI's runner (gh, glab).
    const VALUE_USES: Record<string, string[]> = { "forge/cli.ts": ["const exec = promisify(execFile);"] };
    const problems: string[] = [];
    for (const f of files(SRC)) {
      const name = rel(f);
      // The one git runner's process layer: git by its absolute path, timed and killed (#364, #375).
      if (name === "git/process.ts") continue;
      const text = readFileSync(f, "utf8");
      // A dynamic import is read as a named one when it is destructured by name (`const { spawn } = await import(...)`).
      const named = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["'];?|const\s*\{([^}]*)\}\s*=\s*await\s+import\(\s*["'](?:node:)?child_process["']\s*\);?/g;
      if (/\brequire\(\s*["'](node:)?child_process["']|import\s+(\*\s+as\s+)?\w+\s+from\s+["'](node:)?child_process["']/.test(text) || /\bimport\(\s*["'](node:)?child_process["']/.test(text.replace(named, "").replace(/import\(["']node:child_process["']\)\.\w+/g, ""))) problems.push(`${name}: child_process imported other than by name`);
      const fns: string[] = [];
      for (const m of text.matchAll(named)) {
        for (const b of (m[1] ?? m[2])!.split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type "))) {
          if (/\sas\s|:/.test(b)) problems.push(`${name}: ${b} renames a child_process function`);
          else fns.push(b);
        }
      }
      const body = text.replace(named, "");
      for (const fn of fns) {
        for (const m of body.matchAll(new RegExp(`\\b${fn}\\b(\\s*\\(\\s*([^,)]*))?`, "g"))) {
          if (m[1] === undefined) {
            // Named in a comment, a type or prose is fine; as a value (`= fn`, `(fn)`, `fn,`) it would hide its calls.
            const after = body.slice(m.index + fn.length).trimStart()[0] ?? "";
            const before = body.slice(0, m.index).trimEnd().slice(-1);
            if (!",);]}".includes(after) && !"=(,[:?".includes(before)) continue;
            const line = body.slice(body.lastIndexOf("\n", m.index) + 1, body.indexOf("\n", m.index));
            if (!/^\s*(\/\/|\*|\/\*)/.test(line) && !/ReturnType<typeof/.test(line) && !(VALUE_USES[name] ?? []).includes(line.trim())) problems.push(`${name}: ${fn} used other than called: ${line.trim()}`);
            continue;
          }
          const first = m[2]!.trim();
          if (/^["'`]/.test(first)) {
            if (/^["'`](git|git\.exe)(["'`]|\s)/i.test(first)) problems.push(`${name}: ${fn}(${first}`);
            // A program resolved to its absolute path (test/fs/program-guard.test.ts) is named, not a variable.
          } else if (!/^(programPath|tryProgramPath|windowsProgram)\(/.test(first) && !(VARIABLE_PROGRAMS[name] ?? []).includes(first)) problems.push(`${name}: ${fn}(${first} starts a program from a variable`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("names the base branch in full wherever git is given it", () => {
    // Short names resolve through refs/tags and refs/heads before refs/remotes: an agent's tag or
    // branch could stand in for the base. Exempt: Orchid's own install (update.ts), and the shell
    // policy, which reads the words of agents' commands rather than running git.
    const exempt = new Set(["git/refs.ts", "update/update.ts", "cli/update.ts", "authority/bash.ts", "streams/landing.ts"]);
    // Names, not refs given to git: the usual main-line names the resolver lists first when it asks (#497).
    const names = new Set(["git/base-branch.ts:const USUAL"]);
    const short = /["'](origin\/(main|master))["']|\[\s*["']main["'],\s*["']master["']|(?<!refs\/remotes\/)`\$\{remote(Of\([a-z]+\))?\}\/\$\{base(Of\([a-z]+\))?\}`/;
    const offenders = files(SRC)
      .filter((f) => !exempt.has(rel(f)))
      .flatMap((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .map((line, i) => ({ line, at: `${rel(f)}:${i + 1}` }))
          .filter(({ line }) => !names.has(`${rel(f)}:${line.split(" =")[0]}`))
          .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && short.test(line) && !/(message|Error|`[^`]*\b(not|on|Fetched|could|of|into)\b)/.test(line)),
      );
    expect(offenders.map((o) => `${o.at}: ${o.line.trim()}`)).toEqual([]);
  });
});

// #317, class 2: Orchid's own git running with config or hooks an agent can write. One hardened
// entry point (agentRepoGit) for every git on, from or into an agent's repository.
describe("one hardened way into an agent's repository (#317)", () => {
  it("refuses git that reaches into an agents' area any other way", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
    const clone = path.join(worktreesRoot(root), "s1", ".git");
    const head = git(root, "rev-parse", "HEAD");
    for (const args of [
      ["-C", root, "push", "-q", clone, `${head}:refs/heads/x`],
      ["-C", root, "fetch", "-q", clone, "HEAD"],
      ["-C", root, "fetch", "-q", fileUrl(clone), "HEAD"],
      ["-C", root, "ls-remote", clone],
      ["clone", "-q", "--bare", clone, path.join(tempDir(), "c.git")],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/only through agentRepoGit/);
      expect(spawnGit(args, { cwd: root, encoding: "utf8" }).status, args.join(" ")).not.toBe(0);
    }
  });

  it("runs the other side with no hook, gc or maintenance of the agent's repository", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s2", "orchid/s2", "HEAD");
    const place = path.join(worktreesRoot(root), "s2");
    const proof = path.join(tempDir(), "ran");
    const hook = path.join(tempDir(), "hook");
    writeFileSync(hook, `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    for (const h of ["pre-receive", "post-receive", "reference-transaction", "post-update"]) writeFileSync(path.join(place, ".git", "hooks", h), `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    for (const [k, v] of [["gc.auto", "1"], ["gc.autoPackLimit", "1"], ["gc.autoDetach", "false"], ["gc.recentObjectsHook", hook], ["maintenance.auto", "true"], ["maintenance.autoDetach", "false"], ["receive.unpackLimit", "1"], ["core.alternateRefsCommand", hook], ["core.fsmonitor", hook]]) git(place, "config", k!, v!);
    const junk = path.join(tempDir(), "junk");
    writeFileSync(junk, "junk\n");
    git(place, "hash-object", "-w", junk);
    writeFileSync(path.join(root, "n.txt"), "new\n");
    git(root, "add", "n.txt");
    git(root, "-c", "user.name=a", "-c", "user.email=a@x", "commit", "-qm", "n");
    const push = () => agentRepoGit(["-C", root, "push", "-q", "--no-verify", path.join(place, ".git"), "HEAD:refs/heads/pushed"], { cwd: root, stdio: "pipe" });
    // With no OS sandbox (native Windows) Orchid pushes into no clone: refused, so nothing runs there either.
    if (!placeJail()) {
      expect(push).toThrow(/no OS sandbox/);
      expect(existsSync(proof)).toBe(false);
      return;
    }
    push();
    expect(git(place, "-c", "core.hooksPath=/dev/null", "rev-parse", "refs/heads/pushed")).toBe(git(root, "rev-parse", "HEAD"));
    expect(existsSync(proof)).toBe(false);
  });

  it("never asks git to go into a submodule (PR #283 round 3)", () => {
    // The overrides keep git out of submodules (submodule.recurse, fetch/push.recurseSubmodules,
    // diff.ignoreSubmodules, --ignore-submodules=all); an explicit option would beat them. The
    // shell policy and git-args.ts read these words in agents' commands, they never pass them.
    // daemon-git.ts names `submodule` to refuse it.
    const exempt = new Set(["authority/git-args.ts", "authority/bash.ts", "supervisor/restricted.ts", "git/daemon-git.ts"]);
    const into = /["'`]--recurse-submodules|["'`]--ignore-submodules=(?!all)|["'`]submodule["'`]\s*[,\]]/;
    const offenders = files(SRC).filter((f) => !exempt.has(rel(f)) && readFileSync(f, "utf8").split("\n").some((l) => !/^\s*(\/\/|\*)/.test(l) && into.test(l)));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("is the only code that builds the other side's command or turns lazy fetch and auto gc off", () => {
    // git-args.ts and config.ts read these options in agents' and the owner's words, they never set them;
    // scratch.ts pins Orchid's own history copies, which the entry fills.
    const exempt = new Set(["git/daemon-git.ts", "authority/git-args.ts", "config.ts", "git/scratch.ts"]);
    const built = /--(upload|receive)-pack=|GIT_NO_LAZY_FETCH["']?\s*[:=]|receive\.autogc|GIT_CONFIG_GLOBAL:/;
    const offenders = files(SRC).filter((f) => !exempt.has(rel(f)) && readFileSync(f, "utf8").split("\n").some((l) => !/^\s*(\/\/|\*)/.test(l) && built.test(l)));
    expect(offenders.map(rel)).toEqual([]);
    // The landing check's probes of an agent's repository run only through the entry.
    expect(readFileSync(path.join(SRC, "git", "agent-git.ts"), "utf8")).not.toMatch(/\b(execGit|spawnGit)\b/);
  });

  it("lets git use only the usual transports, and HARDENED_FETCH only local ones (PR #283 round 4)", () => {
    const root = tempRepo();
    // A remote helper is a program git finds by the URL's scheme.
    expect(() => execGit(["-C", root, "ls-remote", "orchidtest::x"], { cwd: root, stdio: "pipe" })).toThrow(/transport 'orchidtest' not allowed/);
    expect(() => execGit(["-C", root, "fetch", "-q", "ext::sh -c true"], { cwd: root, stdio: "pipe" })).toThrow(/transport 'ext' not allowed/);
    // Refused before any connection: no network. (192.0.2.0/24 is reserved for documentation: never this machine.)
    expect(() => execGit(["-C", root, ...HARDENED_FETCH, "fetch", "-q", "https://192.0.2.1:9/x.git"], { cwd: root, stdio: "pipe" })).toThrow(/transport 'https' not allowed/);
    // A local fetch still works.
    const other = tempRepo();
    execGit(["-C", root, ...HARDENED_FETCH, "fetch", "-q", other, "HEAD"], { cwd: root, stdio: "pipe" });
  });

  it("refuses a remote named for an agents' area, however it is named (PR #283 round 3)", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s3", "orchid/s3", "HEAD");
    const clone = path.join(worktreesRoot(root), "s3", ".git");
    git(root, "remote", "add", "evil", clone);
    git(root, "config", "branch.main.remote", "evil");
    for (const args of [
      ["-C", root, "push", "-q", "evil", "HEAD:refs/heads/x"],
      ["-C", root, "fetch", "-q", "evil"],
      ["-C", root, "-c", `remote.zz.url=${clone}`, "push", "-q", "zz", "HEAD:refs/heads/x"],
      ["-C", root, "-c", `url.${clone}.insteadOf=agent:`, "push", "-q", "agent:", "HEAD:refs/heads/x"],
      ["-C", root, "push", "-q", `--repo=evil`, "HEAD:refs/heads/x"],
      // The remote git would use when none is named.
      ["-C", root, "fetch", "-q"],
      ["-C", root, "pull", "-q"],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/only through agentRepoGit/);
    }
    // pushInsteadOf, which `ls-remote --get-url` does not apply (PR #283 round 4): refused when it leads to this machine.
    for (const args of [
      ["-C", root, "-c", `url.${clone}.pushInsteadOf=https://x.invalid/`, "push", "-q", "https://x.invalid/", "HEAD:refs/heads/x"],
      ["-C", root, "-c", "remote.zz.url=https://x.invalid/", "-c", `url.${clone}.pushInsteadOf=https://x.invalid/`, "push", "-q", "zz", "HEAD:refs/heads/x"],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), args.join(" ")).toThrow(/pushInsteadOf/);
    }
    // `remote update` is refused outright, whatever its remotes are (#341).
    expect(() => execGit(["-C", root, "remote", "update"], { cwd: root, stdio: "pipe" })).toThrow(/runs no git remote update/);
    // A push URL only: the fetch URL is elsewhere.
    git(root, "remote", "add", "split", path.join(tempDir(), "x.git"));
    git(root, "remote", "set-url", "--push", "split", clone);
    expect(() => execGit(["-C", root, "push", "-q", "split", "HEAD:refs/heads/x"], { cwd: root, stdio: "pipe" })).toThrow(/only through agentRepoGit/);
  });

  // Windows allows no CR in a file name.
  it.skipIf(process.platform === "win32")("reads a remote's URL with a CR kept: a repository \"r\\r\" in an area beside a link \"r\" out of it is still refused (#317, class 5)", () => {
    const root = tempRepo();
    addStreamWorktree(root, "s4", "orchid/s4", "HEAD");
    const place = path.join(worktreesRoot(root), "s4");
    const repo = path.join(place, "r\r");
    git(tempDir(), "init", "-q", "--bare", repo);
    // Read with the CR dropped, the URL would name this link, which leads outside every area.
    symlinkSync(tempRepo(), path.join(place, "r"));
    git(root, "remote", "add", "cr", repo);
    for (const args of [
      ["-C", root, "push", "-q", "cr", "HEAD:refs/heads/x"],
      ["-C", root, "-c", `remote.zz.url=${repo}`, "push", "-q", "zz", "HEAD:refs/heads/x"],
    ]) {
      expect(() => execGit(args, { cwd: root, stdio: "pipe" }), JSON.stringify(args)).toThrow(/only through agentRepoGit|control character/);
    }
  });

  it("runs git submodule nowhere", () => {
    const root = tempRepo();
    expect(() => execGit(["-C", root, "submodule", "update"], { cwd: root, stdio: "pipe" })).toThrow(/submodule/);
  });

  it("hardens the other side of every local transport, however the remote is named", () => {
    const root = tempRepo();
    const proof = path.join(tempDir(), "ran");
    const bare = path.join(tempDir(), "up.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    for (const h of ["pre-receive", "post-receive", "post-update", "pre-upload"]) writeFileSync(path.join(bare, "hooks", h), `#!/bin/sh\necho ran >> ${proof}\n`, { mode: 0o755 });
    git(root, "remote", "add", "up", bare);
    execGit(["-C", root, "push", "-q", "up", "HEAD:refs/heads/main"], { cwd: root, stdio: "pipe" });
    execGit(["-C", root, "push", "-q", bare, "HEAD:refs/heads/other"], { cwd: root, stdio: "pipe" });
    execGit(["-C", root, "fetch", "-q", "up"], { cwd: root, stdio: "pipe" });
    expect(git(bare, "rev-parse", "refs/heads/other")).toBe(git(root, "rev-parse", "HEAD"));
    expect(existsSync(proof)).toBe(false);
  });
});

/**
 * #537 review: git that reaches a place's own git folder without cloneProblem judging it first
 * could read objects through whatever that folder points at. Every git Orchid starts goes through
 * gitProcess/gitProcessOut (above), which only daemon-git.ts imports; there, each direct call sits
 * in a function listed here with why it never reaches a place unjudged. A new one fails until
 * someone looks at it; the checks the list relies on are asserted on the functions' own text.
 */
describe("no git reaches an agent's place without its git folder judged (#537 review)", () => {
  const text = readFileSync(path.join(SRC, "git", "daemon-git.ts"), "utf8");
  /** The body of the top-level function `name`: from its line to the first `}` at column 0. */
  const body = (name: string): string => {
    const at = text.search(new RegExp(`^(export )?function ${name}\\(`, "m"));
    expect(at, name).toBeGreaterThanOrEqual(0);
    return text.slice(at, text.indexOf("\n}\n", at));
  };
  const DIRECT: Record<string, string> = {
    agentRepoGit: "after invocation (placeEnv judges a place it runs in) and refuseUnjudgedPlace (a place a transport names)",
    execGit: "after invocation",
    spawnGit: "after invocation",
    carriedSystemSettings: "the system config, read outside every project",
    readOwnerGlobal: "the owner's global config, read outside every project or in a git folder already placed",
    configFileKeys: "one config file by --file, run outside every project",
    plain: "Orchid's own repositories by flags; ownReposOnly refuses any area",
    existingTip: "the main repository; ownReposOnly refuses any area",
    unbornAt: "the options of an invocation already placed",
    hardenedTransport: "the options of an invocation already placed",
    worksInArea: "the options of an invocation already placed",
    noNestedRepos: "the options of an invocation already placed",
    helperRead: "the options of an invocation already placed",
  };

  it("only daemon-git.ts imports the process layer's git runners", () => {
    const importers = files(SRC).filter((f) => rel(f) !== "git/daemon-git.ts" && rel(f) !== "git/process.ts" && /import\s*\{[^}]*\bgitProcess(Out)?\b[^}]*\}\s*from/.test(readFileSync(f, "utf8")));
    expect(importers.map(rel)).toEqual([]);
  });

  it("starts git directly only in the listed functions", () => {
    const found = new Set<string>();
    for (const m of text.matchAll(/\b(gitProcess|gitProcessOut)\(/g)) {
      const line = text.slice(text.lastIndexOf("\n", m.index) + 1, text.indexOf("\n", m.index));
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      const before = text.slice(0, m.index);
      const fn = [...before.matchAll(/^(?:export )?function (\w+)\(/gm)].at(-1)?.[1];
      found.add(fn ?? "<top level>");
    }
    expect([...found].filter((f) => !(f in DIRECT))).toEqual([]);
  });

  it("keeps the checks the list relies on", () => {
    expect(body("agentRepoGit")).toMatch(/refuseUnjudgedPlace\(args,/);
    // Every place a transport names, and every folder a caller confines to, has its other side in the jail, or the run is refused (#537 review).
    expect(body("agentRepoGit")).toMatch(/if \(pack && places\.length\) \{\n\s*const jail = placeJail\(\);\n\s*if \(!jail\) throw/);
    expect(body("agentRepoGit")).toMatch(/pack\(confined\)/);
    expect(body("agentRepoGit")).toMatch(/for \(const k of REDIRECT_VARS\) delete env\[k\]/);
    expect(body("plain")).toMatch(/^\s*ownReposOnly\(args, cwd\);/m);
    expect(body("existingTip")).toMatch(/ownReposOnly\(/);
    expect(body("invocation")).toMatch(/placedInvocation\(/);
    expect(body("placedInvocation")).toMatch(/placeEnv\(place\)/);
    expect(body("placeEnv")).toMatch(/syncMirror\(p\)/);
    expect(body("syncMirror")).toMatch(/cloneProblem\(p\.place\)/);
    expect(body("cloneProblem")).toMatch(/return gitFolderProblem\(gitdir\)/);
    expect(body("historyCopy")).toMatch(/gitFolderProblem\(/);
    expect(body("baseEnv")).toMatch(/for \(const k of REDIRECT_VARS\) delete inherited\[k\]/);
    // Each of execGit, spawnGit and agentRepoGit goes through invocation.
    for (const f of ["execGit", "spawnGit"]) expect(body(f)).toMatch(/gitInvocation\(/);
    expect(body("gitInvocation")).toMatch(/invocation\(args, cwd, env, options, false\)/);
    expect(body("agentRepoGit")).toMatch(/invocation\(full, /);
  });
});

describe("every git with an agent's place as its work tree runs in the place jail (#537 re-review)", () => {
  it("the process layer asks the jail of every git it starts, and daemon-git.ts gives it", () => {
    expect(readFileSync(path.join(SRC, "git", "daemon-git.ts"), "utf8")).toMatch(/^setJailer\(placeJailFor\);$/m);
    expect(readFileSync(path.join(SRC, "git", "process.ts"), "utf8")).toMatch(/const jail = jailer\?\.\(args, options\.env, options\.cwd\);/);
  });

  it("a status, a diff, a snapshot and a restore of a place start git only in a jail that binds nothing of Orchid's but a scratch folder", async (ctx) => {
    if (process.platform === "win32") return ctx.skip("The recording jail is a shell script.");
    const { forceJail } = await import("../../src/authority/place-jail.js");
    const { backupNow, latestSnapshot, restoreFiles, worktreeKey } = await import("../../src/backup/index.js");
    const { rootLedger } = await import("../helpers.js");
    // A stand-in jail that records each start and runs what follows its `--`.
    const log = path.join(tempDir(), "jailed.log");
    const recorder = path.join(tempDir(), "jail.sh");
    writeFileSync(recorder, `#!/bin/sh\necho "$*" >> '${log}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
    const repo = tempRepo();
    addStreamWorktree(repo, "s1", "orchid/s1", "HEAD");
    const place = path.join(worktreesRoot(repo), "s1");
    writeFileSync(path.join(place, "work.txt"), "work\n");
    forceJail({ kind: "bwrap", program: recorder });
    try {
      const starts = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
      // The jail binds real paths (macOS's /tmp is /private/tmp): compared as such.
      const rp = (p: string) => path.join(realpathSync(path.dirname(p)), path.basename(p));
      const R = rp(repo);
      const at = rp(place);
      const orchid = path.join(R, ".orchid");
      const linked = path.join(rp(worktreesRoot(repo)), "lw");
      const home = process.env.HOME ? rp(process.env.HOME) : "";
      const xdg = process.env.XDG_CONFIG_HOME ? rp(process.env.XDG_CONFIG_HOME) : "";
      // git's own folders (Homebrew's git keeps its programs outside the system's).
      const gitAt = realpathSync(gitProgram());
      // Every folder a jail binds, and how (#537 re-review): the system's, git's, the place, the
      // project's .git, the place's own mirror, the owner's global git config, and a scratch folder
      // made for that one git. Never backup.git or any other folder of Orchid's; never the place writable.
      // The main .git is writable only to a git that writes the repository (READS_ONLY in daemon-git.ts).
      const reads = (line: string) => / (status|diff|ls-files|rev-parse|log|show|cat-file|for-each-ref|describe|merge-base|ls-tree|diff-files|diff-index) /.test(line);
      const allowed = (dir: string, how: string, line: string) =>
        ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/nix"].includes(dir) ||
        (how === "--ro-bind" && (gitAt.startsWith(dir + path.sep) || /\/(libexec|share)\/git-core$/.test(dir))) ||
        ((dir === at || dir === linked) && how === "--ro-bind") ||
        (dir === path.join(R, ".git") && (how === "--ro-bind" || !reads(line))) ||
        // A linked worktree's own admin folder only is writable; nothing else of the main .git.
        (how === "--bind" && /\/\.git\/worktrees\/[^/]+$/.test(dir) && dir.startsWith(path.join(R, ".git", "worktrees") + path.sep)) ||
        dir.startsWith(path.join(orchid, "mirrors", "worktrees-s1")) ||
        dir.startsWith(path.join(orchid, "staging", "jail-")) ||
        (how === "--ro-bind" && ((home !== "" && dir.startsWith(home + path.sep)) || (xdg !== "" && dir.startsWith(xdg + path.sep))) && /(\.gitconfig|git\/(config|ignore|attributes))$/.test(dir));
      const binds = (line: string) => [...line.matchAll(/(--ro-bind|--bind) (\S+) \S+/g)].map((m) => ({ how: m[1]!, dir: m[2]! }));
      const seen = (what: string, run: () => void, word?: RegExp, ok: (dir: string, how: string, line: string) => boolean = allowed) => {
        const before = starts().length;
        run();
        const mine = starts().slice(before);
        if (word) expect(mine.filter((l) => word.test(l)), what).not.toEqual([]);
        for (const l of mine) expect(binds(l).filter((b) => !ok(b.dir, b.how, l)), `${what}: ${l}`).toEqual([]);
        return mine;
      };
      // A restore writes the place, and nothing else: its jail (the copy on macOS) binds the place
      // writable and the folder made for that restore (the snapshot's files) read-only, the same on
      // every OS. Linux writes without a jail (writeTreeAt); the copy's jail is checked directly below.
      const system = (dir: string, how: string) => how === "--ro-bind" && (["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/nix"].includes(dir) || gitAt.startsWith(dir + path.sep) || /\/(libexec|share)\/git-core$/.test(dir));
      const restoring = (dir: string, how: string) => system(dir, how) || (dir === at && how === "--bind") || (dir.startsWith(path.join(orchid, "staging", "jail-")) && how === "--ro-bind");
      seen("status", () => execGit(["-C", place, "status", "--porcelain"], { cwd: place, encoding: "utf8" }), / status /);
      seen("diff", () => execGit(["diff", "HEAD"], { cwd: place, encoding: "utf8" }), / diff /);
      seen("snapshot", () => backupNow(rootLedger(repo), repo, place), / add -A /);
      // A linked worktree (as places were made before clones): its admin folder writable, the main .git read-only.
      git(repo, "worktree", "add", "-q", "-b", "lw", linked);
      const lw = seen("status in a linked worktree", () => execGit(["status", "--porcelain"], { cwd: linked, encoding: "utf8" }), / status /);
      expect(lw.some((l) => l.includes(`--ro-bind ${path.join(R, ".git")} `) && /--bind \S+\/\.git\/worktrees\/lw /.test(l)), lw.join("\n")).toBe(true);
      writeFileSync(path.join(place, "work.txt"), "changed\n");
      seen("snapshot of a change", () => backupNow(rootLedger(repo), repo, place), / add -A /);
      const commit = latestSnapshot(repo, worktreeKey(place))!.commit;
      // A restore writes the place without git in it: no git it starts has the place as its work tree.
      const restore = seen("restore", () => restoreFiles(rootLedger(repo), repo, commit, place), undefined, restoring);
      expect(restore.filter((l) => / checkout-index /.test(l))).toEqual([]);
      const { copyIntoPlace, dropJailScratch, jailScratch } = await import("../../src/authority/place-jail.js");
      const files = jailScratch(repo);
      writeFileSync(path.join(files, "restored.txt"), "back\n");
      try {
        seen("restore's copy into the place", () => copyIntoPlace({ kind: "bwrap", program: recorder }, files, place), / -pR /, restoring);
      } finally {
        dropJailScratch(files);
      }
      expect(readFileSync(path.join(place, "restored.txt"), "utf8")).toBe("back\n");
      // A git folder named with no work tree, run from a place: the place is its work tree, jailed (nit).
      const bare = path.join(tempDir(), "b.git");
      git(tempDir(), "init", "-q", "--bare", bare);
      expect(() => execGit(["--git-dir", bare, "status"], { cwd: place, encoding: "utf8" })).toThrow(/the place jail binds only/);
      expect(() => execGit(["--git-dir", path.join(repo, ".orchid", "backup.git"), "ls-files"], { cwd: place, encoding: "utf8" })).toThrow(/the place jail binds only/);
    } finally {
      forceJail(undefined);
    }
  });

  it("knows every jail profile Orchid builds: each call of jailWords is listed here, with what it binds", () => {
    const sites = files(SRC).flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .filter((l) => /\bjailWords\(jail/.test(l) && !/function jailWords/.test(l))
        .map((l) => `${path.relative(SRC, f).split(path.sep).join("/")}: ${l.trim().slice(0, 60)}`),
    );
    // readPlaceFiles: the place read-only, a scratch folder for the copies writable. copyIntoPlace: Orchid's restore folder read-only, the place writable.
    // jailed (the other side of a fetch from or push to a clone): the clone read-only, or writable for a push.
    // placeJailFor (every git with a place as its work tree): see the test above.
    expect(sites.sort()).toEqual([
      "authority/place-jail.ts: const words = [...jailWords(jail, { ro: [from], rw: [place] ",
      "authority/place-jail.ts: const words = [...jailWords(jail, { ro: [place], rw: [scratc",
      "git/daemon-git.ts: jail ? `${jailWords(jail.jail, jail.dirs, gitProgram(), [[\"P",
      "git/daemon-git.ts: return jailWords(jail, { ro: [...ro, ...globalConfigFiles(en",
    ].sort());
  });
});
