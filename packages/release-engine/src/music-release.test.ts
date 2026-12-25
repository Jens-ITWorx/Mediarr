import { describe, expect, it } from "vitest";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";
import { parseRelease } from "./parser.js";
import {
  createMusicAlbumMatcher,
  musicReleaseQualityLabel,
  musicReleaseQualityRank,
  parseMusicRelease,
} from "./music-release.js";

describe("music release parsing", () => {
  it.each([
    ["Pink Floyd - The Dark Side of the Moon (1973) [FLAC]", { codec: "flac", tier: "lossless", bitDepth: null }],
    ["Pink_Floyd-The_Dark_Side_Of_The_Moon-24BIT-WEB-FLAC-2011-GROUP", { codec: "flac", tier: "lossless", bitDepth: 24 }],
    ["Pink Floyd - DSOTM (2011) [FLAC 24-96]", { codec: "flac", tier: "lossless", bitDepth: 24, sampleRateKhz: 96 }],
    ["Pink Floyd - DSOTM [ALAC]", { codec: "alac", tier: "lossless" }],
    ["Pink Floyd - DSOTM (Lossless)", { codec: null, tier: "lossless" }],
    ["Pink Floyd - DSOTM [MP3 320kbps]", { codec: "mp3", tier: "lossy", bitrate: { kind: "cbr", kbps: 320 } }],
    ["Pink Floyd - DSOTM MP3-V0", { codec: "mp3", tier: "lossy", bitrate: { kind: "vbr", preset: "V0" } }],
    ["Pink Floyd - DSOTM [V0]", { codec: "mp3", tier: "lossy", bitrate: { kind: "vbr", preset: "V0" } }],
    ["Pink Floyd - DSOTM (2011) MP3 192", { codec: "mp3", tier: "lossy", bitrate: { kind: "cbr", kbps: 192 } }],
    ["Pink Floyd - DSOTM [AAC 256]", { codec: "aac", tier: "lossy", bitrate: { kind: "cbr", kbps: 256 } }],
    ["Pink Floyd - DSOTM [M4A]", { codec: "aac", tier: "lossy" }],
    ["Pink Floyd - DSOTM [Opus]", { codec: "opus", tier: "lossy" }],
    ["Pink Floyd - DSOTM [OGG]", { codec: "vorbis", tier: "lossy" }],
    ["Pink Floyd - DSOTM (2011)", { codec: null, tier: null }],
  ])("reads %s", (title, expected) => {
    expect(parseMusicRelease(title)).toMatchObject(expected);
  });

  it("reads the track count, year and discography packs", () => {
    expect(parseMusicRelease("Artist - Album (2019) 12 Tracks [FLAC]")).toMatchObject({ trackCount: 12, year: 2019, discography: false });
    expect(parseMusicRelease("Artist - Discography 1990-2020 [MP3]").discography).toBe(true);
    expect(parseMusicRelease("Artist - Complete Albums [FLAC]").discography).toBe(true);
  });

  it("uses the indexer category only when the title states no format", () => {
    expect(parseMusicRelease("Artist-Album-WEB-2020-GRP", [3040])).toMatchObject({ tier: "lossless", claimSource: "category" });
    expect(parseMusicRelease("Artist-Album-WEB-2020-GRP", [3010])).toMatchObject({ tier: "lossy", codec: "mp3", claimSource: "category" });
    expect(parseMusicRelease("Artist-Album-WEB-2020-GRP", [3000])).toMatchObject({ tier: null, claimSource: null });
    expect(parseMusicRelease("Artist - Album [MP3 320]", [3040])).toMatchObject({ tier: "lossy", claimSource: "title" });
  });

  it("ranks the Lidarr-shaped quality ladder", () => {
    const rank = (title: string) => musicReleaseQualityRank(parseMusicRelease(title));
    expect(rank("A - B [FLAC 24bit]")).toBeGreaterThan(rank("A - B [FLAC]"));
    expect(rank("A - B [FLAC]")).toBeGreaterThan(rank("A - B [MP3 320]"));
    expect(rank("A - B [MP3 320]")).toBe(rank("A - B [MP3 V0]"));
    expect(rank("A - B [MP3 320]")).toBeGreaterThan(rank("A - B [MP3 256]"));
    expect(rank("A - B [MP3 256]")).toBeGreaterThan(rank("A - B [MP3 192]"));
    expect(rank("A - B [MP3 192]")).toBeGreaterThan(rank("A - B [MP3 128kbps]"));
    expect(rank("A - B")).toBe(0);
    expect(musicReleaseQualityLabel(parseMusicRelease("A - B [MP3 V0]"))).toBe("MP3 V0");
  });
});

const group = (title: string, overrides: Partial<ReleaseGroup["sources"][number]> = {}): ReleaseGroup => ({
  key: title,
  title,
  sizeBytes: 300 * 1024 ** 2,
  infohash: null,
  bestSeeders: 20,
  sources: [
    {
      indexerId: "idx",
      indexerName: "Idx",
      protocol: "torrent",
      title,
      guid: title,
      downloadUrl: "https://idx.example/x.torrent",
      magnetUrl: null,
      infohash: null,
      sizeBytes: 300 * 1024 ** 2,
      publishDate: new Date(Date.now() - 86_400_000).toISOString(),
      seeders: 20,
      leechers: 1,
      categories: [3000],
      flags: [],
      ...overrides,
    },
  ],
});
const POLICY: DecisionPolicy = {
  profileId: "default", allowedQualities: [], cutoff: "WEBDL-1080p", upgradesAllowed: true,
  minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, sizeLimits: {}, minimumSeeders: 1,
  delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null }, formats: [],
};
const TARGET: DecisionTarget = { resourceRef: "album:x", domain: "music", title: "The Dark Side of the Moon" };
const evaluate = (titles: (string | ReleaseGroup)[], input: Partial<Parameters<typeof createMusicAlbumMatcher>[0]> = {}) =>
  new DecisionEngine(null as never).evaluate(
    titles.map((t) => (typeof t === "string" ? group(t) : t)),
    TARGET,
    POLICY,
    createMusicAlbumMatcher({ artist: "Pink Floyd", album: "The Dark Side of the Moon", year: 1973, trackCount: 10, minFormatTier: "lossy", ...input })
  );

