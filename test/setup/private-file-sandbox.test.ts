import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onPath } from "../../src/authority/sandbox.js";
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
async function readAfterSave(file: string, save: () => void): Promise<string> {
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
});
