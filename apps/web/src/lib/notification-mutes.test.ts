import { describe, expect, it } from "vitest";
import { isMutableTitleRef, muteActive, mutedRefs, MUTE_CHOICES } from "./notification-mutes.js";

describe("SN089 title mutes", () => {
  it("offers a mute only for an incident about a title", () => {
    expect(isMutableTitleRef("series:abc-1")).toBe(true);
    expect(isMutableTitleRef("movie:m1")).toBe(true);
    expect(isMutableTitleRef("attention:a1")).toBe(false);
    expect(isMutableTitleRef("job:j1")).toBe(false);
    expect(isMutableTitleRef(null)).toBe(false);
    expect(isMutableTitleRef("series:")).toBe(false);
  });

  it("keeps a permanent mute active and lets a timed one lapse", () => {
    const now = Date.parse("2026-11-10T00:00:00Z");
    expect(muteActive(null, now)).toBe(true);
    expect(muteActive("2026-12-10T00:00:00Z", now)).toBe(true);
    expect(muteActive("2026-11-09T00:00:00Z", now)).toBe(false);
    expect(muteActive("garbage", now)).toBe(false);
  });

  it("collects the refs that are quiet right now", () => {
    const now = Date.parse("2026-11-10T00:00:00Z");
    const refs = mutedRefs(
      [
        { resourceRef: "series:a", mutedUntil: null },
        { resourceRef: "movie:b", mutedUntil: "2026-01-01T00:00:00Z" },
      ],
      now
    );
    expect([...refs]).toEqual(["series:a"]);
    expect(MUTE_CHOICES.map((choice) => choice.days)).toEqual([null, 30]);
  });
});
