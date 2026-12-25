import { describe, expect, it } from "vitest";
import { compatFileDto } from "./compatFileDto.js";

describe("compatFileDto", () => {
  it("projects the recorded quality and probe the way Radarr/Sonarr clients read them", () => {
    const dto = compatFileDto(7, {
      path: "/media/movies/Dune (2021)/Dune (2021).mkv",
      size_bytes: 1234,
      import_quality: "Bluray-2160p",
      created_at: "2026-12-01T10:00:00.000Z",
      media_info: JSON.stringify({
        durationSeconds: 3725,
        video: { codec: "AV1", width: 3840, height: 1600, hdrFormats: ["PQ"], bitDepth: 10 },
        audio: [{ codec: "DTS-HD MA", channels: 7.1 }],
      }),
    });
    expect(dto).toEqual({
      id: 7,
      path: "/media/movies/Dune (2021)/Dune (2021).mkv",
      relativePath: "Dune (2021).mkv",
      size: 1234,
      dateAdded: "2026-12-01T10:00:00.000Z",
      quality: { quality: { name: "Bluray-2160p", resolution: 2160 } },
      mediaInfo: {
        videoCodec: "AV1", videoBitDepth: 10, resolution: "3840x1600", videoDynamicRangeType: "PQ",
        audioCodec: "DTS-HD MA", audioChannels: 7.1, runTime: "01:02:05",
      },
    });
  });

  it("leaves unknown facts out instead of inventing them", () => {
    const dto = compatFileDto(3, { path: "C:\\tv\\Show\\S01E01.mkv", size_bytes: null, import_quality: null, created_at: "x", media_info: "{bad" });
    expect(dto).toEqual({ id: 3, path: "C:\\tv\\Show\\S01E01.mkv", relativePath: "S01E01.mkv", size: 0, dateAdded: "x" });
  });

  it("derives the resolution from the probed height when no quality was recorded", () => {
    const dto = compatFileDto(1, { path: "/a.mkv", size_bytes: "10", import_quality: null, created_at: "x",
      media_info: JSON.stringify({ video: { codec: "h264", width: 1920, height: 800 } }) });
    expect(dto.quality).toEqual({ quality: { name: "1080p", resolution: 1080 } });
  });
});
