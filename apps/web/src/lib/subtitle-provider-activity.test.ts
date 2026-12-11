import { describe, expect, it } from "vitest";
import { subtitleProviderActivityLine } from "./subtitle-provider-activity.js";

const now = Date.parse("2026-11-09T12:00:00.000Z");

describe("ST073 subtitle provider activity line", () => {
  it("shows nothing when the server did not send activity", () => {
    expect(subtitleProviderActivityLine(undefined, now)).toBeNull();
  });

  it("names the last delivery and the deliveries of the last day", () => {
    const line = subtitleProviderActivityLine(
      { lastSuccessAt: "2026-11-09T10:00:00.000Z", downloadsLast24h: 12 },
      now
    );
    expect(line?.never).toBe(false);
    expect(line?.text).toContain("12");
    expect(line?.title).toBeTruthy();
  });

  it("says a provider never delivered instead of looking healthy", () => {
    const line = subtitleProviderActivityLine({ lastSuccessAt: null, downloadsLast24h: 0 }, now);
    expect(line?.never).toBe(true);
    expect(line?.title).toBeUndefined();
    expect(subtitleProviderActivityLine({ lastSuccessAt: "garbage", downloadsLast24h: 3 }, now)?.never).toBe(true);
  });

  it("never shows a negative or non-numeric count", () => {
    const line = subtitleProviderActivityLine({ lastSuccessAt: null, downloadsLast24h: Number.NaN }, now);
    expect(line?.text).toContain("0");
  });
});
