import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onPath } from "../../src/authority/sandbox.js";
import { prepareSecretsFile } from "../../src/setup/env.js";
import { writePrivateFile } from "../../src/setup/private-file.js";
import { tempDir } from "../helpers.js";

/**
 * #303 review (B3): on Linux the agents' sandbox hides a single secrets file by mounting /dev/null
 * over it. Orchid saving the file while a sandbox runs must not unhide it there: a rename onto
 * the file detaches the mount; the one writer (src/setup/private-file.ts) rewrites it in place.
 * Runs where bubblewrap can start a sandbox, and is skipped elsewhere.
 */

function bwrapMissing(): string | undefined {
  if (process.platform !== "linux") return `bubblewrap is Linux-only (this is ${process.platform})`;
  if (!onPath("bwrap")) return "bwrap is not installed";
  const probe = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "true"], { encoding: "utf8" });
  if (probe.status !== 0) return `bwrap cannot start a sandbox here: ${(probe.stderr || probe.error?.message || "").trim()}`;
  return undefined;
}

/**
 * Start a sandbox that hides `file` as the sandbox runtime does, wait until it runs, call `save`,
 * then let the sandbox read the file: what it read.
 */
async function readAfterSave(file: string, save: () => void, started: () => void = () => {}): Promise<string> {
  const go = path.join(tempDir(), "go");
  const script = `echo ready; while [ ! -e "$1" ]; do sleep 0.02; done; cat "$2"; echo; echo done`;
  const child = spawn("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--ro-bind", "/dev/null", file, "--die-with-parent", "sh", "-c", script, "sh", go, file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (out.startsWith("ready\n")) resolve();
    });
    child.once("error", reject);
    void exited.then(() => reject(new Error(`the sandbox ended early: ${err}`)));
  });
  started();
  save();
  writeFileSync(go, "");
  const code = await exited;
  expect(code, err).toBe(0);
  return out;
}

describe("saving a secrets file while a sandbox hides it (#303)", () => {
  const missing = bwrapMissing();

  it("keeps it hidden: the file is rewritten in place, not replaced", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const dir = tempDir();
    const file = path.join(dir, "orchid.env");
    writePrivateFile(file, "ORCHID_GITHUB_TOKEN=old_FAKE_for_tests_only\n", { folder: "as-is" });
    const seen = await readAfterSave(file, () => writePrivateFile(file, "ORCHID_GITHUB_TOKEN=rotated_FAKE_for_tests_only\n", { folder: "as-is" }));
    expect(seen).toContain("done");
    expect(seen).not.toContain("FAKE");
  }, 30_000);

  // The control: the old temp-and-rename write unhides it, so the test above can tell.
  it("would be unhidden by a rename onto the file", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "orchid.env");
    writePrivateFile(file, "ORCHID_GITHUB_TOKEN=old_FAKE_for_tests_only\n", { folder: "as-is" });
    const seen = await readAfterSave(file, () => {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, "ORCHID_GITHUB_TOKEN=rotated_FAKE_for_tests_only\n", { mode: 0o600 });
      renameSync(tmp, file);
    });
    expect(seen).toContain("rotated_FAKE_for_tests_only");
  }, 30_000);

  // #303 review (round 3): for a path that is not there the sandbox runtime makes an empty
  // stand-in to mount over, and deletes it when its own sandboxes end: per Claude Code process, so
  // one stream's session can delete it under another's sandbox still running. Orchid's next save
  // then made a new file that sandbox reads. supervise makes the file first (prepareSecretsFile).
  async function underStandIn(prepare: boolean): Promise<string> {
    const home = tempDir();
    const file = path.join(tempDir(), "secrets", "orchid.env");
    const env = { HOME: home, ORCHID_ENV_FILE: file };
    if (prepare) prepareSecretsFile(env, home);
    // What the sandbox runtime does at start: a stand-in only where nothing is there.
    const standIn = !existsSync(file);
    if (standIn) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    // ...and when its own sandboxes end, while this one still runs.
    const cleanup = () => {
      if (standIn) unlinkSync(file);
    };
    return readAfterSave(file, () => writePrivateFile(file, "ORCHID_GITHUB_TOKEN=created_FAKE_for_tests_only\n", { folder: "as-is" }), cleanup);
  }

  it("keeps a secrets file hidden that was not there before supervise prepared it", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const seen = await underStandIn(true);
    expect(seen).toContain("done");
    expect(seen).not.toContain("FAKE");
  }, 30_000);

  // The control: without the file made first, the stand-in's cleanup lets the save be read.
  it("would let a sandbox read it when the stand-in is cleaned up", async (ctx) => {
    if (missing) return ctx.skip(`No real sandbox run: ${missing}.`);
    const seen = await underStandIn(false);
    expect(seen).toContain("created_FAKE_for_tests_only");
  }, 30_000);
});
