import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcquireResult, MusicAlbumWantedState } from "@mediarr/acquisition";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { FfprobeRunner } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import {
  createMusicAlbumAcquisitionPorts,
  musicAlbumReleased,
  readMusicAlbumWantedState,
} from "./musicAlbumAcquisition.js";
import {
  acquireMusicAlbumStep,
  MUSIC_RECHECK_MS,
  MUSIC_ROUND_COOLDOWN_MS,
  MUSIC_SEARCH_COOLDOWN_MS,
  selectMusicWantedAlbums,
  sweepMusicWanted,
  type MusicAlbumStepDeps,
} from "./musicWantedSweep.js";

let ctx: TestDbContext;
let music: MusicRepository;
let tmp: string;
const NOW = new Date("2026-12-24T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

const TRACKS = [
  { disc: 1, track: 1, title: "Speak to Me", durationSeconds: 90 },
  { disc: 1, track: 2, title: "Breathe", durationSeconds: 163 },
];

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  music = new MusicRepository(ctx.handle.db);
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-music-wanted-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedAlbum(
  input: { title?: string; artistMonitored?: boolean; releaseYear?: number | null; firstReleaseDate?: string | null } = {}
) {
  const artistId = await music.createArtist({ name: `Pink Floyd ${randomUUID().slice(0, 4)}`, monitored: input.artistMonitored ?? true });
  const { albumId, trackIds } = await music.addAlbum(artistId, {
    title: input.title ?? "The Dark Side of the Moon",
    ...(input.releaseYear === null ? {} : { releaseYear: input.releaseYear ?? 1973 }),
    tracks: TRACKS,
  });
  if (input.firstReleaseDate !== undefined)
    await ctx.handle.db
      .updateTable("album_groups")
      .set({ first_release_date: input.firstReleaseDate })
      .where("identity_id", "=", albumId)
      .execute();
  return { artistId, albumId, trackIds };
}

async function attachFile(trackId: string, file: string) {
  const db = ctx.handle.db;
  const id = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id, path: file, size_bytes: 1, mtime: nowIso(), media_info: null, discovered_at: nowIso(), verified_at: null,
      missing_since: null, created_at: nowIso(), updated_at: nowIso(), device_id: null, inode: null, link_count: null,
      quick_hash: null, import_quality: null, import_revision: null, post_processing_until: null,
    })
    .execute();
  await db.insertInto("track_file_mappings").values({ track_id: trackId, file_asset_id: id }).execute();
}

