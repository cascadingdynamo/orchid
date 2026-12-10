import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { onStopSignals } from "../../src/cli/stop-signals.js";

/**
 * A stop signal can reach a process more than once (#517): in a terminal, Ctrl-C goes to the whole
 * foreground process group, so the supervise child gets it from the terminal and again from its
 * keeper. A one-shot handler (`process.once`) is gone after the first, so the second fell to Node's
 * default and killed the process in the middle of its stop. The shared helper keeps its handlers
 * installed and acts on the first signal only.
 */
describe("onStopSignals", () => {
  it("acts on the first stop signal and ignores the rest, staying installed so none falls to the default", () => {
    const proc = new EventEmitter();
    const seen: string[] = [];
    onStopSignals((sig) => seen.push(sig), proc);
    proc.emit("SIGINT", "SIGINT");
    proc.emit("SIGINT", "SIGINT");
    proc.emit("SIGTERM", "SIGTERM");
    proc.emit("SIGINT", "SIGINT");
    expect(seen).toEqual(["SIGINT"]);
    expect(proc.listenerCount("SIGINT")).toBe(1);
    expect(proc.listenerCount("SIGTERM")).toBe(1);
  });

  it("SIGTERM first is the one acted on", () => {
    const proc = new EventEmitter();
    const seen: string[] = [];
    onStopSignals((sig) => seen.push(sig), proc);
    proc.emit("SIGTERM", "SIGTERM");
    proc.emit("SIGINT", "SIGINT");
    expect(seen).toEqual(["SIGTERM"]);
  });

  it("a stop begun another way (the dashboard's Stop, an update) also makes later signals no-ops", () => {
    const proc = new EventEmitter();
    const seen: string[] = [];
    const stop = onStopSignals((sig) => seen.push(sig), proc);
    stop.begin();
    proc.emit("SIGINT", "SIGINT");
    expect(seen).toEqual([]);
    expect(stop.stopping).toBe(true);
  });

  it("dispose takes its handlers away", () => {
    const proc = new EventEmitter();
    const stop = onStopSignals(() => {}, proc);
    stop.dispose();
    expect(proc.listenerCount("SIGINT")).toBe(0);
    expect(proc.listenerCount("SIGTERM")).toBe(0);
  });
});
