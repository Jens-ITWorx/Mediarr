import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { artistAlbumUpgradeStatusSchema } from "@mediarr/contracts";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import {
  FileAssetRepository,
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { hasMusicRepresentationClaim, statIdentity } from "@mediarr/storage";
import * as storage from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  evaluateRetentionUnit,
  loadRetentionUnit,
  retireRetentionUnit,
} from "./services/representationUnitRetention.js";

/**
 * Ledger #279 — rendition-slot track files: per-slot quality verdicts, reviewed replacement and
 * upgrade through an explicit, file-exact release of the rendition ownership hold, and #42 rendition
 * retirement through the same path.
 */
describe.each(await testDialects())("Music rendition slot files [$name]", ({ create }) => {
  let ctx: TestDbContext,
    app: Awaited<ReturnType<typeof buildApp>>,
    runtime: ReturnType<typeof createRuntime>;
  let dir: string, headers: { cookie: string };
  let artistId: string, albumId: string, editionId: string, representationId: string, trackIds: string[];
  let primary: { id: string; path: string }[], rendition: { id: string; path: string }[];
  const slotUrl = () => `/api/v1/music/albums/${albumId}/representations/${representationId}/slot`;
  type Track = {
    trackId: string;
    state: string;
    file: { id: string; revision: string | null; blocked: string | null } | null;
    quality: { status: string; reasons: string[] } | null;
  };
  const review = async () => {
    const response = await app.inject({ url: slotUrl(), headers });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as {
      slotStatus: string;
      summary: Record<string, number>;
      access: { canManage: boolean; reason: string | null };
      tracks: Track[];
    };
  };
  const replace = (purpose: string, files: { trackId: string; fileId: string; expectedRevision: string }[]) =>
    app.inject({ method: "POST", url: `${slotUrl()}/replace`, headers, payload: { purpose, files } });
  const reviewed = (view: Awaited<ReturnType<typeof review>>, index: number) => {
    const track = view.tracks.find((entry) => entry.trackId === trackIds[index])!;
    return { trackId: track.trackId, fileId: track.file!.id, expectedRevision: track.file!.revision! };
  };
  const mappings = async () =>
    (
      await ctx.handle.db
        .selectFrom("music_representation_files")
        .select(["track_id", "file_asset_id"])
        .where("representation_id", "=", representationId)
        .orderBy("track_id")
        .execute()
    ).map((row) => row.file_asset_id);
  const grants = () =>
    ctx.handle.db.selectFrom("music_representation_release_grants").selectAll().execute();

  async function register(filePath: string, bytes: string, bitsPerSample: number | null, codec = "flac") {
    await writeFile(filePath, bytes);
    const identity = await statIdentity(filePath);
    const mediaInfo =
      bitsPerSample === null
        ? undefined
        : {
            musicAudioInspection: {
              version: 1,
              observedAt: new Date().toISOString(),
              technical: {
                container: codec,
                codec,
                durationSeconds: 60,
                bitrate: codec === "flac" ? 900_000 : 320_000,
                channels: 2,
                sampleRate: 44_100,
                bitsPerSample,
              },
              tags: {
                title: null,
                artist: null,
                albumArtist: null,
                album: null,
                date: null,
                discNumber: null,
                trackNumber: null,
                trackTotal: null,
              },
            },
            musicAudioInspectionSource: {
              version: 1,
              sha256: "a".repeat(64),
              sizeBytes: identity.sizeBytes,
              mtime: identity.mtime,
              mtimeNs: "1",
              ctimeNs: "1",
              deviceId: identity.deviceId,
              inode: identity.inode,
              linkCount: 1,
            },
          };
    const row = await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: filePath,
      ...identity,
      ...(mediaInfo ? { mediaInfo } : {}),
    });
    return { id: row.id, path: filePath };
  }

  beforeEach(async () => {
    ctx = await create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-rendition-slot-"));
    const musicRoot = path.join(dir, "music");
    const hiresRoot = path.join(dir, "hires");
    await mkdir(path.join(musicRoot, "album"), { recursive: true });
    await mkdir(path.join(hiresRoot, "album"), { recursive: true });
    const loaded = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: musicRoot } };
    runtime = createRuntime(ctx.handle.db, { dataDir: dir, appConfig: config, pollMs: 20 });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-web") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "rendition-slot-fixture-password" },
    });
    headers = { cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}` };
    await runtime.mode.setObserve(false);
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Slot artist" });
    artistId = artist;
    ({ albumId, editionId, trackIds } = await music.addAlbum(artist, {
      title: "Slot album",
      releaseYear: 2001,
      tracks: [
        { disc: 1, track: 1, title: "One" },
        { disc: 1, track: 2, title: "Two" },
      ],
    }));
    await db.updateTable("album_groups").set({ monitored: 1 }).where("identity_id", "=", albumId).execute();
    primary = [
      await register(path.join(musicRoot, "album", "01.flac"), "primary-one", null),
      await register(path.join(musicRoot, "album", "02.flac"), "primary-two", null),
    ];
    await music.mapFileToTracks(primary[0]!.id, [trackIds[0]!]);
    await music.mapFileToTracks(primary[1]!.id, [trackIds[1]!]);
    const root = await new RootFolderRepository(db).create({ domain: "music", path: hiresRoot, label: "Hi-res" });
    const audioTarget = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Hi-res",
      slots: [
        {
          key: "hires",
          label: "Hi-res",
          rootFolderId: root,
          audioTarget,
          upgradeCutoff: { minBitsPerSample: 24 },
          qualityProfileId: null,
          clientTag: null,
          required: false,
          lifecycle: {
            subtitlesEnabled: false,
            subtitleProfileId: null,
            publishToMediaServer: true,
            publishToTdarr: false,
            retention: { mode: "managed", minimumAgeDays: 1, gracePeriodDays: 0 },
          },
        } as never,
      ],
    });
    representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        profile_id: profileId,
        root_folder_id: root,
        slot_key: "hires",
        audio_target: JSON.stringify(audioTarget),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: nowIso(),
      })
      .execute();
    rendition = [
      await register(path.join(hiresRoot, "album", "01.flac"), "hires-one-16bit", 16),
      await register(path.join(hiresRoot, "album", "02.flac"), "hires-two-24bit", 24),
    ];
    for (const [index, file] of rendition.entries())
      await db
        .insertInto("music_representation_files")
        .values({
          representation_id: representationId,
          edition_id: editionId,
          track_id: trackIds[index]!,
          file_asset_id: file.id,
        })
        .execute();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (dir && path.basename(dir).startsWith("mediarr-rendition-slot-"))
      await rm(dir, { recursive: true, force: true });
  });

  it("reads positive album upgrade evidence and deterministic latest search without live file checks, even in Observe", async () => {
    const db = ctx.handle.db;
    const addAttempt = (id: string, at: string, results: number, outcome: "completed" | "cancelled" | "failed", resourceRef = `album:${albumId}`) =>
      db.insertInto("search_attempts").values({
        id,
        intent: "{}",
        intent_hash: id,
        trigger: "interactive",
        resource_ref: resourceRef,
        plan: "[]",
        dispatched_count: 0,
        skipped_count: 0,
        result_count: results,
        group_count: results,
        duration_ms: 0,
        outcome,
        started_at: at,
        correlation_id: id,
      }).execute();
    await addAttempt("00000000-0000-4000-8000-000000000001", "2026-11-01T10:00:00.000Z", 10, "completed");
    await addAttempt("00000000-0000-4000-8000-000000000002", "2026-11-02T10:00:00.000Z", 5, "failed");
    await addAttempt("00000000-0000-4000-8000-000000000003", "2026-11-02T10:00:00.000Z", 0, "cancelled");
    await addAttempt("00000000-0000-4000-8000-000000000004", "2026-11-03T10:00:00.000Z", 50, "completed", `album:${randomUUID()}`);
    await runtime.mode.setObserve(true);
    const stat = vi.spyOn(storage, "lstatSourceIdentity");
    const snapshot = vi.spyOn(storage, "mediaIntegritySourceSnapshot");
    const provider = vi.spyOn(runtime.metadataGovernor, "schedule");
    const fullDiscography = vi.spyOn(MusicRepository.prototype, "listAlbumsForArtist");
    const response = await app.inject({ url: `/api/v1/music/artists/${artistId}/upgrade-status`, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(artistAlbumUpgradeStatusSchema.parse(response.json())).toEqual({
      artistId,
      albums: [{
        albumId,
        title: "Slot album",
        upgrades: [{ representationId, slotLabel: "Hi-res", belowGoalTracks: 1 }],
        lastSearch: { at: "2026-11-02T10:00:00.000Z", results: 0, outcome: "cancelled" },
      }],
      offset: 0,
      limit: 25,
      total: 1,
    });
    expect(stat).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
    expect(fullDiscography).not.toHaveBeenCalled();
    expect(await grants()).toEqual([]);
    expect(await mappings()).toHaveLength(2);
    expect(await db.selectFrom("search_attempts").select("id").execute()).toHaveLength(4);
  });

  it("pages only the artist's albums in stable identity order and retains unknown albums", async () => {
    const music = new MusicRepository(ctx.handle.db);
    const ids = [albumId];
    for (let index = 0; index < 26; index++)
      ids.push((await music.addAlbum(artistId, { title: `Unknown ${index}`, tracks: [] })).albumId);
    const otherArtist = await music.createArtist({ name: "Other artist" });
    await music.addAlbum(otherArtist, { title: "Outside the page scope", tracks: [] });
    ids.sort();
    const readPage = async (query: string) => {
      const response = await app.inject({ url: `/api/v1/music/artists/${artistId}/upgrade-status${query}`, headers });
      expect(response.statusCode, response.body).toBe(200);
      return artistAlbumUpgradeStatusSchema.parse(response.json());
    };
    const first = await readPage("");
    expect(first.total).toBe(27);
    expect(first.albums.map((album) => album.albumId)).toEqual(ids.slice(0, 25));
    const second = await readPage("?offset=25&limit=25");
    expect(second.total).toBe(27);
    expect(second.albums.map((album) => album.albumId)).toEqual(ids.slice(25));
    expect([...first.albums, ...second.albums].filter((album) => album.albumId !== albumId)
      .every((album) => album.upgrades.length === 0 && album.lastSearch === null)).toBe(true);
    const single = await readPage(`?offset=${ids.indexOf(albumId)}&limit=1`);
    expect(single.albums).toHaveLength(1);
    expect(single.albums[0]?.upgrades).toEqual([{ representationId, slotLabel: "Hi-res", belowGoalTracks: 1 }]);
    expect((await readPage("?offset=999&limit=25")).albums).toEqual([]);
    const empty = await music.createArtist({ name: "Empty artist" });
    const response = await app.inject({ url: `/api/v1/music/artists/${empty}/upgrade-status`, headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(artistAlbumUpgradeStatusSchema.parse(response.json())).toMatchObject({ albums: [], total: 0 });
  });

  it("keeps unanalyzed and recorded-missing rendition files without positive upgrade evidence", async () => {
    const original = await ctx.handle.db.selectFrom("file_assets").select("media_info")
      .where("id", "=", rendition[0]!.id).executeTakeFirstOrThrow();
    await ctx.handle.db.updateTable("file_assets").set({ media_info: null })
      .where("id", "=", rendition[0]!.id).execute();
    const url = `/api/v1/music/artists/${artistId}/upgrade-status`;
    const unknown = await app.inject({ url, headers });
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(artistAlbumUpgradeStatusSchema.parse(unknown.json()).albums[0]).toMatchObject({ albumId, upgrades: [], lastSearch: null });
    // Even a previously measured below-goal file is not evidence when recorded missing.
    await ctx.handle.db.updateTable("file_assets").set({ media_info: original.media_info })
      .where("id", "=", rendition[0]!.id).execute();
    await ctx.handle.db.updateTable("file_assets").set({ missing_since: nowIso() })
      .where("id", "in", rendition.map((file) => file.id)).execute();
    const missing = await app.inject({ url, headers });
    expect(missing.statusCode, missing.body).toBe(200);
    expect(artistAlbumUpgradeStatusSchema.parse(missing.json()).albums[0]?.upgrades).toEqual([]);
  });

  it("requires authentication, an existing artist and bounded integer pagination", async () => {
    const url = `/api/v1/music/artists/${artistId}/upgrade-status`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/v1/music/artists/${randomUUID()}/upgrade-status`, headers })).statusCode).toBe(404);
    for (const query of ["offset=-1", "offset=1.5", "offset=1000001", "limit=0", "limit=26", "limit=1.5", "limit=invalid"])
      expect((await app.inject({ url: `${url}?${query}`, headers })).statusCode, query).toBe(400);
  });

  it("detects a below-goal track per slot from recorded analysis", async () => {
    const view = await review();
    expect(view.slotStatus).toBe("upgrade_wanted");
    expect(view.summary).toMatchObject({ tracks: 2, registered: 2, upgradeWanted: 1, meets: 1 });
    expect(view.access).toEqual({ canManage: true, reason: null });
    const [one, two] = trackIds.map((id) => view.tracks.find((track) => track.trackId === id)!);
    expect(one!.quality).toEqual({
      status: "upgrade_wanted",
      reasons: ["16-bit, below the 24-bit cutoff."],
    });
    expect(two!.quality?.status).toBe("meets");
    expect(one!.file?.revision).toMatch(/^[a-f0-9]{64}$/);
    // feeds Wanted (cutoff unmet) for the album
    const wanted = await app.inject({ url: "/api/v1/wanted?state=cutoff&domain=music", headers });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json().items).toEqual([
      expect.objectContaining({
        id: albumId,
        reasons: ["Hi-res: 1 track(s) below the slot's quality goal"],
      }),
    ]);
  });

  it("upgrades exactly the reviewed below-goal file through the released journal path", async () => {
    const view = await review();
    const response = await replace("upgrade", [reviewed(view, 0)]);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 1 });
    // recycled, not overwritten; the primary and the other rendition track are untouched
    expect(existsSync(rendition[0]!.path)).toBe(false);
    for (const file of [...primary, rendition[1]!]) expect(existsSync(file.path)).toBe(true);
    expect(await mappings()).toEqual([rendition[1]!.id]);
    const [grant] = await grants();
    expect(grant).toMatchObject({ status: "consumed", purpose: "upgrade", representation_id: representationId });
    // the track is wanted for this slot again: the desired acquisition fills it
    const tracks = await app.inject({
      url: `/api/v1/music/albums/${albumId}/representations/${representationId}/tracks`,
      headers,
    });
    expect(tracks.statusCode, tracks.body).toBe(200);
    expect(
      (tracks.json().rows as { trackId: string; state: string }[]).find((row) => row.trackId === trackIds[0])
    ).toMatchObject({ state: "unmapped" });
    expect((await review()).slotStatus).toBe("meets");
    const primaryMappings = await ctx.handle.db.selectFrom("track_file_mappings").select("file_asset_id").execute();
    expect(primaryMappings).toHaveLength(2);
  });

  it("refuses stale reviews, tracks that meet the goal and changed bytes", async () => {
    const view = await review();
    expect((await replace("upgrade", [reviewed(view, 1)])).statusCode).toBe(409);
    expect((await replace("replace", [{ ...reviewed(view, 0), expectedRevision: "0".repeat(64) }])).statusCode).toBe(409);
    // same size, different bytes after the review
    await writeFile(rendition[0]!.path, "hires-one-16bix");
    expect((await replace("replace", [reviewed(view, 0)])).statusCode).toBe(409);
    expect(existsSync(rendition[0]!.path)).toBe(true);
    expect(await mappings()).toHaveLength(2);
    expect(await grants()).toEqual([]);
  });

  it("keeps a shared file held: no revision, and the command refuses it", async () => {
    // a second consumer of the same bytes (written raw: the writer itself refuses this)
    await ctx.handle.db
      .insertInto("track_file_mappings")
      .values({ track_id: trackIds[1]!, file_asset_id: rendition[0]!.id })
      .execute();
    const view = await review();
    const one = view.tracks.find((track) => track.trackId === trackIds[0])!;
    expect(one.file).toMatchObject({ revision: null, blocked: expect.stringMatching(/also uses/) });
    const identity = await statIdentity(rendition[0]!.path);
    const result = await runtime.commands.recycleMusicRenditionFiles(
      {
        albumId,
        editionId,
        representationId,
        purpose: "replace",
        files: [{ trackId: trackIds[0]!, fileId: rendition[0]!.id, expected: { path: rendition[0]!.path, ...identity } }],
        title: "shared",
      },
      "test-shared"
    );
    expect(result).toMatchObject({ status: "reconciliation_required", filesRecycled: 0 });
    expect(existsSync(rendition[0]!.path)).toBe(true);
    expect(await grants()).toEqual([]);
  });

  it("only plans in Safe Mode, revokes the release and the hold returns", async () => {
    const view = await review();
    await ctx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.mode", value: "safe", updated_at: nowIso() })
      .onConflict((c) => c.column("key").doUpdateSet({ value: "safe", updated_at: nowIso() }))
      .execute();
    const response = await replace("replace", [reviewed(view, 0)]);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().status).toBe("plan_only");
    expect(existsSync(rendition[0]!.path)).toBe(true);
    expect(await mappings()).toHaveLength(2);
    const [grant] = await grants();
    expect(grant?.status).toBe("revoked");
    // the revoked release no longer lifts the hold, even for its own plan
    expect(
      await hasMusicRepresentationClaim(ctx.handle.db, {
        fileAssetId: rendition[0]!.id,
        representationRelease: { grantId: grant!.id, planId: grant!.plan_id },
      })
    ).toBe(true);
  });

  it("stays closed in Observe", async () => {
    const view = await review();
    await runtime.mode.setObserve(true);
    const observed = await review();
    expect(observed.access.canManage).toBe(false);
    const response = await replace("replace", [reviewed(view, 0)]);
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(existsSync(rendition[0]!.path)).toBe(true);
    expect(await mappings()).toHaveLength(2);
  });

  it("releases exactly the granted mapping, bound to plan, status and identity", async () => {
    const db = ctx.handle.db;
    const grantId = randomUUID();
    const planId = randomUUID();
    const identity = await statIdentity(rendition[0]!.path);
    await db
      .insertInto("music_representation_release_grants")
      .values({
        id: grantId,
        plan_id: planId,
        album_id: albumId,
        edition_id: editionId,
        representation_id: representationId,
        purpose: "replace",
        status: "active",
        reason: null,
        created_by: null,
        created_at: nowIso(),
        closed_at: null,
      })
      .execute();
    await db
      .insertInto("music_representation_release_files")
      .values({
        grant_id: grantId,
        representation_id: representationId,
        track_id: trackIds[0]!,
        file_asset_id: rendition[0]!.id,
        path: rendition[0]!.path,
        device_id: identity.deviceId,
        inode: identity.inode,
        size_bytes: identity.sizeBytes,
        mtime: identity.mtime,
      })
      .execute();
    const claim = (fileAssetId: string, release?: { grantId: string; planId: string }) =>
      hasMusicRepresentationClaim(db, { fileAssetId, ...(release ? { representationRelease: release } : {}) });
    expect(await claim(rendition[0]!.id)).toBe(true);
    expect(await claim(rendition[0]!.id, { grantId, planId })).toBe(false);
    // the other rendition track stays held under the same release
    expect(await claim(rendition[1]!.id, { grantId, planId })).toBe(true);
    // another plan cannot borrow the grant
    expect(await claim(rendition[0]!.id, { grantId, planId: randomUUID() })).toBe(true);
    // the recorded mtime drifted from the reviewed identity: held again
    await db.updateTable("file_assets").set({ mtime: "2001-01-01T00:00:00.000Z" }).where("id", "=", rendition[0]!.id).execute();
    expect(await claim(rendition[0]!.id, { grantId, planId })).toBe(true);
    await db.updateTable("file_assets").set({ mtime: identity.mtime }).where("id", "=", rendition[0]!.id).execute();
    expect(await claim(rendition[0]!.id, { grantId, planId })).toBe(false);
    // the recorded size drifted: held again
    await db.updateTable("file_assets").set({ size_bytes: identity.sizeBytes + 1 }).where("id", "=", rendition[0]!.id).execute();
    expect(await claim(rendition[0]!.id, { grantId, planId })).toBe(true);
    await expect(
      claim(rendition[0]!.id, { grantId: "not-a-grant", planId })
    ).rejects.toThrow(/release requires review/);
  });

  it("accepts an upgrade cutoff only on Music slots with an audio target", async () => {
    const profiles = new RepresentationProfileRepository(ctx.handle.db);
    const slot = {
      key: "x",
      label: "X",
      qualityProfileId: null,
      rootFolderId: null,
      clientTag: null,
      required: false,
      upgradeCutoff: { minBitrateKbps: 256 },
    };
    await expect(profiles.create({ domain: "movie", name: "bad movie", slots: [slot] })).rejects.toThrow(
      /upgrade cutoffs/
    );
    await expect(profiles.create({ domain: "music", name: "no target", slots: [slot] })).rejects.toThrow(
      /upgrade cutoffs/
    );
    await expect(
      profiles.create({
        domain: "music",
        name: "bad value",
        slots: [{ ...slot, audioTarget: { version: 1, tier: "lossy" }, upgradeCutoff: { minBitrateKbps: 1 } }],
      })
    ).rejects.toThrow(/upgrade cutoffs/);
  });

  it("retires an actionable rendition as a whole through the same release (#42)", async () => {
    const db = ctx.handle.db;
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    await db.updateTable("file_assets").set({ created_at: old }).where("id", "in", rendition.map((file) => file.id)).execute();
    const unit = (await loadRetentionUnit(db, runtime, "music-rendition", representationId))!;
    const view = await evaluateRetentionUnit(db, unit);
    expect(view).toMatchObject({ state: "actionable", retirement: "reviewed_deletion", fileCount: 2 });
    const outcome = await retireRetentionUnit(
      db,
      runtime,
      { domain: "music-rendition", unitId: representationId, expectedRevision: view.revision, createdBy: null },
      "test-retire"
    );
    expect(outcome).toMatchObject({ status: "retired", filesRecycled: 2, tombstoneRecorded: false });
    for (const file of rendition) expect(existsSync(file.path)).toBe(false);
    for (const file of primary) expect(existsSync(file.path)).toBe(true);
    expect(await mappings()).toEqual([]);
    expect((await grants())[0]).toMatchObject({ status: "consumed", purpose: "retire" });
    const album = await db.selectFrom("album_groups").select("monitored").where("identity_id", "=", albumId).executeTakeFirst();
    expect(album?.monitored).toBe(1);
    // the slot stays prepared and empty; no longer a retention unit
    expect(await loadRetentionUnit(db, runtime, "music-rendition", representationId)).toBeNull();
  });

  it("reconciles interrupted release grants: revokes orphans, finishes a recycled removal", async () => {
    const db = ctx.handle.db;
    const later = new Date(Date.now() + 2 * 3_600_000);
    // an orphan: the process died before the journal plan was created
    const orphan = randomUUID();
    await db
      .insertInto("music_representation_release_grants")
      .values({
        id: orphan,
        plan_id: randomUUID(),
        album_id: albumId,
        edition_id: editionId,
        representation_id: representationId,
        purpose: "replace",
        status: "active",
        reason: null,
        created_by: null,
        created_at: nowIso(),
        closed_at: null,
      })
      .execute();
    // a live grant is never raced
    expect(await runtime.commands.reconcileMusicRenditionReleases()).toEqual({ revoked: 0, consumed: 0 });
    // a removal that recycled the file but died before the mapping removal committed: replay the
    // completed flow and restore exactly that pre-commit state
    const view = await review();
    expect((await replace("replace", [reviewed(view, 0)])).json().status).toBe("removed");
    const done = (await grants()).find((grant) => grant.status === "consumed")!;
    await db
      .insertInto("music_representation_files")
      .values({ representation_id: representationId, edition_id: editionId, track_id: trackIds[0]!, file_asset_id: rendition[0]!.id })
      .execute();
    await db.updateTable("music_representation_release_grants").set({ status: "active", closed_at: null }).where("id", "=", done.id).execute();
    await db.updateTable("import_plans").set({ status: "executing", completed_at: null }).where("id", "=", done.plan_id).execute();
    expect(await runtime.commands.reconcileMusicRenditionReleases({ now: later })).toEqual({ revoked: 1, consumed: 1 });
    const after = new Map((await grants()).map((grant) => [grant.id, grant]));
    expect(after.get(orphan)).toMatchObject({ status: "revoked", reason: expect.stringMatching(/never created/) });
    expect(after.get(done.id)?.status).toBe("consumed");
    expect(await mappings()).toEqual([rendition[1]!.id]);
    expect(
      (await db.selectFrom("import_plans").select("status").where("id", "=", done.plan_id).executeTakeFirst())?.status
    ).toBe("completed");
    // idempotent
    expect(await runtime.commands.reconcileMusicRenditionReleases({ now: later })).toEqual({ revoked: 0, consumed: 0 });
  });

  it("revokes a grant whose plan stopped part-way and marks the plan for review", async () => {
    const db = ctx.handle.db;
    const view = await review();
    expect((await replace("replace", [reviewed(view, 0)])).json().status).toBe("removed");
    const done = (await grants())[0]!;
    // pretend the file was never recycled although the plan was executing
    await db.updateTable("file_operations").set({ state: "in_progress" }).where("plan_id", "=", done.plan_id).execute();
    await db.updateTable("music_representation_release_grants").set({ status: "active", closed_at: null }).where("id", "=", done.id).execute();
    await db.updateTable("import_plans").set({ status: "executing", completed_at: null }).where("id", "=", done.plan_id).execute();
    expect(
      await runtime.commands.reconcileMusicRenditionReleases({ now: new Date(Date.now() + 2 * 3_600_000) })
    ).toEqual({ revoked: 1, consumed: 0 });
    expect(
      (await db.selectFrom("import_plans").select("status").where("id", "=", done.plan_id).executeTakeFirst())?.status
    ).toBe("needs_review");
  });

  it("keeps a hardlinked rendition out of retirement (#42)", async () => {
    const db = ctx.handle.db;
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    await db.updateTable("file_assets").set({ created_at: old }).where("id", "in", rendition.map((file) => file.id)).execute();
    const { link } = await import("node:fs/promises");
    await link(rendition[0]!.path, path.join(dir, "elsewhere.flac"));
    const unit = (await loadRetentionUnit(db, runtime, "music-rendition", representationId))!;
    const view = await evaluateRetentionUnit(db, unit);
    const outcome = await retireRetentionUnit(
      db,
      runtime,
      { domain: "music-rendition", unitId: representationId, expectedRevision: view.revision, createdBy: null },
      "test-hardlink"
    );
    expect(outcome).toMatchObject({ status: "review_required", reason: expect.stringMatching(/hardlinked/) });
    for (const file of rendition) expect(existsSync(file.path)).toBe(true);
    expect(await grants()).toEqual([]);
  });
});
