import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { forwardsStopSignals, onStopSignals, PRESS_GAP_MS } from "../../src/process/stop-signals.js";

/**
 * A stop signal can reach a process more than once (#517): in a terminal, Ctrl-C goes to the whole
 * foreground process group, so the supervise child gets it from the terminal and again from its
 * keeper. A one-shot handler (`process.once`) is gone after the first, so the second fell to Node's
 * default and killed the process in the middle of its stop. The shared helper keeps its handlers
 * installed and acts on the first signal; copies of it (within PRESS_GAP_MS) are no-ops, a later
 * press says the stop is still running, and the press after that forces the exit.
 */
function harness() {
  const proc = new EventEmitter();
  let t = 1_000_000;
  const seen: string[] = [];
  const said: string[] = [];
  const exits: number[] = [];
  const stop = onStopSignals((sig) => seen.push(sig), { proc, now: () => t, say: (s) => said.push(s), exit: (c) => exits.push(c) });
  const send = (sig: "SIGINT" | "SIGTERM", after = 0) => {
    t += after;
    proc.emit(sig, sig);
  };
  return { proc, stop, seen, said, exits, send };
}

describe("onStopSignals", () => {
  it("acts on the first stop signal; its copies are no-ops, and the handlers stay installed so none falls to the default", () => {
    const h = harness();
    h.send("SIGINT");
    h.send("SIGINT", 1);
    h.send("SIGTERM", 3);
    h.send("SIGINT", 40);
    expect(h.seen).toEqual(["SIGINT"]);
    expect(h.said).toEqual([]);
    expect(h.exits).toEqual([]);
    expect(h.proc.listenerCount("SIGINT")).toBe(1);
    expect(h.proc.listenerCount("SIGTERM")).toBe(1);
  });

  it("SIGTERM first is the one acted on", () => {
    const h = harness();
    h.send("SIGTERM");
    h.send("SIGINT", 1);
    expect(h.seen).toEqual(["SIGTERM"]);
  });

  it("a deliberate second press says the stop is still running; the third forces the exit with 130", () => {
    const h = harness();
    h.send("SIGINT");
    h.send("SIGINT", 2);
    h.send("SIGINT", PRESS_GAP_MS + 1);
    // The keeper's copy of that press, a moment later: not another press.
    h.send("SIGINT", 3);
    expect(h.said).toEqual(["Still stopping... press Ctrl+C again to force."]);
    expect(h.exits).toEqual([]);
    h.send("SIGINT", PRESS_GAP_MS + 1);
    expect(h.exits).toEqual([130]);
    expect(h.seen).toEqual(["SIGINT"]);
  });

  it("a stop begun another way (the dashboard's Stop, an update) counts as the first", () => {
    const h = harness();
    h.stop.begin();
    expect(h.stop.stopping).toBe(true);
    h.send("SIGINT", 5);
    expect(h.seen).toEqual([]);
    expect(h.said).toEqual([]);
    h.send("SIGINT", PRESS_GAP_MS + 1);
    expect(h.said).toHaveLength(1);
  });

  it("dispose takes its handlers away", () => {
    const h = harness();
    h.stop.dispose();
    expect(h.proc.listenerCount("SIGINT")).toBe(0);
    expect(h.proc.listenerCount("SIGTERM")).toBe(0);
  });
});

describe("forwardsStopSignals", () => {
  it("forwards on POSIX; never on Windows, where kill() ends the child at once and it shares the console's Ctrl+C", () => {
    expect(forwardsStopSignals("linux")).toBe(true);
    expect(forwardsStopSignals("darwin")).toBe(true);
    expect(forwardsStopSignals("win32")).toBe(false);
  });
});
