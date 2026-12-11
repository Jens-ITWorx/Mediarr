import { describe, expect, it } from "vitest";
import {
  MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE,
  MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES,
  MusicRenditionDesiredAssignmentSnapshotSchema,
  MusicRenditionDesiredAssignmentValuesSchema,
  MusicRenditionDesiredAssignmentWriteSchema,
} from "./music-rendition-desired-assignment.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const assignment = {
  profileId: id(1),
  rootFolderId: id(2),
  audioTarget: { version: 1 as const, tier: "lossless" as const, codec: "flac" },
};
const target = { albumIdentityId: id(3), editionId: id(4), representationId: id(5) };
const revision = "a".repeat(64);
const snapshot = {
  version: 1,
  target,
  assignment,
  revision,
  source: "desired" as const,
  sequence: 1,
  createdAt: "2026-10-19T12:34:56.789Z",
  updatedAt: "2026-10-19T12:34:56.789Z",
};

describe("Music rendition desired-assignment contracts", () => {
  it("accepts only explicit strict assignment values and writes", () => {
    expect(MusicRenditionDesiredAssignmentValuesSchema.parse(assignment)).toEqual(assignment);
    const write = { expectedRevision: revision, assignment };
    expect(MusicRenditionDesiredAssignmentWriteSchema.parse(write)).toEqual(write);
    for (const invalid of [
      { ...assignment, extra: true },
      { ...assignment, profileId: null },
      { ...assignment, rootFolderId: null },
      { ...assignment, audioTarget: null },
      { ...assignment, profileId: "not-a-uuid" },
      { ...assignment, audioTarget: { version: 1, tier: "lossy", codec: "flac" } },
    ])
      expect(MusicRenditionDesiredAssignmentValuesSchema.safeParse(invalid).success).toBe(false);
    expect(
      MusicRenditionDesiredAssignmentWriteSchema.safeParse({
        expectedRevision: revision,
        assignment,
        extra: true,
      }).success
    ).toBe(false);
  });

  it("accepts bounded desired and legacy snapshots with the existing Music target", () => {
    expect(MusicRenditionDesiredAssignmentSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(
      MusicRenditionDesiredAssignmentSnapshotSchema.parse({
        ...snapshot,
        source: "desired",
        sequence: MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE,
      }).sequence
    ).toBe(MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE);
    const legacy = {
      ...snapshot,
      source: "legacy",
      sequence: 0,
      createdAt: null,
      updatedAt: null,
    };
    expect(MusicRenditionDesiredAssignmentSnapshotSchema.parse(legacy)).toEqual(legacy);
    expect(MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES).toBe(256);
  });

  it.each([
    { ...snapshot, extra: true },
    { ...snapshot, target: { ...target, extra: true } },
    { ...snapshot, version: 2 },
    { ...snapshot, revision: "A".repeat(64) },
    { ...snapshot, sequence: 0 },
    { ...snapshot, sequence: MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE + 1 },
    { ...snapshot, createdAt: "2026-10-19T12:34:56Z" },
    { ...snapshot, updatedAt: "2026-10-19T12:34:56.789+00:00" },
    { ...snapshot, source: "legacy", sequence: 1 },
  ])("rejects malformed snapshot %#", (value) => {
    expect(MusicRenditionDesiredAssignmentSnapshotSchema.safeParse(value).success).toBe(false);
  });
});
