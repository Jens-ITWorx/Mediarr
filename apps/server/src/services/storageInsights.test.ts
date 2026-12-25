import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import {
  lastMonths,
  qualityBuckets,
  rankUnwatched,
  storageInsights,
  summarizeHardlinks,
  yieldShare,
} from "./storageInsights.js";

/** FE006 / FE052 / FE059 / FE060 / FE118 — read-only storage insights. */
describe("storage insight helpers", () => {
  it("ranks never-watched titles first, then partial, then unknown; watched titles never appear", () => {
    const rows = rankUnwatched([
      { id: "a", watch: "unknown" as const, bytes: 900 },
      { id: "b", watch: "unwatched" as const, bytes: 10 },
      { id: "c", watch: "watched" as const, bytes: 5000 },
      { id: "d", watch: "partial" as const, bytes: 100 },
      { id: "e", watch: "unwatched" as const, bytes: 50 },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["e", "b", "d", "a"]);
  });

  it("reports no yield when no media server knows the files", () => {
    expect(yieldShare({ files: 4, playedFiles: 0, unknownBytes: 40, bytes: 40 })).toBeNull();
    expect(yieldShare({ files: 4, playedFiles: 1, unknownBytes: 10, bytes: 40 })).toBe(0.25);
    expect(yieldShare({ files: 0, playedFiles: 0, unknownBytes: 0, bytes: 0 })).toBeNull();
  });

  it("lists the last twelve months oldest first across a year boundary", () => {
    const months = lastMonths(new Date("2026-02-15T00:00:00Z"));
    expect(months).toHaveLength(12);
    expect(months[0]).toBe("2025-03");
    expect(months[11]).toBe("2026-02");
  });

  it("buckets analysed files and keeps unanalysed files unknown", () => {
    expect(
      qualityBuckets(
        JSON.stringify({
          video: { codec: "hevc", width: 3840, height: 2160, hdrFormats: ["Dolby Vision"] },
          audio: [{ codec: "truehd", channels: 8 }],
        })
      )
    ).toEqual({ resolution: "2160p", hdr: "dv", codec: "hevc", audio: "lossless" });
    expect(
      qualityBuckets(JSON.stringify({ video: { codec: "h264", width: 1920, height: 800, hdrFormats: [] }, audio: [{ codec: "aac", channels: 2 }] }))
    ).toEqual({ resolution: "1080p", hdr: "sdr", codec: "h264", audio: "stereo" });
    expect(qualityBuckets(null)).toEqual({ resolution: "unknown", hdr: "unknown", codec: "unknown", audio: "unknown" });
    expect(qualityBuckets("not json").resolution).toBe("unknown");
  });

  it("counts hardlink savings once per inode and finds same-device copies", () => {
    const summary = summarizeHardlinks([
      { path: "/m/a.mkv", size: 100, device: "1", inode: "10", links: 2, quickHash: "h1" },
      { path: "/m/a-copy.mkv", size: 100, device: "1", inode: "11", links: 1, quickHash: "h1" },
      { path: "/m/a-link.mkv", size: 100, device: "1", inode: "10", links: 2, quickHash: "h1" },
      { path: "/other/a.mkv", size: 100, device: "2", inode: "10", links: 1, quickHash: "h1" },
      { path: "/m/unknown.mkv", size: 5, device: null, inode: null, links: null, quickHash: null },
    ]);
    expect(summary.linkedFiles).toBe(1);
    expect(summary.savedBytes).toBe(100);
    expect(summary.copies).toEqual([{ paths: ["/m/a.mkv", "/m/a-copy.mkv"], bytes: 100, wastedBytes: 100 }]);
    expect(summary.copiesWastedBytes).toBe(100);
    expect(summary.unmeasuredFiles).toBe(1);
  });
});

describe("storage insights from the database", () => {
  let ctx: TestDbContext;
  let integrationId: string;
  const MTIME = "2026-10-01T00:00:00.000Z";
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    integrationId = randomUUID();
    await ctx.handle.db
      .insertInto("integrations")
      .values({
        id: integrationId,
        kind: "plex",
        name: "Plex",
        settings: "{}",
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const roots = [
    { id: "library:movie", kind: "library" as const, domain: "movie", path: "/media/Films", writable: true },
    { id: "library:music", kind: "library" as const, domain: "music", path: "/media/Music", writable: true },
  ];

  async function movie(title: string, size: number, played: boolean | null) {
    const movies = new MovieRepository(ctx.handle.db);
    const id = await movies.create({ title, year: 2020 });
    const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: `/media/Films/${title}.mkv`,
      sizeBytes: size,
      mtime: MTIME,
    });
    await movies.attachFile((await movies.get(id))!.editions[0]!.id, file.id);
    if (played !== null)
      await ctx.handle.db
        .insertInto("media_server_play_states")
        .values({
          integration_id: integrationId,
          file_asset_id: file.id,
          played: played ? 1 : 0,
          last_played_at: null,
          observed_at: nowIso(),
          file_size_bytes: size,
          file_mtime: MTIME,
        })
        .execute();
    return id;
  }

  it("lists unwatched titles, yields per domain and monthly growth without counting watched titles", async () => {
    const watched = await movie("Watched", 500, true);
    const unwatched = await movie("Unwatched", 300, false);
    const unknown = await movie("Unknown", 900, null);
    await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: "/media/Music/a.flac", sizeBytes: 40, mtime: MTIME });
    const result = await storageInsights({ db: ctx.handle.db, roots, adult: false });
    expect(result.playEvidence).toBe(true);
    expect(result.largestUnwatched.map((row) => row.id)).toEqual([unwatched, unknown]);
    expect(result.largestUnwatched.some((row) => row.id === watched)).toBe(false);
    const films = result.yields.find((row) => row.domain === "movie")!;
    expect(films).toMatchObject({ files: 3, bytes: 1700, playedFiles: 1, playedBytes: 500, unknownBytes: 900, unplayedBytes: 300 });
    const music = result.yields.find((row) => row.domain === "music")!;
    expect(yieldShare(music)).toBeNull();
    const thisMonth = result.growth.months[11]!;
    expect(result.growth.rows.find((row) => row.month === thisMonth && row.domain === "movie")?.bytes).toBe(1700);
    expect(result.quality[0]).toMatchObject({ domain: "movie", files: 3, analysed: 0 });
  });

  it("attributes every file to each root it lies under in one pass, skipping files outside the roots", async () => {
    const files = new FileAssetRepository(ctx.handle.db);
    await files.upsertByPath({ path: "/media/Music/a.flac", sizeBytes: 40, mtime: MTIME });
    await files.upsertByPath({ path: "/media/Music/Live/b.flac", sizeBytes: 60, mtime: MTIME });
    await files.upsertByPath({ path: "/downloads/c.flac", sizeBytes: 999, mtime: MTIME });
    const nested = [
      ...roots,
      { id: "library:live", kind: "library" as const, domain: "concerts", path: "/media/Music/Live/", writable: true },
    ];
    const result = await storageInsights({ db: ctx.handle.db, roots: nested, adult: false });
    expect(result.yields.find((row) => row.domain === "music")).toMatchObject({ files: 2, bytes: 100, unknownBytes: 100 });
    expect(result.yields.find((row) => row.domain === "concerts")).toMatchObject({ files: 1, bytes: 60 });
    expect(result.yields.find((row) => row.domain === "movie")).toMatchObject({ files: 0, bytes: 0 });
    const thisMonth = result.growth.months[11]!;
    expect(result.growth.rows.find((row) => row.month === thisMonth && row.domain === "music")?.bytes).toBe(100);
    expect(result.hardlinks.unmeasuredFiles).toBe(2);
  });
});
