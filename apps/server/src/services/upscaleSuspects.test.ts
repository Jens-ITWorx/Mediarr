import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { upscaleSignals, upscaleSuspects } from "./upscaleSuspects.js";

/** FE064 — signs of an upscaled 4K file, from stored media analysis only. */
const info = (video: Record<string, unknown> | null, bitrate: number | null) =>
  JSON.stringify({ container: "matroska", durationSeconds: 7200, video, audio: [], subtitles: [], bitrate, analyzedAt: "2026-11-01T00:00:00Z" });

describe("upscaleSignals", () => {
  it("leaves genuine UHD and non-4K files alone", () => {
    expect(upscaleSignals(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: ["HDR10"], bitDepth: 10 }, 45_000_000)).verdict).toBe("none");
    expect(upscaleSignals(info({ codec: "h264", width: 1920, height: 1080, hdrFormats: [], bitDepth: 8 }, 3_000_000))).toMatchObject({ is4k: false, verdict: "none" });
    expect(upscaleSignals(null)).toMatchObject({ is4k: false });
  });

  it("calls a very low bitrate or low bitrate in 8-bit SDR likely, and a single mild sign possible", () => {
    expect(upscaleSignals(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: [], bitDepth: 8 }, 8_000_000))).toMatchObject({ verdict: "likely", signals: ["low-bitrate", "8-bit-sdr"] });
    expect(upscaleSignals(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: ["HDR10"], bitDepth: 10 }, 4_000_000))).toMatchObject({ verdict: "likely", signals: ["very-low-bitrate"] });
    expect(upscaleSignals(info({ codec: "h264", width: 3840, height: 2160, hdrFormats: ["HDR10"], bitDepth: 10 }, 15_000_000))).toMatchObject({ verdict: "possible", signals: ["low-bitrate"] });
    expect(upscaleSignals(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: [], bitDepth: 8 }, 30_000_000))).toMatchObject({ verdict: "possible", signals: ["8-bit-sdr"] });
  });

  it("says unknown when nothing about bitrate or bit depth was analysed", () => {
    expect(upscaleSignals(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: [] }, null)).verdict).toBe("unknown");
  });
});

describe("upscaleSuspects", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("lists suspicious 4K movie files with their title", async () => {
    const db = ctx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Fake UHD", year: 2020, status: "released" });
    const files = new FileAssetRepository(db);
    const fake = await files.upsertByPath({
      path: "/media/movies/fake.mkv",
      sizeBytes: 9_000_000_000,
      mediaInfo: JSON.parse(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: [], bitDepth: 8 }, 8_000_000)),
    });
    await files.upsertByPath({
      path: "/media/movies/real.mkv",
      sizeBytes: 60_000_000_000,
      mediaInfo: JSON.parse(info({ codec: "hevc", width: 3840, height: 2160, hdrFormats: ["HDR10"], bitDepth: 10 }, 60_000_000)),
    });
    const movie = await movies.get(movieId);
    await movies.attachFile(movie!.editions[0]!.id, fake.id);
    const result = await upscaleSuspects(db, false);
    expect(result.uhdFiles).toBe(2);
    expect(result.suspects).toHaveLength(1);
    expect(result.suspects[0]).toMatchObject({ title: "Fake UHD", verdict: "likely", owner: { kind: "movie", id: movieId } });
  });
});
