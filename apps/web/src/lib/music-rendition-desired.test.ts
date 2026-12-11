import { describe, expect, it } from "vitest";
import {
  MUSIC_DESIRED_AUDIO_GOALS,
  musicDesiredAudioGoalKey,
  musicRenditionDesiredAcquireBody,
  musicRenditionDesiredAcquirePath,
  musicRenditionDesiredAcquisitionReviewPath,
  musicRenditionDesiredSettingsPath,
  musicRenditionDesiredSettingsWriteBody,
  parseMusicRenditionDesiredAcquisitionAck,
  parseMusicRenditionDesiredAcquisitionReview,
  parseMusicRenditionDesiredSettingsReview,
  parseMusicRenditionDesiredSnapshot,
} from "./music-rendition-desired.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const editionId = "22222222-2222-4222-8222-222222222222";
const representationId = "33333333-3333-4333-8333-333333333333";
const actorUserId = "44444444-4444-4444-8444-444444444444";
const rootId = "55555555-5555-4555-8555-555555555555";
const profileId = "66666666-6666-4666-8666-666666666666";
const trackId = "77777777-7777-4777-8777-777777777777";
const target = { albumIdentityId: albumId, editionId, representationId };
const context = { albumId, editionId, representationId, actorUserId };
const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const quality = {
  requireComplete: { value: true, source: "entity" },
  minFormatTier: { value: "lossless", source: "library" },
};
const assignment = { profileId, rootFolderId: rootId, audioTarget: flac };
const snapshot = {
  version: 1,
  target,
  assignment,
  revision: "a".repeat(64),
  source: "legacy",
  sequence: 0,
  createdAt: null,
  updatedAt: null,
};
const settings = () => ({
  version: 1,
  actorUserId,
  target,
  snapshot,
  assignment,
  profile: { id: profileId, label: "Profile" },
  root: { id: rootId, label: "Desired" },
  quality,
  profileOptions: [{ id: profileId, label: "Profile" }],
  profileOptionsTruncated: false,
  rootOptions: [{ id: rootId, label: "Desired" }],
  rootOptionsTruncated: false,
  editable: true,
  reason: null,
  candidateRevision: "c".repeat(64),
  reviewToken: "b".repeat(64),
});
const acquisition = () => ({
  version: 1,
  actorUserId,
  target,
  track: { id: trackId, discNumber: 1, trackNumber: 1, title: "First" },
  preparedRevision: "a".repeat(64),
  desiredRevision: "d".repeat(64),
  root: { id: rootId, label: "Desired" },
  audioGoal: flac,
  quality,
  tracks: { total: 2, unmapped: 2 },
  activeJobId: null,
  access: { canAcquire: true, reason: null },
  reviewToken: "b".repeat(64),
});

describe("desired Music settings and acquisition boundary", () => {
  it("builds bounded paths with the audio goal as JSON", () => {
    expect(musicRenditionDesiredSettingsPath(albumId, representationId, editionId)).toBe(
      `/music/albums/${albumId}/representations/${representationId}/desired-settings?editionId=${editionId}`
    );
    const path = musicRenditionDesiredSettingsPath(albumId, representationId, editionId, {
      rootFolderId: rootId,
      audioTarget: flac,
    });
    expect(new URL(`http://x${path}`).searchParams.get("audioTarget")).toBe(JSON.stringify(flac));
    expect(
      musicRenditionDesiredAcquisitionReviewPath(albumId, representationId, editionId)
    ).toContain("/desired-acquisition-review?editionId=");
    expect(musicRenditionDesiredAcquirePath(albumId, representationId)).toMatch(/desired-acquire$/);
    expect(() => musicRenditionDesiredAcquirePath("../x", representationId)).toThrow();
  });

  it("offers only contract-valid, distinct audio goals", () => {
    const keys = MUSIC_DESIRED_AUDIO_GOALS.map((goal) => musicDesiredAudioGoalKey(goal.value));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("lossless:flac");
  });

  it("accepts only the current actor and exact target", () => {
    expect(parseMusicRenditionDesiredSettingsReview(settings(), context).editable).toBe(true);
    expect(() =>
      parseMusicRenditionDesiredSettingsReview(settings(), {
        ...context,
        actorUserId: rootId,
      })
    ).toThrow();
    expect(() =>
      parseMusicRenditionDesiredAcquisitionReview(
        { ...acquisition(), target: { ...target, editionId: rootId } },
        context
      )
    ).toThrow();
  });

  it("writes exactly the reviewed settings fields", () => {
    expect(
      musicRenditionDesiredSettingsWriteBody(
        parseMusicRenditionDesiredSettingsReview(settings(), context)
      )
    ).toEqual({
      version: 1,
      editionId,
      assignment,
      expectedRevision: "a".repeat(64),
      expectedCandidateRevision: "c".repeat(64),
      reviewToken: "b".repeat(64),
    });
  });

  it("accepts only a saved desired snapshot for this target", () => {
    const saved = {
      ...snapshot,
      source: "desired",
      sequence: 1,
      createdAt: "2026-10-22T10:00:00.000Z",
      updatedAt: "2026-10-22T10:00:00.000Z",
    };
    expect(parseMusicRenditionDesiredSnapshot(saved, context).source).toBe("desired");
    expect(() => parseMusicRenditionDesiredSnapshot(snapshot, context)).toThrow();
  });

  it("confirms only an acquirable reviewed track and verifies the acknowledgement", () => {
    const review = parseMusicRenditionDesiredAcquisitionReview(acquisition(), context);
    expect(musicRenditionDesiredAcquireBody(review)).toEqual({
      version: 1,
      editionId,
      trackId,
      expectedPreparedRevision: "a".repeat(64),
      expectedDesiredRevision: "d".repeat(64),
      reviewToken: "b".repeat(64),
    });
    const held = parseMusicRenditionDesiredAcquisitionReview(
      {
        ...acquisition(),
        desiredRevision: null,
        access: { canAcquire: false, reason: "Save desired Music settings first" },
      },
      context
    );
    expect(() => musicRenditionDesiredAcquireBody(held)).toThrow();
    const ack = { version: 1, target, trackId, jobId: rootId, disposition: "queued" };
    expect(parseMusicRenditionDesiredAcquisitionAck(ack, review).jobId).toBe(rootId);
    expect(() =>
      parseMusicRenditionDesiredAcquisitionAck({ ...ack, trackId: rootId }, review)
    ).toThrow();
  });
});
