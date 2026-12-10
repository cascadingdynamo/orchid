import { describe, expect, it } from "vitest";
import { holdOpen } from "../../src/daemon/keep-alive.js";

/** Timers that hold the event loop open now: unref'd ones are not listed. */
const heldTimers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

describe("the daemon's keep-alive (#515)", () => {
  it("holds the event loop open until released, then lets it go and settles", async () => {
    const before = heldTimers();
    const hold = holdOpen();
    expect(hold.held).toBe(true);
    expect(heldTimers()).toBe(before + 1);
    let settled = false;
    void hold.released.then(() => (settled = true));
    hold.release();
    await hold.released;
    expect(settled).toBe(true);
    expect(hold.held).toBe(false);
    expect(heldTimers()).toBe(before);
  });

  it("releases once: a second release changes nothing", async () => {
    const before = heldTimers();
    const hold = holdOpen();
    hold.release();
    hold.release();
    await hold.released;
    expect(heldTimers()).toBe(before);
  });
});
