import { describe, expect, it } from "vitest";
import { holdCountdown, readHeldAcquisitions } from "./held-grabs.js";

describe("ST041 hold countdown", () => {
  const now = Date.parse("2026-11-10T12:00:00.000Z");
  it("rounds up to whole minutes and splits hours", () => {
    expect(holdCountdown("2026-11-10T12:47:00.000Z", now)).toEqual({
      state: "waiting",
      minutes: 47,
      hours: 0,
      remainderMinutes: 47,
    });
    expect(holdCountdown("2026-11-10T12:00:10.000Z", now)).toMatchObject({ minutes: 1 });
    expect(holdCountdown("2026-11-10T14:05:00.000Z", now)).toMatchObject({ hours: 2, remainderMinutes: 5 });
  });
  it("reports a passed deadline as due and a broken one as unknown", () => {
    expect(holdCountdown("2026-11-10T11:00:00.000Z", now)).toEqual({ state: "due" });
    expect(holdCountdown("not a date", now)).toEqual({ state: "unknown" });
  });
  it("keeps only well-formed rows", () => {
    expect(readHeldAcquisitions(undefined)).toEqual([]);
    const row = {
      id: "a",
      resourceRef: "movie:1",
      label: "Film",
      href: null,
      slotKey: null,
      nextAt: "2026-11-10T12:47:00.000Z",
      createdAt: "2026-11-10T11:00:00.000Z",
      kind: "delay",
      holdEndedAt: null,
      canGrabNow: true,
    };
    expect(readHeldAcquisitions([row, { id: 1 }, null])).toEqual([row]);
  });
});
