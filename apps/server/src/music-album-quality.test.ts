import { describe, expect, it } from "vitest";
import { albumQualityFrom, measuredAudioLabel } from "./services/musicAlbumQuality.js";

const inspected = (technical: Record<string, unknown>) =>
  JSON.stringify({
    musicAudioInspection: {
      version: 1,
      observedAt: "2026-11-10T00:00:00.000Z",
      technical: { container: null, durationSeconds: 200, channels: 2, bitrate: null, sampleRate: null, bitsPerSample: null, ...technical },
      tags: { title: null, artist: null, albumArtist: null, album: null, date: null, discNumber: null, trackNumber: null, trackTotal: null },
    },
  });

describe("OM010 album quality badge", () => {
  it("labels measured lossless and lossy files", () => {
    expect(measuredAudioLabel(inspected({ codec: "flac", bitsPerSample: 24, sampleRate: 96000 }))).toBe("FLAC 24/96");
    expect(measuredAudioLabel(inspected({ codec: "flac", bitsPerSample: 16, sampleRate: 44100 }))).toBe("FLAC 16/44.1");
    expect(measuredAudioLabel(inspected({ codec: "mp3", bitrate: 320000 }))).toBe("MP3 320");
    expect(measuredAudioLabel("not json")).toBeNull();
    expect(measuredAudioLabel(null)).toBeNull();
  });
  it("uses one shared measured label, else the family, else mixed", () => {
    const flac = inspected({ codec: "flac", bitsPerSample: 24, sampleRate: 96000 });
    expect(albumQualityFrom([{ path: "/a/1.flac", mediaInfo: flac }, { path: "/a/2.FLAC", mediaInfo: flac }])).toEqual({
      label: "FLAC 24/96",
      mixed: false,
      measured: true,
    });
    expect(albumQualityFrom([{ path: "/a/1.flac", mediaInfo: flac }, { path: "/a/2.flac", mediaInfo: null }])).toEqual({
      label: "FLAC",
      mixed: false,
      measured: false,
    });
    expect(albumQualityFrom([{ path: "/a/1.flac", mediaInfo: null }, { path: "/a/2.mp3", mediaInfo: null }])).toEqual({
      label: null,
      mixed: true,
      measured: false,
    });
    expect(albumQualityFrom([])).toBeNull();
  });
});
