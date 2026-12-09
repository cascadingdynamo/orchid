import { hostname } from "node:os";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { execGit, gitInvocation } from "../../src/git/daemon-git.js";
import { judgeUrl, oneUrl } from "../../src/git/remote-url.js";
import { isGitHubHttps } from "../../src/forge/cli.js";
import { parseRemote } from "../../src/forge/remote.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * Every URL Orchid judges, raw (config, `-c`, `--null` values) or as git printed it, goes through
 * one function (PR #283 round 6; #317, classes 1 and 5). Git prints a rewritten URL raw, so an LF
 * an agent puts in a URL would split it into two harmless-looking lines: a URL with any control
 * character is refused, and a single-URL query that prints more than one line is refused too.
 */

/** A bare repository at `<place>/<dir>/r` in an agent's place, whose post-receive hook leaves a marker. */
function plantedRepo(dir: string) {
  const root = tempRepo();
  addStreamWorktree(root, "s5", "orchid/s5", "HEAD");
  const place = path.join(worktreesRoot(root), "s5");
  mkdirSync(path.join(place, dir));
  const repo = path.join(place, dir, "r");
  git(tempDir(), "init", "-q", "--bare", repo);
  const marker = path.join(tempDir(), "HOOK-RAN");
  const hook = path.join(repo, "hooks", "post-receive");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
  const refs = () => git(tempDir(), "--git-dir", repo, "for-each-ref");
  return { root, place, repo, marker, refs };
}

describe("a URL with a control character is refused wherever Orchid reads one (#317)", () => {
  // Windows allows no LF, CR or tab in a file name.
  it.skipIf(process.platform === "win32")("an LF in a rewritten URL does not split it into two paths that are skipped (the PR #283 round 6 repro)", () => {
    const { root, place, marker, refs } = plantedRepo("x\n");
    const args = ["-C", root, "-c", `url.${place}/.insteadOf=evil:`, "-c", "remote.zz.url=evil:x\n/r", "push", "-q", "zz", "HEAD:refs/heads/pwned"];
    expect(() => execGit(args, { cwd: root, stdio: "pipe" })).toThrow(/control character/);
    expect(existsSync(marker)).toBe(false);
    expect(refs()).toBe("");
  });

  it.skipIf(process.platform === "win32")("an LF in a push URL is refused the same way", () => {
    const { root, place, marker, refs } = plantedRepo("x\n");
    const args = ["-C", root, "-c", `url.${place}/.insteadOf=evil:`, "-c", "remote.zz.url=https://x.invalid/r.git", "-c", "remote.zz.pushurl=evil:x\n/r", "push", "-q", "zz", "HEAD:refs/heads/pwned"];
    expect(() => execGit(args, { cwd: root, stdio: "pipe" })).toThrow(/control character/);
    expect(existsSync(marker)).toBe(false);
    expect(refs()).toBe("");
  });

  it.skipIf(process.platform === "win32")("a CR or a tab in a URL is refused before git runs, wherever it leads", () => {
    for (const c of ["\r", "\t"]) {
      const { root, place, marker, refs } = plantedRepo(`x${c}`);
      for (const args of [
        ["-C", root, "-c", `url.${place}/.insteadOf=evil:`, "-c", `remote.zz.url=evil:x${c}/r`, "push", "-q", "zz", "HEAD:refs/heads/pwned"],
        // Leading nowhere on this machine: still refused, not passed to git.
        ["-C", root, "-c", `remote.zz.url=${path.join(tempDir(), `nothing${c}`)}`, "push", "-q", "zz", "HEAD:refs/heads/pwned"],
        ["-C", root, "push", "-q", `https://x.invalid/r${c}.git`, "HEAD:refs/heads/pwned"],
        // In a rewrite's base, which git puts in front of the rest.
        ["-C", root, "-c", `url.${place}/x${c}/.insteadOf=evil:`, "push", "-q", "evil:r", "HEAD:refs/heads/pwned"],
      ]) {
        expect(() => execGit(args, { cwd: root, stdio: "pipe" }), JSON.stringify(args)).toThrow(/control character/);
      }
      expect(existsSync(marker)).toBe(false);
      expect(refs()).toBe("");
    }
  });

  it("judges every control character, NUL and DEL included", () => {
    for (const c of ["\0", "\n", "\r", "\t", "\x1b", "\x7f"]) expect(() => judgeUrl(`/srv/x${c}y.git`), JSON.stringify(c)).toThrow(/control character/);
  });

  it("gives no GitHub login and no forge to a URL with one, though WHATWG URL would drop it", () => {
    expect(isGitHubHttps("https://github.com/o/r.git")).toBe(true);
    for (const u of ["https://git\thub.com/o/r.git", "https://git\nhub.com/o/r.git", "https://github.com/o/r\r.git"]) expect(isGitHubHttps(u), JSON.stringify(u)).toBe(false);
    expect(parseRemote("git@github.com:o/r.git")?.repo).toBe("o/r");
    expect(parseRemote("https://github.com/o\r/r.git")).toBeUndefined();
  });

  it("refuses a single-URL answer of more than one line", () => {
    expect(oneUrl("https://x.invalid/a.git\n")).toBe("https://x.invalid/a.git");
    expect(() => oneUrl("/tmp/x\n/r\n")).toThrow(/more than one line/);
    expect(() => oneUrl("/tmp/x\r\n")).toThrow(/control character/);
  });
});

describe("a URL that is not provably on another machine is hardened, never run plain (#317)", () => {
  it("judges a host that is this machine as local: its other side runs here (#341)", () => {
    const own = hostname();
    for (const u of ["localhost:/srv/r.git", "ssh://127.0.0.1/srv/r", "git://localhost/r", "ssh://git@[::1]:22/r", "[::1]:r", "https://127.1/r", "https://2130706433/r", "https://0x7f.0.0.1/r", "http://017700000001/r", "https://a.localhost/r", "ssh://[::ffff:127.0.0.1]/r", "https://0.0.0.0/r", "https://LOCALHOST./r", `ssh://${own}/r`, `${own}:r`]) expect(judgeUrl(u), u).toBe("local");
    for (const u of ["https://128.0.0.1/r", "https://localhost.example/r", "ssh://192.0.2.1/r"]) expect(judgeUrl(u), u).toBe("remote");
  });

  it("tells remote URLs from everything else", () => {
    for (const u of ["https://github.com/o/r.git", "http://h/r", "ssh://git@h:22/r", "git://h/r", "git@github.com:o/r.git", "host.example:r.git", "[2001:db8::1]:r"]) expect(judgeUrl(u), u).toBe("remote");
    for (const u of ["/srv/r.git", "./r", "r", "file:///srv/r.git", "C:/r", "C:\\r", "orchidtest::x", "ext::sh -c true", "weird://h/r", "a/b:c", ""]) expect(judgeUrl(u), u).toBe("local");
  });

  it("leaves a push to ssh or https as it is, and hardens one to a path or to a URL it cannot place", () => {
    const root = tempRepo();
    const bare = path.join(tempDir(), "up.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    const receive = (args: string[]) => gitInvocation(["-C", root, ...args], root, undefined).args.some((a) => a.startsWith("--receive-pack="));
    expect(receive(["push", "-q", "git@github.com:o/r.git", "HEAD:refs/heads/x"])).toBe(false);
    expect(receive(["push", "-q", "https://github.com/o/r.git", "HEAD:refs/heads/x"])).toBe(false);
    git(root, "remote", "add", "origin", "git@github.com:o/r.git");
    expect(receive(["push", "-q", "origin", "HEAD:refs/heads/x"])).toBe(false);
    expect(receive(["push", "-q", bare, "HEAD:refs/heads/x"])).toBe(true);
    expect(receive(["push", "-q", "orchidtest::x", "HEAD:refs/heads/x"])).toBe(true);
    // A local path really pushes, through the hardened other side.
    execGit(["-C", root, "push", "-q", bare, "HEAD:refs/heads/x"], { cwd: root, stdio: "pipe" });
    expect(git(bare, "rev-parse", "refs/heads/x")).toBe(git(root, "rev-parse", "HEAD"));
  });

  it("refuses a remote whose URLs are partly on this machine and partly not: one hardened invocation cannot serve both", () => {
    const root = tempRepo();
    const bare = path.join(tempDir(), "up.git");
    git(tempDir(), "init", "-q", "--bare", bare);
    const args = ["-C", root, "-c", `url.${bare}.insteadOf=evil:`, "-c", "remote.zz.url=evil:", "push", "-q", "zz", "HEAD:refs/heads/x"];
    expect(() => gitInvocation(args, root, undefined)).toThrow(/this machine and another/);
  });
});