describe("music album wanted state", () => {
  it("is missing while a monitored track has no file, complete once every track has one", async () => {
    const { albumId, trackIds } = await seedAlbum();
    expect(await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW)).toMatchObject({
      status: "missing", totalTracks: 2, missingTracks: 2, minFormatTier: "lossless", artist: expect.stringMatching(/^Pink Floyd/),
      title: "The Dark Side of the Moon", releaseYear: 1973,
    });
    await attachFile(trackIds[0]!, "/music/01.flac");
    expect(await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW)).toMatchObject({ status: "missing", missingTracks: 1 });
    await attachFile(trackIds[1]!, "/music/02.flac");
    expect(await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW)).toMatchObject({ status: "complete", missingTracks: 0 });
  });

  it("an unmonitored track does not keep the album wanted", async () => {
    const { albumId, trackIds } = await seedAlbum();
    await attachFile(trackIds[0]!, "/music/01.flac");
    await ctx.handle.db.updateTable("tracks").set({ monitored: 0 }).where("id", "=", trackIds[1]!).execute();
    expect((await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW))!.status).toBe("complete");
  });

  it("reports lossy tracks under a lossless policy as cutoff_unmet, never as missing", async () => {
    const { albumId, trackIds } = await seedAlbum();
    await attachFile(trackIds[0]!, "/music/01.mp3");
    await attachFile(trackIds[1]!, "/music/02.flac");
    expect(await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW)).toMatchObject({ status: "cutoff_unmet", belowCutoffTracks: 1 });
    await new PolicyRepository(ctx.handle.db).setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" });
    expect(await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW)).toMatchObject({ status: "complete", minFormatTier: "lossy" });
  });

  it("respects album and artist monitoring and the release date", async () => {
    const unmonitoredArtist = await seedAlbum({ artistMonitored: false });
    expect((await readMusicAlbumWantedState(ctx.handle.db, unmonitoredArtist.albumId, NOW))!.status).toBe("unmonitored");
    const unmonitored = await seedAlbum();
    await ctx.handle.db.updateTable("album_groups").set({ monitored: 0 }).where("identity_id", "=", unmonitored.albumId).execute();
    expect((await readMusicAlbumWantedState(ctx.handle.db, unmonitored.albumId, NOW))!.status).toBe("unmonitored");
    const upcoming = await seedAlbum({ firstReleaseDate: "2027-01-15", releaseYear: 2027 });
    expect((await readMusicAlbumWantedState(ctx.handle.db, upcoming.albumId, NOW))!.status).toBe("unreleased");
    expect((await readMusicAlbumWantedState(ctx.handle.db, upcoming.albumId, new Date("2027-01-15T08:00:00Z")))!.status).toBe("missing");
    expect(await readMusicAlbumWantedState(ctx.handle.db, randomUUID(), NOW)).toBeNull();
  });

  it("is unavailable without a single edition with tracks", async () => {
    const artistId = await music.createArtist({ name: "Empty" });
    const { albumId, editionId } = await music.addAlbum(artistId, { title: "Pending", releaseYear: 2020, tracks: [] });
    expect(editionId).toBeTruthy();
    expect(await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW)).toMatchObject({ status: "unavailable" });
  });

  it.each([
    ["2026-12-24", null, true],
    ["2026-12-25", null, false],
    ["2026-12", null, true],
    ["2027", null, false],
    [null, 2026, true],
    [null, 2027, false],
    [null, null, true],
  ] as const)("released(%s, %s) = %s", (date, year, expected) => {
    expect(musicAlbumReleased(date, year, NOW)).toBe(expected);
  });
});

describe("music wanted sweep", () => {
  it("selects due, released, monitored albums with missing tracks, bounded", async () => {
    const wanted = await seedAlbum({ title: "Wanted" });
    const complete = await seedAlbum({ title: "Complete" });
    for (const [i, id] of complete.trackIds.entries()) await attachFile(id, `/music/c${i}.flac`);
    await seedAlbum({ title: "Unmonitored artist", artistMonitored: false });
    await seedAlbum({ title: "Upcoming", firstReleaseDate: "2027-02-01" });
    await seedAlbum({ title: "Next year", releaseYear: 2027, firstReleaseDate: null });
    const followed = await seedAlbum({ title: "Follow adopted, out today", firstReleaseDate: "2026-12-24" });
    expect((await selectMusicWantedAlbums(ctx.handle.db, NOW)).sort()).toEqual([wanted.albumId, followed.albumId].sort());
    expect(await selectMusicWantedAlbums(ctx.handle.db, NOW, 1)).toHaveLength(1);
  });

  it("enqueues each due album once and respects the per-album cooldown", async () => {
    const { albumId } = await seedAlbum();
    const enqueueAlbum = vi.fn(async () => undefined);
    const allowed = async () => ({ allowed: true });
    expect(await sweepMusicWanted({ db: ctx.handle.db, now: () => NOW, authorize: allowed, enqueueAlbum })).toEqual({ queued: 1 });
    expect(enqueueAlbum).toHaveBeenCalledWith(albumId);
    expect(await sweepMusicWanted({ db: ctx.handle.db, now: () => NOW, authorize: allowed, enqueueAlbum })).toEqual({ queued: 0 });
    const later = new Date(NOW.getTime() + MUSIC_RECHECK_MS);
    expect(await sweepMusicWanted({ db: ctx.handle.db, now: () => later, authorize: allowed, enqueueAlbum })).toEqual({ queued: 1 });
  });

  it("enqueues nothing while acquisition is suppressed (Observe/Shadow/Paused)", async () => {
    await seedAlbum();
    const enqueueAlbum = vi.fn(async () => undefined);
    expect(
      await sweepMusicWanted({ db: ctx.handle.db, now: () => NOW, authorize: async () => ({ allowed: false, reason: "observe" }), enqueueAlbum })
    ).toEqual({ queued: 0, skipped: "observe" });
    expect(enqueueAlbum).not.toHaveBeenCalled();
    expect(await ctx.handle.db.selectFrom("music_album_acquisitions").selectAll().execute()).toEqual([]);
  });
});

