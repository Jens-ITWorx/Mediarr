import { describe, expect, it, vi } from "vitest";
import { probeMusicAudio } from "./music-audio-inspection.js";

const fixture = (changes: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: {
      format_name: "flac",
      duration: "75.5",
      bit_rate: "800000",
      tags: { TITLE: "Track", TRACKNUMBER: "2/9" },
    },
    streams: [
      {
        codec_type: "audio",
        codec_name: "flac",
        channels: 2,
        sample_rate: "96000",
        bits_per_raw_sample: "24",
      },
    ],
    ...changes,
  });

describe("bounded Music audio inspection", () => {
  it("does not mistake unrelated multiline lyrics for an invalid inspected title", async () => {
    const raw = fixture({
      format: {
        format_name: "flac",
        tags: { TITLE: "Track", LYRICS: "A lyric line\n".repeat(500) },
      },
    });
    await expect(probeMusicAudio("synthetic.flac", async () => raw)).resolves.toMatchObject({
      technical: { codec: "flac" },
    });
  });
  it("retains high-resolution technical facts and one raw answer for the existing tag parser", async () => {
    const raw = fixture();
    const runner = vi.fn(async () => raw);
    const result = await probeMusicAudio("synthetic.flac", runner);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      raw,
      formatTags: { TITLE: "Track", TRACKNUMBER: "2/9" },
      streamTags: {},
      technical: {
        container: "flac",
        codec: "flac",
        durationSeconds: 75.5,
        bitrate: 800000,
        channels: 2,
        sampleRate: 96000,
        bitsPerSample: 24,
      },
    });
  });
  it("preserves absent facts as unknown rather than inventing sample rates or bit depth", async () => {
    const result = await probeMusicAudio("synthetic.mp3", async () =>
      fixture({
        format: { format_name: "mp3" },
        streams: [{ codec_type: "audio", codec_name: "mp3" }],
      })
    );
    expect(result.technical).toEqual({
      container: "mp3",
      codec: "mp3",
      durationSeconds: null,
      bitrate: null,
      channels: null,
      sampleRate: null,
      bitsPerSample: null,
    });
  });
  it("allows an attached cover but refuses a video or ambiguous audio selection", async () => {
    const audio = { codec_type: "audio", codec_name: "flac" };
    await expect(
      probeMusicAudio("synthetic.flac", async () =>
        fixture({
          streams: [
            audio,
            { codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
          ],
        })
      )
    ).resolves.toBeDefined();
    for (const streams of [
      [],
      [audio, audio],
      [audio, { codec_type: "video", codec_name: "h264" }],
    ])
      await expect(
        probeMusicAudio("synthetic.flac", async () => fixture({ streams }))
      ).rejects.toThrow();
  });
  it.each([
    ["oversized raw", " ".repeat(1_048_577)],
    ["invalid JSON", "not-json"],
    [
      "too many streams",
      fixture({
        streams: Array.from({ length: 65 }, () => ({ codec_type: "audio", codec_name: "flac" })),
      }),
    ],
    [
      "invalid numeric",
      fixture({ streams: [{ codec_type: "audio", codec_name: "flac", sample_rate: "Infinity" }] }),
    ],
    ["oversized tag", fixture({ format: { tags: { title: "a".repeat(1001) } } })],
    [
      "too many tags",
      fixture({
        format: {
          tags: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`tag${i}`, "v"])),
        },
      }),
    ],
    ["control tag", fixture({ format: { tags: { title: "unsafe\u0000title" } } })],
  ])("refuses %s without publishing partial evidence", async (_label, raw) => {
    await expect(probeMusicAudio("synthetic.flac", async () => raw)).rejects.toThrow();
  });
  it("does not launch a cancelled probe and rejects cancellation after an injected answer", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const unused = vi.fn(async () => fixture());
    await expect(probeMusicAudio("synthetic.flac", unused, aborted.signal)).rejects.toThrow();
    expect(unused).not.toHaveBeenCalled();
    const late = new AbortController();
    await expect(
      probeMusicAudio(
        "synthetic.flac",
        async () => {
          late.abort();
          return fixture();
        },
        late.signal
      )
    ).rejects.toThrow();
  });
});
