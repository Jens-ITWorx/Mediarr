import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { flacTagCopyReviewSchema, flacTitleCopyReviewSchema } from "@mediarr/storage";
import * as contracts from "./musicTitleCopyContracts.js";

const tags = { title: "Reviewed title", album: "Reviewed album", discNumber: 1, trackNumber: 2 };
const header = {
  derivationId: `flac-title-${"a".repeat(64)}`,
  originalFileId: randomUUID(),
  originalSha256: "b".repeat(64),
  derivedSha256: "c".repeat(64),
  originalRetained: true,
  observedAt: "2026-10-19T09:00:00.000Z",
};
const origin = {
  receiptChain: {
    version: 2,
    importPlanId: "synthetic-import",
    importDigest: "d".repeat(64),
    predecessorPlanId: null,
    predecessorDigest: null,
    chainDigest: "e".repeat(64),
  },
  sourceReceipt: {
    type: "file",
    deviceId: "1",
    inode: "10",
    sizeBytes: 4096,
    sha256: header.originalSha256,
    linkCount: 1,
  },
};
const title = { version: 1, ...header, title: tags.title, tool: "metaflac 1.4.2" };
const flac = { version: 1, ...header, ...tags, mode: "tags", tool: "metaflac 1.4.2" };
const mp3 = { ...flac, mode: "mp3-tags", tool: "jamp3 0.6.1" };
const rendition = {
  ...flac,
  version: 2,
  kind: "music-rendition",
  representationId: randomUUID(),
  origin,
};
const renditionMp3 = { ...rendition, mode: "mp3-tags", tool: "jamp3 0.6.1" };

describe("stored Music title-copy metadata contract", () => {
  it.each([
    ["V1 title only", title],
    ["V1 FLAC tags", flac],
    ["V1 MP3 tags", mp3],
    ["V2 FLAC tags", rendition],
    ["V2 MP3 tags", renditionMp3],
  ])("preserves the exact existing %s producer shape", (_label, metadata) => {
    expect(contracts.musicTitleCopyMetadataSchema.parse(metadata)).toEqual(metadata);
  });

  it.each([
    ["wrong version", { ...rendition, version: 3 }],
    ["foreign kind", { ...rendition, kind: "book" }],
    ["missing representation", { ...rendition, representationId: undefined }],
    ["invalid representation", { ...rendition, representationId: "foreign" }],
    ["missing origin", { ...rendition, origin: undefined }],
    [
      "legacy origin",
      { ...rendition, origin: { ...origin, receiptChain: { ...origin.receiptChain, version: 1 } } },
    ],
    ["unknown origin field", { ...rendition, origin: { ...origin, authority: true } }],
    [
      "invalid origin receipt",
      {
        ...rendition,
        origin: { ...origin, sourceReceipt: { ...origin.sourceReceipt, linkCount: 2 } },
      },
    ],
    [
      "unpaired origin predecessor",
      {
        ...rendition,
        origin: {
          ...origin,
          receiptChain: { ...origin.receiptChain, predecessorPlanId: "rename" },
        },
      },
    ],
    ["MP3 mode with FLAC tool", { ...rendition, mode: "mp3-tags" }],
    ["FLAC mode with MP3 tool", { ...rendition, tool: "jamp3 0.6.1" }],
    ["title only with MP3 tool", { ...title, tool: "jamp3 0.6.1" }],
    ["unknown tool version", { ...rendition, tool: "metaflac 1.5.0" }],
    ["unknown field", { ...rendition, canSave: true }],
    ["legacy with rendition origin", { ...flac, origin }],
    ["retained false", { ...rendition, originalRetained: false }],
    ["retained missing", { ...rendition, originalRetained: undefined }],
    ["bad derivation id", { ...rendition, derivationId: randomUUID() }],
    ["bad original id", { ...rendition, originalFileId: "original" }],
    ["bad original hash", { ...rendition, originalSha256: "b".repeat(63) }],
    ["bad derived hash", { ...rendition, derivedSha256: "G".repeat(64) }],
    ["invalid observed timestamp", { ...rendition, observedAt: "yesterday" }],
    [
      "oversized observed timestamp",
      { ...rendition, observedAt: `2026-10-19T09:00:00.${"0".repeat(100)}Z` },
    ],
    ["missing V2 mode", { ...rendition, mode: undefined }],
    ["unsupported mode", { ...rendition, mode: "transcode" }],
  ])("rejects %s", (_label, metadata) => {
    expect(contracts.musicTitleCopyMetadataSchema.safeParse(metadata).success).toBe(false);
  });

  it.each(["album", "discNumber", "trackNumber"] as const)(
    "requires reviewed %s for both versions in either tagged mode",
    (field) => {
      for (const metadata of [flac, mp3, rendition, renditionMp3])
        expect(
          contracts.musicTitleCopyMetadataSchema.safeParse({ ...metadata, [field]: undefined })
            .success
        ).toBe(false);
    }
  );

  it.each([
    { ...tags, title: "" },
    { ...tags, album: "a".repeat(1001) },
    { ...tags, discNumber: 0 },
    { ...tags, trackNumber: 10001 },
    { ...tags, title: "bad\u0000tag" },
  ])("reuses canonical full-tag validation: %j", (invalid) => {
    expect(flacTagCopyReviewSchema.shape.tags.safeParse(invalid).success).toBe(false);
    expect(
      contracts.musicTitleCopyMetadataSchema.safeParse({ ...rendition, ...invalid }).success
    ).toBe(false);
  });

  it("preserves legacy title-only validation and the canonical tag limits", () => {
    const legacyTitle = "\u0000legacy";
    expect(flacTitleCopyReviewSchema.shape.title.safeParse(legacyTitle).success).toBe(true);
    expect(
      contracts.musicTitleCopyMetadataSchema.safeParse({ ...title, title: legacyTitle }).success
    ).toBe(true);
    const maximumTags = {
      title: "t".repeat(1000),
      album: "a".repeat(1000),
      discNumber: 1000,
      trackNumber: 10000,
    };
    expect(
      contracts.musicTitleCopyMetadataSchema.safeParse({ ...rendition, ...maximumTags }).success
    ).toBe(true);
  });
});
