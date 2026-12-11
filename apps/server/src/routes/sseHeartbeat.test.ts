import { describe, expect, it } from "vitest";
import { SSE_HEARTBEAT_MS, startSseHeartbeat } from "./sseHeartbeat.js";

function fakeTimers() {
  const state = { tick: null as (() => void) | null, interval: 0, cleared: false };
  return {
    state,
    timers: {
      setInterval: (fn: () => void, ms: number) => {
        state.tick = fn;
        state.interval = ms;
        return 1;
      },
      clearInterval: () => {
        state.cleared = true;
      },
    },
    fire: () => state.tick?.(),
  };
}

describe("startSseHeartbeat (MA021)", () => {
  it("writes an SSE comment line on every interval", () => {
    const writes: string[] = [];
    const clock = fakeTimers();
    startSseHeartbeat({ write: (c) => writes.push(c), writableEnded: false }, undefined, clock.timers);
    expect(clock.state.interval).toBe(SSE_HEARTBEAT_MS);
    clock.fire();
    clock.fire();
    expect(writes).toEqual([": heartbeat\n\n", ": heartbeat\n\n"]);
  });

  it("stops writing after stop() or once the response ended", () => {
    const writes: string[] = [];
    const clock = fakeTimers();
    const target = { write: (c: string) => writes.push(c), writableEnded: false };
    const stop = startSseHeartbeat(target, 1_000, clock.timers);
    target.writableEnded = true;
    clock.fire();
    expect(writes).toEqual([]);
    target.writableEnded = false;
    stop();
    clock.fire();
    expect(writes).toEqual([]);
    expect(clock.state.cleared).toBe(true);
  });
});
