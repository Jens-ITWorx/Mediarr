import { describe, expect, it } from "vitest";
import {
  musicTitleCopyPreviewSchema,
  musicTitleCopyApplySchema,
  musicTitleCopyRecoverySchema,
} from "./music-title-copy.js";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ready = {
  albumId: uuid(1),
  editionId: uuid(2),
  trackId: uuid(3),
  fileId: uuid(4),
  status: "ready",
  reason: null,
  expectedRevision: "a".repeat(64),
  token: "b".repeat(64),
  derivationId: `flac-title-${"b".repeat(64)}`,
  originalFileName: "original.flac",
  proposedFileName: "corrected.flac",
  currentTitle: "Embedded",
  proposedTitle: "Catalog",
  sizeBytes: 1234,
  additionalBytes: 1234,
  originalRetained: true,
  audio: { sampleRate: 96000, channels: 2, bitsPerSample: 24 },
};
describe("Music title-copy review contract", () => {
  it("permits unknown MP3 bit depth only for explicit four-tag MP3 review", () => {
    const mp3 = {
      ...ready,
      mode: "mp3-tags",
      originalFileName: "original.mp3",
      proposedFileName: "corrected.mp3",
      audio: { ...ready.audio, bitsPerSample: null },
      tags: {
        current: { title: "Embedded", album: "Old", discNumber: 1, trackNumber: 1 },
        proposed: { title: "Catalog", album: "New", discNumber: 2, trackNumber: 2 },
      },
    };
    expect(musicTitleCopyPreviewSchema.safeParse(mp3).success).toBe(true);
    for (const patch of [
      { mode: undefined },
      { mode: "tags" },
      { originalFileName: "original.flac" },
      { tags: undefined },
    ])
      expect(musicTitleCopyPreviewSchema.safeParse({ ...mp3, ...patch }).success).toBe(false);
    expect(
      musicTitleCopyApplySchema.safeParse({
        expectedRevision: ready.expectedRevision,
        token: ready.token,
        mode: "mp3-tags",
      }).success
    ).toBe(true);
  });
  it("requires exact review fields without any filesystem authority", () => {
    expect(musicTitleCopyPreviewSchema.parse(ready)).toEqual(ready);
    expect(
      musicTitleCopyPreviewSchema.safeParse({ ...ready, sourcePath: "/private/audio.flac" }).success
    ).toBe(false);
    expect(
      musicTitleCopyApplySchema.safeParse({
        expectedRevision: ready.expectedRevision,
        token: ready.token,
        targetPath: "/foreign.flac",
      }).success
    ).toBe(false);
    expect(
      musicTitleCopyRecoverySchema.safeParse({
        derivationId: ready.derivationId,
        replayNative: true,
      }).success
    ).toBe(false);
  });
  it.each([
    { token: null },
    { derivationId: `flac-title-${"c".repeat(64)}` },
    { additionalBytes: 0 },
    { originalRetained: false },
    { proposedTitle: "" },
    { audio: null },
    { reason: "Held" },
    { sizeBytes: null },
    { proposedFileName: null },
    { proposedFileName: "../copy.flac" },
    { audio: { sampleRate: 96000, channels: 2, bitsPerSample: 0 } },
  ])("refuses incomplete or contradictory ready review %j", (patch) => {
    expect(musicTitleCopyPreviewSchema.safeParse({ ...ready, ...patch }).success).toBe(false);
  });
  it("held evidence cannot issue an Apply token", () => {
    const held = {
      ...ready,
      status: "held",
      reason: "Native tools unavailable",
      token: null,
      derivationId: null,
    };
    expect(musicTitleCopyPreviewSchema.safeParse(held).success).toBe(true);
    expect(musicTitleCopyPreviewSchema.safeParse({ ...held, token: ready.token }).success).toBe(
      false
    );
    expect(musicTitleCopyPreviewSchema.safeParse({ ...held, reason: null }).success).toBe(false);
  });
});
