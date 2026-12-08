import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { CLOSED_PIPE_EXIT, endOnClosedPipe, keepRunningOnClosedPipe, runsDaemon } from "../../src/cli/pipes.js";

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
});
