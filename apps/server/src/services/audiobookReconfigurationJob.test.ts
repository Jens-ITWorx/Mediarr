import { expect, it } from "vitest";
import { parseAudiobookReconfigurationJob } from "./audiobookReconfigurationJob.js";

const payload = {
  version: 1,
  purpose: "desired-reconfiguration",
  editionId: "00000000-0000-4000-8000-000000000001",
  representationId: "00000000-0000-4000-8000-000000000002",
  desiredRevision: "a".repeat(64),
  sourceRevision: "b".repeat(64),
  generationRevision: "a".repeat(64),
  bitrate: "128k",
  policyRevision: "c".repeat(64),
  readinessRevision: "d".repeat(64),
  materialRevision: "a".repeat(64),
  jobHistoryRevision: "b".repeat(64),
  libraryRoot: "/library/audio",
  desiredAssignment: {
    sequence: 1,
    assignmentSha256: "e".repeat(64),
    rootAuthoritySha256: "f".repeat(64),
  },
};

it("accepts only a closed desired-M4B job with complete bound review evidence", () => {
  expect(parseAudiobookReconfigurationJob(payload)).toEqual(payload);
  expect(Object.isFrozen(parseAudiobookReconfigurationJob(payload))).toBe(true);
  expect(Object.isFrozen(parseAudiobookReconfigurationJob(payload).desiredAssignment)).toBe(true);
});
it.each([
  { ...payload, recycleSources: true },
  { ...payload, recycleSources: false },
  { ...payload, purpose: "generated-m4b" },
  { ...payload, version: 2 },
  { ...payload, editionId: "../escape" },
  { ...payload, sourceRevision: "unknown" },
  { ...payload, policyRevision: "c".repeat(65) },
  { ...payload, libraryRoot: "relative/audio" },
  { ...payload, libraryRoot: "/audio\0escape" },
  { ...payload, libraryRoot: "/" + "x".repeat(4096) },
  { ...payload, libraryRoot: "/" + "\u00e9".repeat(2048) },
  { ...payload, desiredAssignment: { ...payload.desiredAssignment, sequence: 0 } },
  { ...payload, desiredAssignment: { ...payload.desiredAssignment, sequence: 2147483648 } },
  { ...payload, desiredAssignment: { ...payload.desiredAssignment, extra: true } },
  { ...payload, desiredAssignment: null },
  { ...payload, readinessRevision: undefined },
  { ...payload, materialRevision: undefined },
  { ...payload, jobHistoryRevision: "stale" },
])("refuses open, destructive, stale-shaped or unbounded job data %#", (input) => {
  expect(() => parseAudiobookReconfigurationJob(input)).toThrow();
});
it("never upgrades an unversioned legacy M4B task into reconfiguration authority", () => {
  expect(() =>
    parseAudiobookReconfigurationJob({
      editionId: payload.editionId,
      representationId: payload.representationId,
      recycleSources: false,
    })
  ).toThrow();
});
