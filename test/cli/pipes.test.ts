import { EventEmitter } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appendLog, CLOSED_PIPE_EXIT, endOnClosedPipe, keepRunningOnClosedPipe, runsDaemon } from "../../src/cli/pipes.js";
import { tempDir } from "../helpers.js";

function pipeError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`write ${code}`), { code });
}

describe("endQuietlyOnClosedPipe (#271)", () => {
  it("ends a command with 141, as SIGPIPE would, when either stream's reader has gone", () => {
    for (const which of [0, 1]) {
      const streams = [new EventEmitter(), new EventEmitter()];
      const exits: number[] = [];
      endOnClosedPipe(streams, (c: number) => exits.push(c));
      streams[which]!.emit("error", pipeError("EPIPE"));
      expect(exits).toEqual([CLOSED_PIPE_EXIT]);
      expect(CLOSED_PIPE_EXIT).toBe(141);
    }
  });

  it("reads a broken pipe on Windows (libuv's EOF) as a closed pipe too", () => {
    const streams = [new EventEmitter(), new EventEmitter()];
    const exits: number[] = [];
    endOnClosedPipe(streams, (c: number) => exits.push(c));
    streams[0]!.emit("error", pipeError("EOF"));
    expect(exits).toEqual([CLOSED_PIPE_EXIT]);
    const told: EventEmitter[] = [];
    keepRunningOnClosedPipe(streams, (s) => told.push(s));
    streams[1]!.emit("error", pipeError("EOF"));
    expect(told).toEqual([streams[1]]);
  });

  it("rethrows any other stream error", () => {
    const stream = new EventEmitter();
    const exits: number[] = [];
    endOnClosedPipe([stream], (c: number) => exits.push(c));
    expect(() => stream.emit("error", pipeError("EIO"))).toThrow("EIO");
    expect(exits).toEqual([]);
  });

  it("keeps the daemon running: a closed pipe is told once per stream and never exits", () => {
    const streams = [new EventEmitter(), new EventEmitter()];
    const told: EventEmitter[] = [];
    keepRunningOnClosedPipe(streams, (s) => told.push(s));
    streams[0]!.emit("error", pipeError("EPIPE"));
    streams[0]!.emit("error", pipeError("EPIPE"));
    streams[1]!.emit("error", pipeError("EPIPE"));
    expect(told).toEqual([streams[0], streams[1]]);
    expect(() => streams[1]!.emit("error", pipeError("EIO"))).toThrow("EIO");
  });

  it("knows the daemon's command line", () => {
    expect(runsDaemon(["supervise"])).toBe(true);
    expect(runsDaemon(["supervise", "--child"])).toBe(true);
    expect(runsDaemon(["--no-color", "supervise"])).toBe(true);
    expect(runsDaemon(["docs", "find", "supervise"])).toBe(false);
    expect(runsDaemon([])).toBe(false);
  });

  it("writes the daemon's log for its owner only and rotates it once it grows past the cap", () => {
    const file = path.join(tempDir(), "state", "supervise.log");
    appendLog(file, "one", 64);
    expect(readFileSync(file, "utf8")).toBe("one\n");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "x".repeat(64));
    appendLog(file, "two", 64);
    expect(readFileSync(file, "utf8")).toBe("two\n");
    expect(readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(64));
    // A folder where the log should be: nothing thrown, the daemon keeps running.
    expect(() => appendLog(path.dirname(file), "three")).not.toThrow();
  });
});
