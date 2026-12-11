import { expect, it } from "vitest";
import {
  AudiobookDesiredAssignmentWriteSchema as schema,
  AudiobookDesiredAssignmentSnapshotSchema,
} from "./audiobook-desired-assignment.js";

const id = "00000000-0000-4000-8000-000000000001";
const assignment = { qualityProfileId: null, rootFolderId: null, audioTarget: null };
const request = { expectedRevision: "a".repeat(64), assignment };
it("accepts explicit defaults and a registered root ID with an exact audio goal", () => {
  expect(schema.parse(request)).toEqual(request);
  expect(
    schema.parse({
      ...request,
      assignment: {
        qualityProfileId: id,
        rootFolderId: id,
        audioTarget: { version: 1, tier: "lossless", codec: "flac" },
      },
    }).assignment.rootFolderId
  ).toBe(id);
});
it.each([
  {},
  { ...request, extra: true },
  { ...request, expectedRevision: 1 },
  { ...request, expectedRevision: "a".repeat(65) },
  { ...request, assignment: {} },
  ...[
    { rootFolderId: "C:/media/audio" },
    { rootFolderId: "https://host/audio" },
    { rootFolderId: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" },
    { rootFolderId: "x".repeat(10000) },
    { qualityProfileId: "profile" },
    { libraryRoot: "C:/media/audio" },
    { audioTarget: { version: 2, tier: "lossless" } },
    { audioTarget: { version: 1, tier: "lossless", codec: "aac" } },
    { audioTarget: { version: 1, tier: "lossy", codec: "x".repeat(1000) } },
    { audioTarget: { version: 1, tier: "lossless", codec: "flac", move: true } },
  ].map((value) => ({ ...request, assignment: { ...assignment, ...value } })),
])("rejects incomplete, unbounded or noncanonical requests %j", (value) => {
  expect(schema.safeParse(value).success).toBe(false);
});
it("distinguishes no-row inheritance from a persisted explicit-default row", () => {
  const legacy = {
    editionId: id,
    assignment,
    revision: request.expectedRevision,
    source: "legacy",
    sequence: 0,
    createdAt: null,
    updatedAt: null,
  };
  expect(AudiobookDesiredAssignmentSnapshotSchema.safeParse(legacy).success).toBe(true);
  expect(
    AudiobookDesiredAssignmentSnapshotSchema.safeParse({
      ...legacy,
      assignment: { ...assignment, rootFolderId: id },
    }).success
  ).toBe(false);
  expect(
    AudiobookDesiredAssignmentSnapshotSchema.safeParse({ ...legacy, source: "desired" }).success
  ).toBe(false);
});
