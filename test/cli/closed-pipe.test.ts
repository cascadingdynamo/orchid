import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { orchidSourceArgs } from "../helpers.js";

/**
 * `orchid docs check | head -1` used to die with an unhandled EPIPE stack trace once `head` closed
 * the pipe (#271). The reader here closes its end before orchid writes anything, so every write
 * hits a closed pipe, the same as a reader that has already gone away.
 */
function runWithClosedPipe(which: "stdout" | "stderr", ...argv: string[]): Promise<{ code: number | null; other: string }> {
  const [node, args] = orchidSourceArgs(...argv);
  const child = spawn(node, args, { stdio: ["ignore", "pipe", "pipe"] });
  const closed = which === "stdout" ? child.stdout : child.stderr;
  const kept = which === "stdout" ? child.stderr : child.stdout;
  closed.destroy();
  let other = "";
  kept.setEncoding("utf8");
  kept.on("data", (d: string) => (other += d));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, other })));
}

describe("orchid with an output pipe that closes early", () => {
  it("exits quietly when stdout closes", async () => {
    const r = await runWithClosedPipe("stdout", "--help");
    expect(r.other).not.toContain("EPIPE");
    expect(r.other).toBe("");
    expect(r.code).toBe(0);
  }, 30_000);

  it("exits quietly when stderr closes", async () => {
    const r = await runWithClosedPipe("stderr", "no-such-command");
    expect(r.other).not.toContain("EPIPE");
    expect(r.code).not.toBeNull();
  }, 30_000);
});
