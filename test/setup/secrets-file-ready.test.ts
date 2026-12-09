import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { orchidEnvFile } from "../../src/setup/user-paths.js";
import { prepareSecretsFile } from "../../src/setup/env.js";
import { planSandbox, workerSandbox } from "../../src/supervisor/sandboxing.js";
import { stubHome, tempDir } from "../helpers.js";
import { fileIdentity } from "../../src/fs/identity.js";

/**
 * #303 review (round 3, B3's creation half): the secrets file is there before any sandbox starts.
 * For a path that is not there the sandbox makes an empty stand-in, and deletes it when its own
 * sandboxes end, while another stream's may still run; Orchid's next save would then make a new,
 * readable file. `orchid supervise` makes the file first, the one way every plan is made.
 */

const posix = process.platform !== "win32";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("prepareSecretsFile", () => {
  it("makes the default secrets file, empty and private, when it is not there", () => {
    const home = tempDir();
    const env = { HOME: home };
    const file = orchidEnvFile(env, process.platform, home);
    expect(prepareSecretsFile(env, home)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("");
    if (posix) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
  });

  it("leaves a secrets file that is there untouched", () => {
    const home = tempDir();
    const env = { HOME: home };
    const file = orchidEnvFile(env, process.platform, home);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "DISCORD_TOKEN=kept\n", { mode: 0o600 });
    const ino = fileIdentity(file);
    prepareSecretsFile(env, home);
    expect(readFileSync(file, "utf8")).toBe("DISCORD_TOKEN=kept\n");
    expect(fileIdentity(file)).toBe(ino);
  });

  it("makes ORCHID_ENV_FILE's own folder when it is Orchid's", () => {
    const home = tempDir();
    const file = path.join(tempDir(), "secrets", "orchid.env");
    expect(prepareSecretsFile({ HOME: home, ORCHID_ENV_FILE: file }, home)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("");
    if (posix) expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("makes no folder that is not Orchid's: one that would hold what agents reach", () => {
    const home = tempDir();
    const dir = path.join(tempDir(), "not-there");
    const file = path.join(dir, "orchid.env");
    expect(prepareSecretsFile({ HOME: home, ORCHID_ENV_FILE: file }, home, [path.join(dir, "project")])).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it.runIf(posix)("makes the file in a folder of the owner's without touching the folder", () => {
    const home = tempDir();
    const owners = tempDir();
    chmodSync(owners, 0o755);
    writeFileSync(path.join(owners, "notes.txt"), "mine\n");
    const file = path.join(owners, "orchid.env");
    prepareSecretsFile({ HOME: home, ORCHID_ENV_FILE: file }, home);
    expect(statSync(owners).mode & 0o777).toBe(0o755);
    expect(readdirSync(owners).sort()).toEqual(["notes.txt", "orchid.env"]);
  });
});

describe("every sandbox plan is made after the secrets file is there", () => {
  it("planSandbox makes the secrets file first, whatever mode agents run in", () => {
    const home = tempDir();
    stubHome(home);
    const file = path.join(tempDir(), "secrets", "orchid.env");
    const root = tempDir();
    planSandbox(root, DEFAULT_CONFIG, { supported: false, missing: ["bwrap"], reason: "no bwrap" }, undefined, { HOME: home, ORCHID_ENV_FILE: file });
    expect(existsSync(file)).toBe(true);
  });

  // #234's worker sessions each get a sandbox of their own; each one comes through planSandbox too.
  it("each worker's sandbox makes the secrets file first, too", () => {
    const home = tempDir();
    stubHome(home);
    const file = path.join(tempDir(), "secrets", "orchid.env");
    const root = tempDir();
    const w = tempDir();
    const session = { place: path.join(w, "place"), socket: path.join(w, "s.sock"), cache: path.join(w, "cache"), tmp: path.join(w, "tmp") };
    workerSandbox(root, DEFAULT_CONFIG, { supported: false, missing: ["bwrap"], reason: "no bwrap" }, session, undefined, { HOME: home, ORCHID_ENV_FILE: file });
    expect(existsSync(file)).toBe(true);
  });

  // One place: nothing in src/ but planSandbox asks for a plan, so no session or command gets a
  // sandbox before the secrets file is made.
  it("nothing in src/ calls sandboxPlan except planSandbox", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const callers = files("src").filter((f) => /\bsandboxPlan\s*\(/.test(readFileSync(f, "utf8").replace(/export function sandboxPlan\s*\(/, "")));
    expect(callers.map((f) => path.normalize(f))).toEqual([path.join("src", "supervisor", "sandboxing.ts")]);
    const text = readFileSync(path.join("src", "supervisor", "sandboxing.ts"), "utf8");
    expect(text.match(/\bsandboxPlan\s*\(/g)).toHaveLength(1);
    expect(text.indexOf("prepareSecretsFile(")).toBeLessThan(text.indexOf("sandboxPlan({"));
  });
});
