import { describe, expect, it } from "vitest";
import { creatorKindCounts, creatorKindGroup, matchesCreatorKind } from "./creator-kind-filter.js";

describe("creator kind filter", () => {
  const media = [
    { content_kind: "video", live_status: null },
    { content_kind: "short", live_status: null },
    { content_kind: "short", live_status: null },
    { content_kind: "vod", live_status: "was_live" },
    { content_kind: "livestream", live_status: "is_live" },
    { content_kind: "premiere", live_status: null },
  ];

  it("groups shorts, livestreams and everything else as videos", () => {
    expect(media.map(creatorKindGroup)).toEqual([
      "videos",
      "shorts",
      "shorts",
      "livestreams",
      "livestreams",
      "videos",
    ]);
  });

  it("counts and filters", () => {
    expect(creatorKindCounts(media)).toEqual({ all: 6, videos: 2, shorts: 2, livestreams: 2 });
    expect(media.filter((m) => matchesCreatorKind(m, "shorts"))).toHaveLength(2);
    expect(media.filter((m) => matchesCreatorKind(m, "all"))).toHaveLength(6);
  });
});
