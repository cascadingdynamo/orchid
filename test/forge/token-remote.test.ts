import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitCredentialEnv, GITHUB_TOKEN_VAR, isGitHubHttps } from "../../src/forge/cli.js";
import { tempDir } from "../helpers.js";

/** Never a real token: a temp secrets file holding this. */
const FAKE = "github_pat_FAKE_for_tests_only_0123456789";

function secrets(): NodeJS.ProcessEnv {
  const file = path.join(tempDir(), ".env");
  writeFileSync(file, `${GITHUB_TOKEN_VAR}=${FAKE}\n`);
  return { ...process.env, ORCHID_ENV_FILE: file };
}

/** The remote gitCredentialEnv asked about, and whether git got the token. */
function asked(args: string[]): { remote?: string; token: boolean } {
  let remote: string | undefined;
  const env = gitCredentialEnv(args, secrets(), (r) => {
    remote = r;
    return "https://github.com/o/r.git";
  });
  return { remote, token: env[GITHUB_TOKEN_VAR] === FAKE };
}

describe("the forge token goes only to the remote git will use (#201)", () => {
  it("reads an option's value as the option's, never as the remote", () => {
    expect(asked(["fetch", "--depth", "1", "origin"])).toEqual({ remote: "origin", token: true });
    expect(asked(["fetch", "-j", "4", "origin", "main"])).toEqual({ remote: "origin", token: true });
    expect(asked(["push", "-o", "ci.skip", "origin", "HEAD:refs/heads/x"])).toEqual({ remote: "origin", token: true });
  });

  it("gives no token when git would push to or run something other than the word judged", () => {
    for (const args of [
      ["push", "--repo=evil", "origin"],
      ["push", "--repo", "evil", "origin"],
      ["push", "--rep=evil", "origin"],
      ["push", "--receive-pack=x", "origin"],
      ["push", "--exec=x", "origin"],
      ["fetch", "--upload-pack=x", "origin"],
      ["clone", "-u", "x", "https://github.com/o/r.git"],
    ]) {
      expect(asked(args), args.join(" ")).toEqual({ remote: undefined, token: false });
    }
  });

  it("gives a clone of a GitHub URL the token", () => {
    expect(asked(["clone", "-q", "--depth", "1", "https://github.com/o/r.git", "dest"])).toEqual({ remote: "https://github.com/o/r.git", token: true });
  });
});

describe("isGitHubHttps refuses an authority other readers take as github.com (#341)", () => {
  it("only plain https://github.com", () => {
    expect(isGitHubHttps("https://github.com/o/r.git")).toBe(true);
    for (const u of ["https://github.com\\@evil.com/x", "https://github.c%6fm/x", "https://%67ithub.com/x", "https://ｇｉｔｈｕｂ.com/x", "https://github.com%2f@evil.com/x", "https://evil.com\\github.com/x"]) expect(isGitHubHttps(u), u).toBe(false);
  });
});
