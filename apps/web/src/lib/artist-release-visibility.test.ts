import { describe, expect, it } from "vitest";
import { artistReleaseVisibility } from "./artist-release-visibility.js";
const albums = ["followed", "ignored", "unknown", "paused", "unparsed"].map(identityId => ({ identityId }));
const monitoring = new Map([
  ["followed", { stored: true }], ["ignored", { stored: false }], ["unknown", null], ["paused", { stored: true }],
]);
describe("artist discography visibility", () => {
  it("hides only explicit unfollowed albums, retaining unknown and parent-paused wishes", () => {
    const result = artistReleaseVisibility(albums, monitoring, false);
    expect(result.visible.map(album => album.identityId)).toEqual(["followed", "unknown", "paused", "unparsed"]);
    expect(result.hiddenCount).toBe(1);
  });
  it("keeps the complete collection reachable without mutating it", () => {
    expect(artistReleaseVisibility(albums, monitoring, true).visible).toEqual(albums);
    expect(albums).toHaveLength(5);
    expect(monitoring.get("ignored")?.stored).toBe(false);
  });
  it("pins active editors so a preference change cannot unmount pending work", () => {
    expect(artistReleaseVisibility(albums, monitoring, false, new Set(["ignored"]))).toMatchObject({
      visible: albums, hiddenCount: 0, unfollowedCount: 1, keptUnfollowedCount: 1,
    });
  });
  it("keeps the existing sort order", () => {
    expect(artistReleaseVisibility([...albums].reverse(), monitoring, false).visible.map(album => album.identityId))
      .toEqual(["unparsed", "paused", "unknown", "followed"]);
  });
  it("distinguishes all-filtered from an empty artist", () => {
    expect(artistReleaseVisibility([{ identityId: "ignored" }], monitoring, false)).toMatchObject({ visible: [], hiddenCount: 1 });
    expect(artistReleaseVisibility([], monitoring, false)).toMatchObject({ visible: [], hiddenCount: 0 });
  });
});
