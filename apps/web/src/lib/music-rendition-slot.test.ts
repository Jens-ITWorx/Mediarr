import { describe, expect, it } from "vitest";
import {
  describeSlotGoal,
  musicRenditionSlotPath,
  parseMusicRenditionSlot,
  replaceBody,
  replaceableTracks,
  upgradeTracks,
} from "./music-rendition-slot.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const representationId = "22222222-2222-4222-8222-222222222222";
const editionId = "33333333-3333-4333-8333-333333333333";
const t1 = "44444444-4444-4444-8444-444444444444";
const t2 = "55555555-5555-4555-8555-555555555555";
const f1 = "66666666-6666-4666-8666-666666666666";
const f2 = "77777777-7777-4777-8777-777777777777";
const fixture = () => ({
  version: 1,
  albumId,
  editionId,
  representationId,
  slotKey: "hires",
  slotLabel: "Hi-res",
  audioTarget: { version: 1, tier: "lossless", codec: "flac" },
  upgradeCutoff: { minBitsPerSample: 24 },
  summary: { tracks: 2, registered: 2, unmapped: 0, meets: 1, upgradeWanted: 1, offTarget: 0, unknown: 0 },
  slotStatus: "upgrade_wanted",
  access: { canManage: true, reason: null },
  tracks: [
    {
      trackId: t1,
      disc: 1,
      number: 1,
      title: "One",
      state: "registered",
      file: {
        id: f1,
        fileName: "01.flac",
        sizeBytes: 10,
        revision: "a".repeat(64),
        blocked: null,
        technical: { codec: "flac", bitrate: null, sampleRate: 44100, bitsPerSample: 16 },
      },
      quality: { status: "upgrade_wanted", reasons: ["16-bit, below the 24-bit cutoff."] },
    },
    {
      trackId: t2,
      disc: 1,
      number: 2,
      title: "Two",
      state: "registered",
      file: {
        id: f2,
        fileName: "02.flac",
        sizeBytes: 10,
        revision: null,
        blocked: "Another track, slot or library item also uses this file.",
        technical: null,
      },
      quality: { status: "unknown", reasons: ["Analyze the audio to evaluate quality."] },
    },
  ],
});

describe("rendition slot quality boundary (ledger #279)", () => {
  it("binds the path and the parsed review to the exact album and slot", () => {
    expect(musicRenditionSlotPath(albumId, representationId)).toBe(
      `/music/albums/${albumId}/representations/${representationId}/slot`
    );
    expect(() => musicRenditionSlotPath("x", representationId)).toThrow();
    const review = parseMusicRenditionSlot(fixture(), albumId, representationId);
    expect(describeSlotGoal(review)).toBe("Lossless · FLAC · ≥ 24-bit");
    expect(() => parseMusicRenditionSlot(fixture(), albumId, f1)).toThrow();
    expect(() => parseMusicRenditionSlot({ ...fixture(), version: 2 }, albumId, representationId)).toThrow();
  });

  it("only offers files with a current revision and builds exact reviewed bodies", () => {
    const review = parseMusicRenditionSlot(fixture(), albumId, representationId);
    expect(replaceableTracks(review).map((track) => track.trackId)).toEqual([t1]);
    expect(upgradeTracks(review).map((track) => track.trackId)).toEqual([t1]);
    expect(replaceBody(review, [t1], "upgrade")).toEqual({
      purpose: "upgrade",
      files: [{ trackId: t1, fileId: f1, expectedRevision: "a".repeat(64) }],
    });
    // a blocked (shared) file is never sent, even when the selection names it
    expect(() => replaceBody(review, [t2], "replace")).toThrow(/selection changed/);
  });
});
