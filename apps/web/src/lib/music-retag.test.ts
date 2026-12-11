import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  musicRetagApplyBodies,
  musicRetagProvenanceLabel,
  parseMusicRetagPreview,
  toggleMusicRetagField,
  isMusicRetagResultForRequest,
} from "./music-retag.js";

const profile = {
  version: 1 as const,
  fields: ["title" as const, "album" as const],
  policy: "overwrite-managed" as const,
  artwork: "preserve" as const,
  replayGain: "preserve" as const,
};
function track(status: "ready" | "held", fileId = randomUUID()) {
  return {
    editionId: randomUUID(),
    trackId: randomUUID(),
    fileId,
    discNumber: 1,
    trackNumber: 1,
    title: "Track",
    fileName: "track.flac",
    mode: "tags" as const,
    status,
    reason: status === "ready" ? null : "Shared track mappings require review",
    expectedRevision: "a".repeat(64),
    token: status === "ready" ? "b".repeat(64) : null,
    fieldsDigest: status === "ready" ? "c".repeat(64) : null,
    fields: [],
    operation: null,
  };
}

describe("music retag client helpers", () => {
  it("submits only selected ready files bound to their reviewed token and field digest", () => {
    const ready = track("ready");
    const held = track("held");
    const preview = parseMusicRetagPreview({
      albumId: randomUUID(),
      profile,
      profileRevision: "d".repeat(64),
      tracks: [ready, held],
      truncated: false,
      originalRetained: true,
    });
    expect(musicRetagApplyBodies(preview, new Set([held.fileId]))).toEqual([]);
    expect(musicRetagApplyBodies(preview, new Set([ready.fileId, held.fileId]))).toEqual([{
      profileRevision: "d".repeat(64),
      items: [
        {
          editionId: ready.editionId,
          trackId: ready.trackId,
          fileId: ready.fileId,
          expectedRevision: "a".repeat(64),
          token: "b".repeat(64),
          fieldsDigest: "c".repeat(64),
        },
      ],
    }]);
  });
  it("splits large selections into batches of 100 instead of dropping files", () => {
    const tracks = Array.from({ length: 205 }, () => track("ready"));
    const preview = parseMusicRetagPreview({
      albumId: randomUUID(),
      profile,
      profileRevision: "d".repeat(64),
      tracks,
      truncated: false,
      originalRetained: true,
    });
    const bodies = musicRetagApplyBodies(preview, new Set(tracks.map((item) => item.fileId)));
    expect(bodies.map((body) => body.items.length)).toEqual([100, 100, 5]);
    expect(new Set(bodies.flatMap((body) => body.items.map((item) => item.fileId))).size).toBe(205);
  });
  it("rejects inconsistent ready previews and labels provenance", () => {
    expect(() =>
      parseMusicRetagPreview({
        albumId: randomUUID(),
        profile,
        profileRevision: "d".repeat(64),
        tracks: [{ ...track("ready"), token: null }],
        truncated: false,
        originalRetained: true,
      })
    ).toThrow();
    expect(
      musicRetagProvenanceLabel({
        source: "musicbrainz",
        provider: "musicbrainz",
        reference: "release:x",
        locked: false,
        fetchedAt: null,
      })
    ).toBe("MusicBrainz release:x");
    expect(
      musicRetagProvenanceLabel({ source: "manual", provider: "manual", reference: null, locked: true, fetchedAt: null })
    ).toBe("Manual edit (locked)");
  });
  it("never leaves a profile without managed fields", () => {
    expect(toggleMusicRetagField(profile, "artist").fields).toEqual(["title", "album", "artist"]);
    const single = { ...profile, fields: ["title" as const] };
    expect(toggleMusicRetagField(single, "title").fields).toEqual(["title"]);
  });
  it("binds acknowledgements to requested files and separates existing copies from new jobs", () => {
    const albumId = randomUUID(), ready = track("ready"), request = musicRetagApplyBodies({ albumId, profile, profileRevision: "d".repeat(64), tracks: [ready], truncated: false, originalRetained: true }, new Set([ready.fileId]))[0]!;
    const result = { albumId, results: [{ trackId: ready.trackId, fileId: ready.fileId, status: "reused", jobId: null, derivationId: `flac-title-${"e".repeat(64)}`, reason: "Existing corrected copy" }] };
    expect(isMusicRetagResultForRequest(result, albumId, request)).toBe(true);
    expect(isMusicRetagResultForRequest({ ...result, results: [{ ...result.results[0], status: "queued" }] }, albumId, request)).toBe(false);
    expect(isMusicRetagResultForRequest({ ...result, results: [{ ...result.results[0], fileId: randomUUID() }] }, albumId, request)).toBe(false);
  });
});
