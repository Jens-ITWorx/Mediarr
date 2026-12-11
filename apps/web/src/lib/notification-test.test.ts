import { describe, expect, it } from "vitest";
import { notificationPauseState, notificationTestState } from "./notification-test.js";

describe("channel test outcome (SN093)", () => {
  it("reads only an explicit ok as delivered, with the answer time", () => {
    expect(notificationTestState({ ok: true }, 1000, "ntfy")).toEqual({ kind: "delivered", at: 1000, askReceipt: false, replayedTitle: null });
    expect(notificationTestState({ ok: true }, 1000, "webpush")).toEqual({ kind: "delivered", at: 1000, askReceipt: true, replayedTitle: null });
    expect(notificationTestState({ ok: "yes" }, 1000, "ntfy")).toEqual({ kind: "failed", error: null });
    expect(notificationTestState({ ok: true }, 0, "ntfy")).toEqual({ kind: "failed", error: null });
  });
  it("keeps the service's exact error and nothing before a test ran", () => {
    expect(notificationTestState({ ok: false, error: "401 Unauthorized from ntfy.sh" }, 1000, "ntfy")).toEqual({ kind: "failed", error: "401 Unauthorized from ntfy.sh" });
    expect(notificationTestState({ ok: false, error: "  " }, 1000, "ntfy")).toEqual({ kind: "failed", error: null });
    expect(notificationTestState(undefined, 1000, "ntfy")).toBeNull();
  });
  it("ST084: names the replayed real event, or says there is none yet", () => {
    expect(notificationTestState({ ok: true, replayed: { title: "Dune imported" } }, 5, "discord")).toMatchObject({ kind: "delivered", replayedTitle: "Dune imported" });
    expect(notificationTestState({ ok: false, noRealEvent: true }, 5, "discord")).toEqual({ kind: "noRealEvent" });
  });
});

describe("ST087 target pause state", () => {
  it("is paused once the server says so", () => {
    expect(notificationPauseState({ pausedAt: "2026-11-10T10:00:00Z", consecutiveFailures: 5, pauseAfterFailures: 5 })).toEqual({ kind: "paused", since: "2026-11-10T10:00:00Z" });
  });
  it("counts the failures left before the pause", () => {
    expect(notificationPauseState({ consecutiveFailures: 3, pauseAfterFailures: 5 })).toEqual({ kind: "nearPause", failuresLeft: 2 });
    expect(notificationPauseState({ consecutiveFailures: 0, pauseAfterFailures: 5 })).toEqual({ kind: "none" });
    // an older server without the limit never pretends to know it
    expect(notificationPauseState({ consecutiveFailures: 3 })).toEqual({ kind: "none" });
  });
});
