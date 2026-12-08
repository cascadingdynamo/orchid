import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { endQuietlyOnClosedPipe } from "../../src/cli/pipes.js";

function pipeError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`write ${code}`), { code });
}

describe("endQuietlyOnClosedPipe (#271)", () => {
  it("exits with 0 when either stream's reader has gone", () => {
    for (const which of [0, 1]) {
      const streams = [new EventEmitter(), new EventEmitter()];
      const exits: number[] = [];
      endQuietlyOnClosedPipe(streams, (c) => exits.push(c));
      streams[which]!.emit("error", pipeError("EPIPE"));
      expect(exits).toEqual([0]);
    }
  });

  it("rethrows any other stream error", () => {
    const stream = new EventEmitter();
    const exits: number[] = [];
    endQuietlyOnClosedPipe([stream], (c) => exits.push(c));
    expect(() => stream.emit("error", pipeError("EIO"))).toThrow("EIO");
    expect(exits).toEqual([]);
  });
});