describe("music album round: indexers first, then Soulseek", () => {
  let albumId: string;
  let clock: Date;
  let state: MusicAlbumWantedState;
  let search: ReturnType<typeof vi.fn<(ref: string) => Promise<AcquireResult>>>;
  let soulseek: ReturnType<typeof vi.fn<(id: string) => Promise<{ enqueued: boolean; reason: string | null }>>>;
  let deps: MusicAlbumStepDeps;
  const result = (overrides: Partial<AcquireResult> = {}): AcquireResult => ({
    attemptId: "a", snapshotId: "s", grabbed: false, grabId: null, winnerTitle: null, reason: "no acceptable candidates", ...overrides,
  });
  const round = () =>
    ctx.handle.db.selectFrom("music_album_acquisitions").selectAll().where("album_identity_id", "=", albumId).executeTakeFirstOrThrow();
  const step = () => acquireMusicAlbumStep(deps, albumId);
  async function liveGrab(status: string) {
    await ctx.handle.db
      .insertInto("grabs")
      .values({
        id: randomUUID(), release_title: "Pink Floyd - DSOTM [FLAC]", resource_ref: `album:${albumId}`, indexer_id: null,
        download_client_id: null, external_client_job_id: null, status, grabbed_at: nowIso(), completed_at: null,
        import_plan_id: null, correlation_id: "c", stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null,
      } as never)
      .execute();
  }

  beforeEach(async () => {
    ({ albumId } = await seedAlbum());
    clock = NOW;
    state = {
      albumIdentityId: albumId, status: "missing", artist: "Pink Floyd", title: "The Dark Side of the Moon", releaseYear: 1973,
      totalTracks: 2, missingTracks: 2, belowCutoffTracks: 0, minFormatTier: "lossless", reason: null,
    };
    search = vi.fn(async () => result());
    soulseek = vi.fn(async () => ({ enqueued: true, reason: "queued" }));
    deps = {
      db: ctx.handle.db,
      now: () => clock,
      wanted: async () => state,
      blocked: async () => null,
      authorize: async () => ({ allowed: true }),
      musicIndexersAvailable: async () => true,
      searchIndexers: search,
      soulseekConfigured: async () => true,
      requestSoulseek: soulseek,
    };
  });

  it("grabs from indexers and records the round's first grab", async () => {
    search.mockResolvedValueOnce(result({ grabbed: true, grabId: "g1", winnerTitle: "Pink Floyd - DSOTM [FLAC]", reason: null }));
    expect(await step()).toEqual({ outcome: "grabbed", reason: "Pink Floyd - DSOTM [FLAC]", grabId: "g1" });
    expect(search).toHaveBeenCalledWith(`album:${albumId}`);
    expect(soulseek).not.toHaveBeenCalled();
    expect(await round()).toMatchObject({
      first_grab_at: NOW.toISOString(), search_count: 1, next_attempt_at: new Date(NOW.getTime() + MUSIC_RECHECK_MS).toISOString(),
    });
  });

  it("waits for a live indexer download, then hands over to Soulseek six hours after the first grab", async () => {
    search.mockResolvedValueOnce(result({ grabbed: true, grabId: "g1", winnerTitle: "x", reason: null }));
    await step();
    await liveGrab("downloading");
    clock = new Date(NOW.getTime() + 5 * HOUR);
    expect((await step()).outcome).toBe("downloading");
    expect(search).toHaveBeenCalledTimes(1);
    expect(soulseek).not.toHaveBeenCalled();
    clock = new Date(NOW.getTime() + 6 * HOUR);
    expect(await step()).toEqual({ outcome: "soulseek", reason: "the indexer download did not complete within 6 hours" });
    expect(soulseek).toHaveBeenCalledWith(albumId);
    expect(await round()).toMatchObject({
      soulseek_requested_at: clock.toISOString(),
      next_attempt_at: new Date(clock.getTime() + MUSIC_ROUND_COOLDOWN_MS).toISOString(),
    });
  });

  it("a partial or failed import still missing tracks after six hours goes to Soulseek", async () => {
    search.mockResolvedValueOnce(result({ grabbed: true, grabId: "g1", winnerTitle: "x", reason: null }));
    await step();
    await liveGrab("imported");
    state = { ...state, missingTracks: 1 };
    clock = new Date(NOW.getTime() + 6 * HOUR);
    expect(await step()).toEqual({ outcome: "soulseek", reason: "1 tracks are still missing 6 hours after the first indexer grab" });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("before six hours a grab whose import failed is searched again first", async () => {
    search.mockResolvedValueOnce(result({ grabbed: true, grabId: "g1", winnerTitle: "x", reason: null }));
    await step();
    await liveGrab("failed");
    clock = new Date(NOW.getTime() + 2 * HOUR);
    search.mockResolvedValueOnce(result({ grabbed: true, grabId: "g2", winnerTitle: "y", reason: null }));
    expect((await step()).outcome).toBe("grabbed");
    // the round's first grab still dates the Soulseek handover
    expect((await round()).first_grab_at).toBe(NOW.toISOString());
    expect(soulseek).not.toHaveBeenCalled();
  });

  it("falls back to Soulseek when no indexer release is acceptable", async () => {
    expect(await step()).toEqual({ outcome: "soulseek", reason: "no acceptable indexer release (no acceptable candidates)" });
    expect(soulseek).toHaveBeenCalledTimes(1);
    // the next round starts with indexers again
    clock = new Date(NOW.getTime() + MUSIC_ROUND_COOLDOWN_MS);
    search.mockResolvedValueOnce(result({ grabbed: true, grabId: "g2", winnerTitle: "y", reason: null }));
    expect((await step()).outcome).toBe("grabbed");
    expect(await round()).toMatchObject({ soulseek_requested_at: null, search_count: 1, first_grab_at: clock.toISOString() });
  });

  it("goes straight to Soulseek without a music indexer", async () => {
    deps.musicIndexersAvailable = async () => false;
    expect(await step()).toEqual({ outcome: "soulseek", reason: "no music indexer is enabled" });
    expect(search).not.toHaveBeenCalled();
  });

  it("without Soulseek the album cools down and is searched again later", async () => {
    deps.soulseekConfigured = async () => false;
    expect(await step()).toEqual({ outcome: "no_source", reason: "no acceptable indexer release (no acceptable candidates); Soulseek is not configured" });
    expect(soulseek).not.toHaveBeenCalled();
    expect(await round()).toMatchObject({ round_started_at: null, next_attempt_at: new Date(NOW.getTime() + MUSIC_SEARCH_COOLDOWN_MS).toISOString() });
  });

  it("a delay profile hold or an incomplete search never falls back", async () => {
    const pendingUntil = new Date(NOW.getTime() + 3 * HOUR).toISOString();
    search.mockResolvedValueOnce(result({ pendingUntil, reason: "delayed by profile" }));
    expect((await step()).outcome).toBe("deferred");
    expect((await round()).next_attempt_at).toBe(pendingUntil);
    search.mockResolvedValue(result({ searchComplete: false, reason: "indexer timed out" }));
    expect((await step()).outcome).toBe("deferred");
    expect((await step()).outcome).toBe("soulseek");
    expect(search).toHaveBeenCalledTimes(3);
  });

  it("a dispatch refused by the runtime mode is suppressed, not a missing release", async () => {
    search.mockResolvedValueOnce(result({ refusal: "authorization", reason: "suppressed" }));
    expect((await step()).outcome).toBe("suppressed");
    expect(soulseek).not.toHaveBeenCalled();
  });

  it("does nothing while suppressed, blocked or not wanted", async () => {
    deps.authorize = async () => ({ allowed: false, reason: "paused" });
    expect(await step()).toEqual({ outcome: "suppressed", reason: "paused" });
    deps.authorize = async () => ({ allowed: true });
    deps.blocked = async () => "acquisition blocked by exclusion x";
    expect(await step()).toEqual({ outcome: "blocked", reason: "acquisition blocked by exclusion x" });
    deps.blocked = async () => null;
    state = { ...state, status: "complete", missingTracks: 0 };
    expect(await step()).toEqual({ outcome: "not_wanted", reason: "complete" });
    expect(search).not.toHaveBeenCalled();
    expect(soulseek).not.toHaveBeenCalled();
    expect(await round()).toMatchObject({ round_started_at: null, first_grab_at: null });
  });
});

describe("music album import port (journaled music import of an indexer download)", () => {
  const scripted = new Map<string, { codec: string; duration: number }>();
  const ffprobe: FfprobeRunner = async (filePath) => {
    const media = scripted.get(path.basename(filePath));
    if (!media) throw new Error("ffprobe: invalid data");
    return JSON.stringify({
      format: { format_name: media.codec, duration: String(media.duration) },
      streams: [{ codec_type: "audio", codec_name: media.codec, channels: 2 }],
    });
  };
  const ports = () =>
    createMusicAlbumAcquisitionPorts(ctx.handle.db, {
      musicLibraryRoot: path.join(tmp, "library", "music"),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music-import"),
      ffprobeRunner: ffprobe,
      now: () => NOW,
    });
  async function download(name: string, files: [string, string, number][]) {
    const dir = path.join(tmp, "downloads", name);
    await mkdir(dir, { recursive: true });
    for (const [file, codec, duration] of files) {
      await writeFile(path.join(dir, file), Buffer.from("audio"));
      scripted.set(file, { codec, duration });
    }
    return dir;
  }
  const request = (albumId: string, outputPath: string) => ({
    grabId: randomUUID(), albumIdentityId: albumId, resourceRef: `album:${albumId}`, outputPath,
    sourceRoot: path.join(tmp, "downloads"), preserveSource: true,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
  });

  it("places every track through the music import and completes the album", async () => {
    const { albumId } = await seedAlbum();
    const dir = await download("DSOTM", [["01 Speak to Me.flac", "flac", 90], ["02 Breathe.flac", "flac", 163]]);
    const result = await ports().importCompleted(request(albumId, dir));
    expect(result).toMatchObject({ status: "imported", fulfilledTracks: 2, reason: null });
    for (const file of result.importedFiles) expect(existsSync(file)).toBe(true);
    expect((await readMusicAlbumWantedState(ctx.handle.db, albumId, NOW))!.status).toBe("complete");
    // a seeding torrent keeps its payload
    expect(existsSync(path.join(dir, "01 Speak to Me.flac"))).toBe(true);
    const receipts = await ctx.handle.db.selectFrom("music_import_fulfillments").select("transfer_id").execute();
    expect(new Set(receipts.map((r) => r.transfer_id)).size).toBe(1);
    expect(receipts[0]!.transfer_id).toMatch(/^grab:/);
  });

  it("reports a partial album when tracks are still missing", async () => {
    const { albumId } = await seedAlbum();
    const dir = await download("half", [["02 Breathe.flac", "flac", 163]]);
    expect(await ports().importCompleted(request(albumId, dir))).toMatchObject({
      status: "partial", fulfilledTracks: 1, reason: "1 tracks are still missing",
    });
  });

  it("fails lossy actual streams under the lossless policy and places nothing", async () => {
    const { albumId } = await seedAlbum();
    const dir = await download("fake-flac", [["01 Speak to Me.flac", "mp3", 90], ["02 Breathe.flac", "mp3", 163]]);
    const result = await ports().importCompleted(request(albumId, dir));
    expect(result.status).toBe("failed");
    expect(result.importedFiles).toEqual([]);
    expect(result.reason).toBeTruthy();
    expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
  });

  it("refuses a payload outside its registered download root", async () => {
    const { albumId } = await seedAlbum();
    const outside = path.join(tmp, "elsewhere");
    await mkdir(outside, { recursive: true });
    expect(await ports().importCompleted(request(albumId, outside))).toMatchObject({
      status: "failed", reason: "completed download is outside its registered download root",
    });
  });
});
