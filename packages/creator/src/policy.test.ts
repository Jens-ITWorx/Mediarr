import { describe, expect, it } from "vitest";
import {
  actionForSource,
  passesCreatorFilter,
  resolveEffectivePolicy,
  type CreatorSourcePolicy,
  type MediaLike,
  type SourceMembershipPolicy,
} from "./policy.js";

const video: MediaLike = {
  title: "My Homelab Tour",
  description: "a long video about homelab",
  durationSeconds: 1200,
  publishedAt: "2024-03-01T00:00:00Z",
  contentKind: "video",
};
const short: MediaLike = {
  title: "quick tip",
  description: "",
  durationSeconds: 45,
  publishedAt: "2024-03-02T00:00:00Z",
  contentKind: "short",
};
const live: MediaLike = {
  title: "Live stream",
  description: "",
  durationSeconds: null,
  publishedAt: "2024-03-03T00:00:00Z",
  contentKind: "livestream",
  liveStatus: "is_live",
};

describe("actionForSource — future mode + content-kind rules + filters", () => {
  it("per-kind rules: videos auto, shorts ignore, livestreams review", () => {
    const policy: CreatorSourcePolicy = {
      futureMode: "auto",
      initialHistory: { kind: "future-only" },
      contentKinds: { short: "ignore", livestream: "review" },
    };
    expect(actionForSource(policy, video).action).toBe("auto-acquire");
    expect(actionForSource(policy, short).action).toBe("ignore");
    expect(actionForSource(policy, live).action).toBe("review");
  });

  it("auto-filtered downgrades a filtered-out item to discover (persisted, not re-hunted)", () => {
    const policy: CreatorSourcePolicy = {
      futureMode: "auto-filtered",
      initialHistory: { kind: "future-only" },
      filter: { minDurationSeconds: 720, titleExcludes: ["podcast"] },
    };
    expect(actionForSource(policy, video).action).toBe("auto-acquire"); // 1200s, no "podcast"
    expect(actionForSource(policy, { ...video, durationSeconds: 100 }).action).toBe("discover"); // too short
    expect(actionForSource(policy, { ...video, title: "Weekly Podcast" }).action).toBe("discover"); // excluded title
  });
});

describe("passesCreatorFilter", () => {
  it("explicit strict filters reject unavailable metadata and excluded content types", () => {
    expect(
      passesCreatorFilter(
        { ...video, publishedAt: null },
        { sinceDate: "2026-01-01", requireKnownMetadata: true }
      )
    ).toEqual({ ok: false, reason: "publish date unavailable for filter" });
    expect(
      passesCreatorFilter(
        { ...video, durationSeconds: null },
        { minDurationSeconds: 60, requireKnownMetadata: true }
      ).ok
    ).toBe(false);
    expect(passesCreatorFilter(short, { typeExcludes: ["short"] }).ok).toBe(false);
  });
  it("does not silently guess unavailable properties — only applies present conditions", () => {
    expect(
      passesCreatorFilter({ ...video, durationSeconds: null }, { minDurationSeconds: 600 }).ok
    ).toBe(true); // duration unknown → not excluded
    expect(passesCreatorFilter(short, { contentKinds: ["video"] }).ok).toBe(false);
    expect(passesCreatorFilter(live, { excludeLive: true }).ok).toBe(false);
  });
});

describe("resolveEffectivePolicy — OVERLAPPING sources, deterministic, explained (critical)", () => {
  it("a playlist auto-acquire wins over a channel review-only for the SAME media", () => {
    const memberships: SourceMembershipPolicy[] = [
      {
        sourceId: "chan",
        sourceKind: "channel",
        label: "Creator X",
        policy: { futureMode: "review", initialHistory: { kind: "future-only" } },
      },
      {
        sourceId: "pl-homelab",
        sourceKind: "playlist",
        label: "Homelab",
        policy: { futureMode: "auto", initialHistory: { kind: "future-only" } },
      },
      {
        sourceId: "pl-fav",
        sourceKind: "playlist",
        label: "Favorites",
        policy: { futureMode: "discover", initialHistory: { kind: "future-only" } },
      },
    ];
    const eff = resolveEffectivePolicy(video, memberships);
    expect(eff.action).toBe("auto-acquire");
    expect(eff.decidedBySourceId).toBe("pl-homelab");
    // the inspector can explain each source's contribution
    expect(eff.explanation.find((e) => e.sourceId === "chan")?.action).toBe("review");
    expect(eff.explanation.find((e) => e.sourceId === "pl-homelab")?.action).toBe("auto-acquire");
    expect(eff.explanation).toHaveLength(3);
  });

  it("is deterministic (not last-source-wins) and stable regardless of membership order", () => {
    const a: SourceMembershipPolicy = {
      sourceId: "s-a",
      sourceKind: "channel",
      policy: { futureMode: "review", initialHistory: { kind: "future-only" } },
    };
    const b: SourceMembershipPolicy = {
      sourceId: "s-b",
      sourceKind: "playlist",
      policy: { futureMode: "review", initialHistory: { kind: "future-only" } },
    };
    // same action (review) → tie broken by source kind (playlist > channel), deterministically
    expect(resolveEffectivePolicy(video, [a, b]).decidedBySourceId).toBe("s-b");
    expect(resolveEffectivePolicy(video, [b, a]).decidedBySourceId).toBe("s-b");
  });
});
