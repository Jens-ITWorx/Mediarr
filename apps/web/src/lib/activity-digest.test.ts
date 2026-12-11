import { describe, expect, it } from "vitest";
import { AWAY_MS, bucketText, digestWindow, parseActivityDigest } from "./activity-digest.js";

const NOW = Date.parse("2026-11-10T08:00:00Z");
const valid = {
  since: "2026-11-09T08:00:00.000Z",
  until: "2026-11-10T08:00:00.000Z",
  groups: [{ bucket: "imported", count: 3, latestAt: "2026-11-10T03:00:00.000Z", types: [{ type: "import.completed", count: 3 }] }],
  attention: { opened: 1, open: 2, critical: 0 },
  truncated: false,
};

describe("activity digest (SN007 / OP024)", () => {
  it("reads a consistent digest and refuses anything else", () => {
    expect(parseActivityDigest(valid).groups[0]!.count).toBe(3);
    for (const broken of [
      null,
      { ...valid, attention: { opened: -1, open: 0, critical: 0 } },
      { ...valid, groups: [{ ...valid.groups[0], bucket: "mystery" }] },
      { ...valid, since: "yesterday" },
      { ...valid, truncated: "no" },
    ])
      expect(() => parseActivityDigest(broken)).toThrow();
    expect(bucketText(valid.groups[0] as never)).toContain("3");
  });

  it("covers the time since the last visit when the viewer was away, else the last 24 hours", () => {
    const away = new Date(NOW - AWAY_MS - 60_000).toISOString();
    expect(digestWindow(away, NOW)).toEqual({ since: away, away: true });
    const recent = new Date(NOW - 60_000).toISOString();
    expect(digestWindow(recent, NOW)).toEqual({ since: "2026-11-09T08:00:00.000Z", away: false });
    expect(digestWindow(null, NOW).away).toBe(false);
    expect(digestWindow("garbage", NOW).away).toBe(false);
    // A visit older than the server's 30-day window falls back to 24 hours rather than a clamped lie.
    expect(digestWindow(new Date(NOW - 40 * 86_400_000).toISOString(), NOW).away).toBe(false);
  });
});
