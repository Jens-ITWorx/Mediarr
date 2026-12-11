import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { listTranscodeProblems, recordTranscodeObservations, transcodeBucket, transcodeCauses } from "./transcodeProblems.js";

/** FE051 — files that keep transcoding, from what the media server reported. */
describe("transcode causes", () => {
  const base = { reasons: [] as string[], video: null, audio: null, subtitlesBurnedIn: false };
  it("maps Jellyfin reason codes", () => {
    expect(transcodeCauses({ ...base, reasons: ["ContainerBitrateExceedsLimit", "AudioCodecNotSupported"] })).toEqual(["audio-codec", "bitrate"]);
    expect(transcodeCauses({ ...base, reasons: ["SubtitleCodecNotSupported"] })).toEqual(["burned-subtitle"]);
    expect(transcodeCauses({ ...base, reasons: ["ContainerNotSupported", "VideoProfileNotSupported"] })).toEqual(["container", "video-codec"]);
  });
  it("uses Plex stream decisions when there are no reasons", () => {
    expect(
      transcodeCauses({ ...base, video: { from: "hevc", to: "h264", transcoded: true }, subtitlesBurnedIn: true })
    ).toEqual(["burned-subtitle", "video-codec"]);
    expect(transcodeCauses(base)).toEqual(["unknown"]);
  });
  it("buckets per six hours", () => {
    expect(transcodeBucket(new Date("2026-11-10T05:59:00Z"))).toBe("2026-11-10T00");
    expect(transcodeBucket(new Date("2026-11-10T20:00:00Z"))).toBe("2026-11-10T18");
  });
});

describe("transcode problems in the database", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const seen = (localPath: string, title: string) => ({
    localPath,
    title,
    causes: ["video-codec" as const],
    videoFrom: "hevc",
    audioFrom: "truehd",
  });

  it("lists a file only after two windows and hides adult roots outside the scope", async () => {
    const db = ctx.handle.db;
    const day1 = new Date("2026-11-08T20:00:00Z");
    const day2 = new Date("2026-11-09T20:00:00Z");
    await recordTranscodeObservations(db, "plex", [seen("/media/movies/A/a.mkv", "A"), seen("/media/adult/x.mkv", "X")], day1);
    // the same window twice counts once
    await recordTranscodeObservations(db, "plex", [seen("/media/movies/A/a.mkv", "A")], new Date("2026-11-08T21:00:00Z"));
    let result = await listTranscodeProblems(db, { adult: false, adultRoots: ["/media/adult"], now: day2 });
    expect(result.problems).toEqual([]);
    await recordTranscodeObservations(db, "plex", [seen("/media/movies/A/a.mkv", "A"), seen("/media/adult/x.mkv", "X")], day2);
    result = await listTranscodeProblems(db, { adult: false, adultRoots: ["/media/adult"], now: day2 });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatchObject({ title: "A", times: 2, videoFrom: "hevc", owner: null });
    expect(result.problems[0]!.causes).toEqual([{ cause: "video-codec", times: 2 }]);
    expect(JSON.stringify(result)).not.toContain("/media/");
    const adult = await listTranscodeProblems(db, { adult: true, adultRoots: ["/media/adult"], now: day2 });
    expect(adult.problems).toHaveLength(2);
  });
});
