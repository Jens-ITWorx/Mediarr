import { describe, expect, it } from "vitest";
import { extensionMatchesTruth, probeAudiobookFile } from "./probe.js";

const probe = async (tags: Record<string, string>) =>
  probeAudiobookFile("fixture.flac", async () =>
    JSON.stringify({
      streams: [{ codec_type: "audio", codec_name: "flac" }],
      format: { format_name: "flac", tags },
    })
  );

describe("all-stream Audiobook Media Truth", () => {
  const observed = (codecs: (string | null)[], format = "mov,mp4,m4a") =>
    probeAudiobookFile("fixture.m4b", async () =>
      JSON.stringify({
        streams: codecs.map((codec, index) => ({
          index,
          codec_type: "audio",
          ...(codec === null ? {} : { codec_name: codec }),
          channels: index + 1,
          bit_rate: String(64000 * (index + 1)),
          duration: "60",
          tags: { language: index === 0 ? "eng" : "nld" },
        })),
        format: { format_name: format, duration: "60", bit_rate: "192000" },
      })
    );

  it("retains every audio stream's own evidence without borrowing container bitrate", async () => {
    const result = await observed(["aac", "alac"]);
    expect(result.audioStreams).toEqual([
      {
        index: 0,
        codec: "aac",
        container: "mp4-aac",
        channels: 1,
        language: "eng",
        bitrate: 64000,
        durationSeconds: 60,
      },
      {
        index: 1,
        codec: "alac",
        container: "alac",
        channels: 2,
        language: "nld",
        bitrate: 128000,
        durationSeconds: 60,
      },
    ]);
    expect(result.codec).toBe("aac");
    expect(result.bitrate).toBe(192000);
    expect(extensionMatchesTruth(".m4b", result)).toBe(true);
  });

  it.each(["mp3", "flac", "unknown", null])("refuses an incompatible sibling %s", async (codec) => {
    expect(extensionMatchesTruth(".m4b", await observed(["aac", codec]))).toBe(false);
  });

  it("does not infer a missing codec from an MP3 container", async () => {
    const result = await observed([null], "mp3");
    expect(result.audioStreams[0]!.container).toBe("unknown");
    expect(extensionMatchesTruth(".mp3", result)).toBe(false);
  });

  it("does not replace a measured codec with a contradictory container name", async () => {
    expect(extensionMatchesTruth(".mp3", await observed(["aac"], "mp3"))).toBe(false);
  });

  it("does not infer an MP4 container from an ALAC codec alone", async () => {
    const result = await observed(["alac"], "matroska,webm");
    expect(result.formatName).toBe("matroska,webm");
    expect(extensionMatchesTruth(".m4b", result)).toBe(false);
  });

  it("does not invent per-stream measurements from container facts", async () => {
    const result = await probeAudiobookFile("fixture.mp3", async () =>
      JSON.stringify({
        streams: [
          {
            codec_type: "audio",
            codec_name: "mp3",
            channels: -1,
            duration: "NaN",
            bit_rate: "Infinity",
          },
        ],
        format: { format_name: "mp3", duration: "60", bit_rate: "128000" },
      })
    );
    expect(result.audioStreams).toEqual([
      {
        index: null,
        codec: "mp3",
        container: "mpeg-audio",
        channels: null,
        language: null,
        bitrate: null,
        durationSeconds: null,
      },
    ]);
    expect(result.durationSeconds).toBe(60);
  });

  it.each(["-1", "NaN", "Infinity", "0"])(
    "preserves explicitly invalid aggregate duration %s instead of erasing it",
    async (duration) => {
      for (const streamDuration of [undefined, "60"]) {
        const result = await probeAudiobookFile("fixture.mp3", async () =>
          JSON.stringify({
            streams: [{ codec_type: "audio", codec_name: "mp3", duration: streamDuration }],
            format: { format_name: "mp3", duration },
          })
        );
        expect(result.durationSeconds).toBe(Number(duration));
      }
    }
  );

  it("refuses oversized probe output before decoding it", async () => {
    await expect(
      probeAudiobookFile("fixture.mp3", async () => " ".repeat(1_048_577))
    ).rejects.toThrow(/bound/);
  });

  it("refuses missing audio for a claimed extension", async () => {
    expect(extensionMatchesTruth(".m4b", await observed([]))).toBe(false);
  });

  it("bounds the full stream list before mapping observations", async () => {
    await expect(observed(Array.from({ length: 257 }, () => "aac"))).rejects.toThrow(/stream/i);
  });

  it("rejects malformed stream entries rather than ignoring them", async () => {
    await expect(
      probeAudiobookFile("fixture.m4b", async () => JSON.stringify({ streams: [null] }))
    ).rejects.toThrow(/stream/i);
  });
});

describe("audio tag aliases", () => {
  it("treats the unsigned unknown total sentinel as unknown without hiding real multipart counts", async () => {
    const result = await probeAudiobookFile("Shallow River.mp3", async () =>
      JSON.stringify({
        streams: [{ codec_type: "audio", codec_name: "mp3" }],
        format: {
          format_name: "mp3",
          duration: "46962",
          tags: { title: "Shallow River", artist: "Author", track: "1", tracktotal: "4294967295" },
        },
      })
    );
    expect(result).toMatchObject({ durationSeconds: 46962, tags: { track: 1, trackTotal: null } });
    expect((await probe({ track: "1/4294967295" })).tags.trackTotal).toBeNull();
    expect((await probe({ track: "1/12" })).tags.trackTotal).toBe(12);
    expect((await probe({ track: "1", tracktotal: "429" })).tags.trackTotal).toBe(429);
  });
  it.each([
    { ALBUMARTIST: "Album Artist", TRACKNUMBER: "3", TOTALTRACKS: "12" },
    { "Album Artist": "Album Artist", Track_Number: "3", TrackTotal: "12" },
    { album_artist: "Album Artist", track: "3/12" },
  ])("recognizes standard case-insensitive FLAC aliases %j", async (tags) => {
    expect((await probe(tags)).tags).toMatchObject({
      author: "Album Artist",
      albumArtist: "Album Artist",
      track: 3,
      trackTotal: 12,
    });
  });

  it("prioritizes track artist independently of tag order and keeps narrator separate", async () => {
    const entries: [string, string][] = [
      ["ALBUMARTIST", "Album Artist"],
      ["AUTHOR", "Writer"],
      ["ARTIST", "Track Artist"],
      ["NARRATOR", "Voice"],
      ["TRACKNUMBER", "5"],
      ["TRACK", "2/9"],
    ];
    const forward = (await probe(Object.fromEntries(entries))).tags;
    const reverse = (await probe(Object.fromEntries([...entries].reverse()))).tags;
    expect(forward).toEqual(reverse);
    expect(forward).toMatchObject({
      author: "Track Artist",
      albumArtist: "Album Artist",
      narrator: "Voice",
      track: 2,
      trackTotal: 9,
    });
    expect((await probe({ NARRATOR: "Voice", COMPOSER: "Composer" })).tags).toMatchObject({
      author: null,
      albumArtist: null,
      narrator: "Composer",
    });
  });
});