describe("music album matcher", () => {
  it("requires both the artist and the album as whole phrases", () => {
    const [ok, wrongArtist, wrongAlbum, pack] = evaluate([
      "Pink Floyd - The Dark Side of the Moon (1973) [FLAC]",
      "Roger Waters - The Dark Side of the Moon Redux (2023) [FLAC]",
      "Pink Floyd - Wish You Were Here (1975) [FLAC]",
      "Pink Floyd - Discography 1967-2014 [FLAC]",
    ]);
    expect(ok!.rejections).toEqual([]);
    expect(wrongArtist!.rejections).toContain('artist "Pink Floyd" is not in the release title');
    expect(wrongAlbum!.rejections).toContain('album "The Dark Side of the Moon" is not in the release title');
    expect(pack!.rejections).toContain("release is a discography pack, not this album");
  });

  it("matches scene-style dotted and underscored titles and a missing leading 'The'", () => {
    const [scene, noThe] = new DecisionEngine(null as never).evaluate(
      [group("The_Beatles-Abbey_Road-REMASTERED-WEB-FLAC-2019-GRP"), group("Beatles - Abbey Road [MP3 320]")],
      { ...TARGET, title: "Abbey Road" },
      POLICY,
      createMusicAlbumMatcher({ artist: "The Beatles", album: "Abbey Road", minFormatTier: "lossy" })
    );
    expect(scene!.rejections).toEqual([]);
    expect(noThe!.rejections).toEqual([]);
  });

  it("needs a self-titled album name twice", () => {
    const [once, twice] = new DecisionEngine(null as never).evaluate(
      [group("Weezer - Pinkerton [FLAC]"), group("Weezer - Weezer (1994) [FLAC]")],
      { ...TARGET, title: "Weezer" },
      POLICY,
      createMusicAlbumMatcher({ artist: "Weezer", album: "Weezer", minFormatTier: "lossy" })
    );
    expect(once!.rejections).toContain('album "Weezer" is not in the release title');
    expect(twice!.rejections).toEqual([]);
  });

  it("refuses a release that states fewer tracks than the edition holds", () => {
    const [short, full] = evaluate([
      "Pink Floyd - The Dark Side of the Moon 7 Tracks [FLAC]",
      "Pink Floyd - The Dark Side of the Moon 10 Tracks [FLAC]",
    ]);
    expect(short!.rejections).toContain("release states 7 tracks; the album has 10");
    expect(full!.rejections).toEqual([]);
  });

  it("applies the lossless floor and an exact rendition codec", () => {
    const [flac, mp3, unknown] = evaluate(
      [
        "Pink Floyd - The Dark Side of the Moon [FLAC]",
        "Pink Floyd - The Dark Side of the Moon [MP3 320]",
        "Pink Floyd - The Dark Side of the Moon (2011)",
      ],
      { minFormatTier: "lossless" }
    );
    expect(flac!.accepted).toBe(true);
    expect(mp3!.rejections).toContain("Release is lossy; the music quality policy requires lossless");
    expect(unknown!.rejections).toContain("Music format claim is unknown; the title and category state no codec");
    const [alac, flacExact] = evaluate(
      ["Pink Floyd - The Dark Side of the Moon [ALAC]", "Pink Floyd - The Dark Side of the Moon [FLAC]"],
      { minFormatTier: "lossless", renditionTarget: { version: 1, tier: "lossless", codec: "flac" } }
    );
    expect(alac!.rejections).toContain("Release codec alac does not match the music rendition target flac");
    expect(flacExact!.accepted).toBe(true);
    const [lossless] = evaluate(["Pink Floyd - The Dark Side of the Moon [FLAC]"], {
      renditionTarget: { version: 1, tier: "lossy", codec: "mp3" },
    });
    expect(lossless!.rejections).toContain("Release is lossless; the music rendition target is lossy");
  });

  it("ranks FLAC above MP3 and uses the lossless category claim", () => {
    const candidates = evaluate([
      "Pink Floyd - The Dark Side of the Moon [MP3 320]",
      "Pink Floyd - The Dark Side of the Moon [FLAC]",
      group("Pink_Floyd-The_Dark_Side_Of_The_Moon-WEB-2011-GRP", { categories: [3040] }),
    ]);
    expect(candidates.every((c) => c.accepted)).toBe(true);
    const [mp3, flac, category] = candidates;
    expect(flac!.scoreTuple[0]!).toBeGreaterThan(mp3!.scoreTuple[0]!);
    expect(category!.scoreTuple[0]).toBe(flac!.scoreTuple[0]);
    expect(category!.evidence).toMatchObject({ musicQuality: { claimSource: "category", tier: "lossless" } });
  });

  it("is a non-video matcher, so the video parser's quality never gates music", () => {
    const matcher = createMusicAlbumMatcher({ artist: "A", album: "B", minFormatTier: "lossy" });
    expect(matcher.nonVideo).toBe(true);
    expect(matcher.matchIdentity(parseRelease("A - B [MP3]"), "A - B [MP3]", TARGET).ok).toBe(true);
  });
});
