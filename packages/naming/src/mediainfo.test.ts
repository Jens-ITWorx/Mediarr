import { describe, expect, it } from "vitest";
import { NamingEngine } from "./engine.js";
import { formatAudioChannels, formatAudioCodec, formatVideoCodec, namingMediaInfo, qualityTitle } from "./mediainfo.js";

const sonarrEpisode =
  "{SeriesTitle} - {Episodes} - {EpisodeTitle} - {QualityTitle} {MediaInfoVideoDynamicRange} {MediaInfoSimple} {MediaInfoAudioChannels}";
const radarrMovie = "{MovieTitle} ({Year}) - {QualityTitle} {MediaInfoSimple} {MediaInfoAudioChannels}";

describe("Radarr/Sonarr MediaInfo naming", () => {
  it("reproduces real Sonarr names from donor media information", () => {
    const engine = new NamingEngine({ templates: { episodeFile: sonarrEpisode }, multiEpisodeStyle: "extend" });
    const donor = (codec: string, audio: string, channels: number, hdr: string[] = []) =>
      namingMediaInfo(JSON.stringify({ video: { codec, hdrFormats: hdr }, audio: [{ codec: audio, channels }] }));
    const name = (title: string, season: number, episodes: number[], titles: string[], quality: string, info: ReturnType<typeof donor>) =>
      engine.episode({ seriesTitle: title, seriesYear: null, season, episodes, episodeTitles: titles, kind: "standard", quality, extension: ".mkv", mediaInfo: info }).fileName;
    expect(name("The A-Team", 4, [1, 2], ["Judgment Day (1)", "Judgment Day (2)"], "Bluray-1080p", donor("AV1", "AAC", 2)))
      .toBe("The A-Team - S04E01-02 - Judgment Day - Bluray-1080p AV1 AAC 2.0.mkv");
    expect(name("Chilling Adventures of Sabrina", 2, [1], ["Chapter Twenty-One - The Hellbound Heart"], "WEBRip-2160p", donor("AV1", "EAC3", 5.1, ["HDR10"])))
      .toBe("Chilling Adventures of Sabrina - S02E01 - Chapter Twenty-One - The Hellbound Heart - WEBRip-2160p HDR AV1 EAC3 5.1.mkv");
    expect(name("Show", 1, [1], ["Pilot"], "Remux-1080p", donor("AV1", "DTS-HD MA", 5.1)))
      .toBe("Show - S01E01 - Pilot - Bluray-1080p Remux AV1 DTS-HD MA 5.1.mkv");
  });

  it("formats a Mediarr ffprobe analysis like Radarr/Sonarr and leaves missing parts out", () => {
    const engine = new NamingEngine({ templates: { movieFile: radarrMovie } });
    const probe = namingMediaInfo({
      video: { codec: "hevc", hdrFormats: [] },
      audio: [{ codec: "truehd", channels: 8, profile: "Dolby TrueHD + Dolby Atmos" }],
    });
    const movie = (quality: string, mediaInfo: typeof probe, sourceName?: string) =>
      engine.movie({ title: "The Marvels", year: 2023, quality, extension: ".mkv", mediaInfo, ...(sourceName ? { sourceName } : {}) }).fileName;
    expect(movie("Remux-2160p", probe)).toBe("The Marvels (2023) - Remux-2160p h265 TrueHD Atmos 7.1.mkv");
    expect(movie("Bluray-2160p", probe, "The.Marvels.2023.2160p.BluRay.x265-GRP.mkv")).toBe("The Marvels (2023) - Bluray-2160p x265 TrueHD Atmos 7.1.mkv");
    expect(movie("WEBDL-1080p", null)).toBe("The Marvels (2023) - WEBDL-1080p.mkv");
    expect(engine.usesMediaInfo("movie")).toBe(true);
    expect(new NamingEngine().usesMediaInfo("episode")).toBe(false);
  });

  it("maps codecs, channels and remux titles", () => {
    expect(formatVideoCodec("h264", "Show.S01E01.720p.WEB.x264-GRP")).toBe("x264");
    expect(formatVideoCodec("h264", null)).toBe("h264");
    expect(formatVideoCodec("x265", null)).toBe("x265");
    expect(formatAudioCodec("dts", "DTS-HD MA")).toBe("DTS-HD MA");
    expect(formatAudioCodec("dts", "DTS-HD MA + DTS:X")).toBe("DTS-X");
    expect(formatAudioCodec("eac3", "Dolby Digital Plus + Dolby Atmos")).toBe("EAC3 Atmos");
    expect(formatAudioCodec("pcm_s16le", null)).toBe("PCM");
    expect(formatAudioChannels(6)).toBe("5.1");
    expect(formatAudioChannels(5.1)).toBe("5.1");
    expect(formatAudioChannels(2)).toBe("2.0");
    expect(qualityTitle("Remux-1080p", "episode")).toBe("Bluray-1080p Remux");
    expect(qualityTitle("Bluray-1080p Remux", "movie")).toBe("Remux-1080p");
    expect(qualityTitle("WEBDL-1080p", "episode")).toBe("WEBDL-1080p");
    expect(namingMediaInfo("{broken")).toBeNull();
  });
});
