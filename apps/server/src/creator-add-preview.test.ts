import { describe, expect, it } from "vitest";
import { creatorPreviewLocator, monthlyEstimate } from "./services/creatorAddPreview.js";

describe("OM118 creator add preview", () => {
  it("uses the same listing locator a subscription would", () => {
    expect(creatorPreviewLocator("@somecreator")).toBe("https://www.youtube.com/@somecreator");
    expect(creatorPreviewLocator("https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv")).toBe(
      "https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv"
    );
    expect(creatorPreviewLocator("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(creatorPreviewLocator("not a url at all")).toBeNull();
  });

  it("estimates monthly space only from measured rate, upload rate and length", () => {
    const now = Date.parse("2026-11-10T00:00:00.000Z");
    const items = Array.from({ length: 10 }, (_, i) => ({
      title: `v${i}`,
      publishedAt: new Date(now - i * 3 * 86_400_000).toISOString(),
      durationSeconds: 600,
    }));
    const estimate = monthlyEstimate(items, { bytesPerSecond: 1_000_000, basisVideos: 12 }, now);
    // 10 videos over 27 days → about 11.3 per month, 600 s each at 1 MB/s
    expect(estimate.videosPerMonth).toBeCloseTo(11.3, 1);
    expect(estimate.averageSeconds).toBe(600);
    expect(estimate.bytesPerMonth).toBe(Math.round((10 / 27) * 30.44 * 600 * 1_000_000));
    expect(estimate.basisVideos).toBe(12);
  });

  it("gives no estimate without a measured rate, dates or lengths", () => {
    const now = Date.parse("2026-11-10T00:00:00.000Z");
    const items = [
      { title: "a", publishedAt: null, durationSeconds: null },
      { title: "b", publishedAt: "2026-11-01T00:00:00.000Z", durationSeconds: 100 },
    ];
    expect(monthlyEstimate(items, { bytesPerSecond: 1, basisVideos: 5 }, now)).toMatchObject({ videosPerMonth: null, bytesPerMonth: null, averageSeconds: 100 });
    const dated = [
      { title: "a", publishedAt: "2026-11-09T00:00:00.000Z", durationSeconds: 100 },
      { title: "b", publishedAt: "2026-11-08T00:00:00.000Z", durationSeconds: 100 },
    ];
    expect(monthlyEstimate(dated, { bytesPerSecond: null, basisVideos: 1 }, now).bytesPerMonth).toBeNull();
    // a short burst counts over at least a week
    expect(monthlyEstimate(dated, { bytesPerSecond: 1, basisVideos: 3 }, now).videosPerMonth).toBeCloseTo((2 / 7) * 30.44, 1);
  });
});
