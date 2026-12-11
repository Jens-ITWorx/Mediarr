import { expect, it } from "vitest";
import { readCreatorFollowReview, creatorFollowReviewCurrent, isCreatorFollowSaved } from "./creator-follow.js";

const profileId = "9bd9f710-05f9-43b6-bc69-a8163356eac8";
const selection = { identity: { provider: "tmdb" as const, personId: "42", role: "actor" as const, domain: "movie" as const }, representationProfileId: null };
const now = Date.parse("2026-11-16T12:00:00Z");
const fixture = () => ({ selection: { ...selection, representationProfileId: profileId }, name: "Reviewed person", profiles: [{ id: profileId, name: "Current native setup" }], roots: [{ id: "movie-root", label: "Movies" }], author: null, heldReason: null, sourceId: null, enabled: false, expectedRevision: "a".repeat(64), reviewToken: "b".repeat(64), expiresAt: new Date(now + 15 * 60_000).toISOString(), limitations: ["new-announcements-only", "existing-monitoring-preserved", "unknown-announcements-held", "no-private-domain-activation", "native-availability-and-acquisition-gates"] });

it("accepts only a current exact maker/role/domain/default review and expires its private ticket", () => {
  const review = readCreatorFollowReview(fixture())!;
  expect(review).not.toBeNull();
  expect(creatorFollowReviewCurrent(review, selection, now)).toBe(true);
  expect(creatorFollowReviewCurrent(review, { ...selection, identity: { ...selection.identity, personId: "43" } }, now)).toBe(false);
  expect(creatorFollowReviewCurrent(review, { ...selection, identity: { ...selection.identity, role: "director" } }, now)).toBe(false);
  expect(creatorFollowReviewCurrent(review, selection, now + 15 * 60_000)).toBe(false);
  expect(creatorFollowReviewCurrent({ ...review, expiresAt: new Date(now + 16 * 60_000).toISOString() }, selection, now)).toBe(false);
  expect(readCreatorFollowReview({ ...fixture(), heldReason: "silently-enable-author" })).toBeNull();
});

it("requires a truthful future-only acknowledgement and keeps a held author review explicit", () => {
  expect(readCreatorFollowReview({ ...fixture(), heldReason: "author-monitoring-off" })?.heldReason).toBe("author-monitoring-off");
  const ack = { sourceId: profileId, enabled: true, monitoringScope: "future-announcements", existingTitlesChanged: false };
  expect(isCreatorFollowSaved(ack)).toBe(true);
  expect(isCreatorFollowSaved({ ...ack, existingTitlesChanged: true })).toBe(false);
  expect(isCreatorFollowSaved({ ...ack, monitoringScope: "all-titles" })).toBe(false);
});
