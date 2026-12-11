import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, utimes } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { FileAssetRepository, MusicRepository, IdentityRepository } from "@mediarr/domain";
import { musicTrackFilesSnapshotSchema } from "@mediarr/contracts";
import {
  RemotePathMapper,
  statIdentity,
  sourceContentSnapshot,
  captureTargetContainment,
  verifyTargetContainment,
  readFlacPreservation,
  readMp3Preservation,
  planMp3TagEdit,
  assertMp3TagsPreserved,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureMusicImportBinding, SoulseekMusicImport } from "@mediarr/soulseek";
import { sql } from "@mediarr/database";
import { EventLog, JobEngine } from "@mediarr/jobs";
import { spawnFfmpeg } from "@mediarr/audiobooks";
import { executeMusicAudioAnalysis, getMusicTrackFiles } from "./services/musicTrackFiles.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { readMusicTitleCopyCandidate } from "./services/musicTitleCopy.js";
import { mp3Fixture } from "../../../packages/storage/src/mp3-preservation.fixture.js";

describe.each(await testDialects())("Music track files [$name]", ({ name, create }) => {
  let ctx: TestDbContext,
    app: Awaited<ReturnType<typeof buildApp>>,
    runtime: ReturnType<typeof createRuntime>;
  let fixtureWorker: JobEngine | undefined;
  let dir: string,
    source: string,
    albumId: string,
    editionId: string,
    trackId: string,
    fileId: string;
  let headers: { cookie: string };
  const raw = JSON.stringify({
    format: {
      format_name: "flac",
      duration: "75",
      bit_rate: "700000",
      tags: {
        TITLE: "Embedded title",
        ARTIST: "Embedded artist",
        ALBUM: "Embedded album",
        DATE: "2001-04",
        TRACK: "1/2",
        DISC: "1",
      },
    },
    streams: [
      {
        codec_type: "audio",
        codec_name: "flac",
        channels: 2,
        sample_rate: "44100",
        bits_per_raw_sample: "24",
      },
    ],
  });
  const probe = vi.fn(async () => raw);
  const base = () =>
    `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
  const view = () => app.inject({ url: base(), headers });
  const queue = (expectedRevision: string) =>
    app.inject({
      method: "POST",
      url: `${base()}/${fileId}/analyze`,
      headers,
      payload: { expectedRevision },
    });
  const complete = async (expected: "succeeded" | "failed" = "succeeded") => {
    const response = await queue((await view()).json().files[0].revision);
    expect(response.statusCode, response.body).toBe(202);
    const jobId = response.json().jobId as string;
    await runtime.engine.start();
    await vi.waitFor(async () => expect((await runtime.engine.get(jobId))?.status).toBe(expected), {
      timeout: 15000,
      interval: 20,
    });
    await runtime.engine.stop();
    return jobId;
  };
  beforeEach(async () => {
    ctx = await create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-track-files-"));
    const root = path.join(dir, "music");
    await mkdir(path.join(root, "album"), { recursive: true });
    source = path.join(root, "album", "alternate.flac");
    await writeFile(source, "fLaC disposable synthetic bytes");
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    runtime = createRuntime(ctx.handle.db, {
      dataDir: dir,
      appConfig: config,
      pollMs: 20,
      ffprobeRunner: probe,
    });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "track-files-fixture-password" },
    });
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
    };
    await runtime.mode.setObserve(false);
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Catalog artist" });
    ({ albumId } = await music.addAlbum(artist, {
      title: "Catalog album",
      releaseYear: 2001,
      tracks: [],
    }));
    editionId = randomUUID();
    await ctx.handle.db
      .insertInto("album_editions")
      .values({
        id: editionId,
        album_group_identity_id: albumId,
        name: "Explicit nondefault",
        is_default: 0,
        disc_count: 1,
        external_release_id: null,
      })
      .execute();
    await music.addTracks(editionId, [
      { disc: 1, track: 1, title: "Catalog track", durationSeconds: 75 },
    ]);
    trackId = (
      await ctx.handle.db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .executeTakeFirstOrThrow()
    ).id;
    fileId = (
      await new FileAssetRepository(ctx.handle.db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      })
    ).id;
    await music.mapFileToTracks(fileId, [trackId]);
    probe.mockReset().mockResolvedValue(raw);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fixtureWorker?.stop();
    fixtureWorker = undefined;
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (
      dir &&
      path.dirname(dir) === path.resolve(tmpdir()) &&
      path.basename(dir).startsWith("mediarr-track-files-")
    )
      await rm(dir, { recursive: true, force: true });
  });
  it("reads exact nondefault track files without probing, writes or paths", async () => {
    const before = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
    const response = await view();
    expect(response.statusCode, response.body).toBe(200);
    const dto = musicTrackFilesSnapshotSchema.parse(response.json());
    expect(dto).toMatchObject({
      albumId,
      editionId,
      trackId,
      catalog: {
        artist: "Catalog artist",
        album: "Catalog album",
        title: "Catalog track",
        date: "2001",
        discNumber: 1,
        trackNumber: 1,
      },
      files: [
        { id: fileId, fileName: "alternate.flac", inspection: null, evidenceStatus: "unavailable" },
      ],
    });
    expect(response.body).not.toContain(source);
    expect(probe).not.toHaveBeenCalled();
    expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  });
  it("projects exact edition credits for an Observe viewer without changing legacy catalog or copy proofs", async () => {
    const db = ctx.handle.db;
    const before = musicTrackFilesSnapshotSchema.parse((await view()).json());
    const original = before.files[0];
    if (!original || original.id !== fileId || original.revision === null)
      throw new Error("Credits fixture requires its current original file and review revision");
    const proofUrl = `${base()}/${fileId}/title-copy?expectedRevision=${original.revision}`;
    const proof = (await app.inject({ url: proofUrl, headers })).json();
    const release = randomUUID(),
      group = randomUUID();
    await new IdentityRepository(db).setExternalAlias(albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: group,
    });
    const credits = {
      version: 1,
      releaseMbid: release,
      releaseGroupMbid: group,
      release: [{ name: "Various Artists", joinphrase: "", artistMbid: null }],
      tracks: [
        {
          disc: 1,
          track: 1,
          title: "Catalog track",
          recordingId: null,
          credits: [
            { name: "Singer One", joinphrase: " & ", artistMbid: null },
            { name: "Guest Two", joinphrase: "", artistMbid: randomUUID() },
          ],
        },
      ],
    };
    await db
      .updateTable("album_editions")
      .set({ external_release_id: release, artist_credits: JSON.stringify(credits) })
      .where("id", "=", editionId)
      .execute();
    const after = musicTrackFilesSnapshotSchema.parse((await view()).json());
    expect(after.artistCredits).toEqual({
      status: "recorded",
      release: credits.release,
      track: credits.tracks[0]!.credits,
    });
    expect(after.catalog).toEqual(before.catalog);
    // Credits without a recording ID refine this diagnostic only; every other file/tag field
    // (including revision, byte/source evidence and action authority) remains exactly unchanged.
    expect(after.files).toEqual(before.files.map((file) => {
      const comparison = file.musicBrainzTags;
      if (!comparison) throw new Error("Credits fixture requires an explicit MusicBrainz comparison");
      expect(comparison.reason).toBe("musicbrainz-evidence-missing");
      return { ...file, musicBrainzTags: { ...comparison, reason: "recording-identity-missing" } };
    }));
    expect((await app.inject({ url: proofUrl, headers })).json()).toEqual(proof);
    await runtime.mode.setObserve(true);
    await db.updateTable("users").set({ role: "user" }).execute();
    const inventory = await db.selectFrom("album_editions").selectAll().execute();
    const response = await view();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().artistCredits).toEqual(after.artistCredits);
    expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(inventory);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    if (name === "sqlite") {
      await sql`update album_editions set external_release_id = cast(${release} as blob) where id = ${editionId}`.execute(
        db
      );
      const blobRelease = await view();
      expect(blobRelease.statusCode, blobRelease.body).toBe(200);
      expect(blobRelease.json().artistCredits).toEqual({
        status: "invalid",
        release: null,
        track: null,
      });
      await db
        .updateTable("album_editions")
        .set({ external_release_id: release })
        .where("id", "=", editionId)
        .execute();
      await sql`update external_aliases set value = cast(${group} as blob) where identity_id = ${albumId} and namespace = 'album'`.execute(
        db
      );
      const blobGroup = await view();
      expect(blobGroup.statusCode, blobGroup.body).toBe(200);
      expect(blobGroup.json().artistCredits).toEqual({
        status: "invalid",
        release: null,
        track: null,
      });
    }
  });
  it("projects precision-aware album dates without changing catalog bytes or file proofs", async () => {
    const db = ctx.handle.db;
    const before = (await view()).json();
    const proofUrl = `${base()}/${fileId}/title-copy?expectedRevision=${before.files[0].revision}`;
    const proof = (await app.inject({ url: proofUrl, headers })).json();
    for (const [stored, expected] of [
      ["2001", "2001"],
      ["2001-04", "2001-04"],
      ["2001-04-07", "2001-04-07"],
      [null, null],
      ["2001-02-30", null],
      ["2001-nope", null],
      ["2002-04-07", null],
      ["x".repeat(4000), null],
    ] as const) {
      await db
        .updateTable("album_groups")
        .set({ first_release_date: stored })
        .where("identity_id", "=", albumId)
        .execute();
      const response = await view();
      expect(response.statusCode, response.body).toBe(200);
      const current = response.json();
      expect(current.albumFirstReleaseDate, String(stored)).toBe(expected);
      expect(current.catalog).toEqual(before.catalog);
      expect(current.files).toEqual(before.files);
      expect((await app.inject({ url: proofUrl, headers })).json()).toEqual(proof);
    }
    expect(probe).not.toHaveBeenCalled();
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("staged_derivations").selectAll().execute()).toEqual([]);
  });

  it("holds an uninspected title copy without probes, paths or mutation", async () => {
    const db = ctx.handle.db;
    const revision = (await view()).json().files[0].revision;
    const assets = await db.selectFrom("file_assets").selectAll().execute();
    const response = await app.inject({
      url: `${base()}/${fileId}/title-copy?expectedRevision=${revision}`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      albumId,
      editionId,
      trackId,
      fileId,
      expectedRevision: revision,
      status: "held",
      token: null,
      derivationId: null,
      originalRetained: true,
    });
    expect(response.body).not.toContain(source);
    expect(probe).not.toHaveBeenCalled();
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
    expect(await db.selectFrom("staged_derivations").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    const stale = await app.inject({
      url: `${base()}/${fileId}/title-copy?expectedRevision=${"a".repeat(64)}`,
      headers,
    });
    expect(stale.statusCode).toBe(409);
    const apply = await app.inject({
      method: "POST",
      url: `${base()}/${fileId}/title-copy`,
      headers,
      payload: { expectedRevision: revision, token: "b".repeat(64) },
    });
    expect(apply.statusCode).toBe(409);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  });
  it("refuses foreign and unavailable title-copy recovery before enqueueing", async () => {
    const db = ctx.handle.db;
    const response = await app.inject({
      method: "POST",
      url: `${base()}/${fileId}/title-copy/recover`,
      headers,
      payload: { derivationId: `flac-title-${"a".repeat(64)}` },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("staged_derivations").selectAll().execute()).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    for (const endpoint of ["title-copy", "title-copy/recover"]) {
      const denied = await app.inject({
        method: "POST",
        url: `${base()}/${fileId}/${endpoint}`,
        payload:
          endpoint === "title-copy"
            ? { expectedRevision: "a".repeat(64), token: "b".repeat(64) }
            : { derivationId: `flac-title-${"a".repeat(64)}` },
      });
      expect(denied.statusCode).toBe(401);
    }
  });
  it("projects stored original and copy lineage without probing or exposing internal paths", async () => {
    const db = ctx.handle.db;
    const stamp = new Date().toISOString(),
      id = `flac-title-${"d".repeat(64)}`;
    const derived = await new FileAssetRepository(db).upsertByPath({
      path: path.join(path.dirname(source), "derived.flac"),
      sizeBytes: 123,
    });
    await new MusicRepository(db).mapFileToTracks(derived.id, [trackId]);
    await db
      .insertInto("import_plans")
      .values({
        id,
        status: "completed",
        plan: "{}",
        correlation_id: id,
        created_at: stamp,
        updated_at: stamp,
        completed_at: stamp,
        error: null,
        op_count: 0,
      })
      .execute();
    await db
      .insertInto("staged_derivations")
      .values({
        id,
        kind: "flac_title",
        resource_ref: `album:${albumId}`,
        request_key: id,
        source_file_asset_id: fileId,
        active_source_file_asset_id: null,
        derived_file_asset_id: derived.id,
        copy_plan_id: id,
        placement_plan_id: null,
        stage_path: "/private/synthetic-stage",
        target_path: derived.path,
        placement_plan: null,
        intent: "{}",
        phase: "completed",
        revision: 7,
        execution_job_id: null,
        execution_owner: null,
        execution_token: null,
        execution_generation: null,
        created_identity: null,
        copy_receipt: null,
        sealed_evidence: null,
        placement_receipt: null,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: stamp,
      })
      .execute();
    const response = await view();
    expect(response.statusCode, response.body).toBe(200);
    const files = response.json().files;
    expect(files.find((file: { id: string }) => file.id === fileId).titleCopy).toEqual({
      role: "original",
      derivationId: id,
      originalFileId: fileId,
      status: "completed",
      canRecover: false,
      canRetire: false,
      revision: 7,
      retired: false,
      retainedBytes: null,
    });
    expect(files.find((file: { id: string }) => file.id === derived.id).titleCopy).toEqual({
      role: "copy",
      derivationId: id,
      originalFileId: fileId,
      status: "completed",
      canRecover: false,
      canRetire: false,
      revision: 7,
      retired: false,
      retainedBytes: null,
    });
    expect(response.body).not.toContain("private");
    expect(response.body).not.toContain(source);
    expect(probe).not.toHaveBeenCalled();
  });
  it
    .runIf(process.platform === "linux" && process.env.MEDIARR_FLAC_ACCEPTANCE === "1")
    .each([undefined, "tags"] as const)(
    "runs native inspected FLAC through reviewed copy (%s), distinct registration and immutable original",
    async (mode) => {
      const db = ctx.handle.db;
      const pcm = path.join(dir, "disposable.pcm");
      await writeFile(pcm, Buffer.alloc(44100 * 2 * 3));
      const encoded = await spawnFfmpeg("flac")(
        [
          "--silent",
          "--force",
          "--force-raw-format",
          "--endian=little",
          "--sign=signed",
          "--channels=2",
          "--bps=24",
          "--sample-rate=44100",
          "--padding=8192",
          "--tag=TITLE=Embedded title",
          "--tag=ARTIST=Embedded artist",
          "--tag=ALBUM=Embedded album",
          "--tag=DATE=2001-04",
          "--tag=TRACK=1/2",
          "--tag=DISC=1",
          `--output-name=${source}`,
          pcm,
        ],
        { timeoutMs: 10_000, maxOutputBytes: 64 * 1024 }
      );
      expect(encoded.code).toBe(0);
      await new FileAssetRepository(db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      });
      const realProbe = JSON.parse(raw);
      realProbe.format.duration = "1";
      probe.mockResolvedValue(JSON.stringify(realProbe));
      const originalBytes = await readFile(source);
      await complete();
      const originalAsset = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      const originalMappings = await db
        .selectFrom("track_file_mappings")
        .selectAll()
        .where("file_asset_id", "=", fileId)
        .execute();
      const revision = (await view())
        .json()
        .files.find((f: { id: string }) => f.id === fileId).revision;
      const previewResponse = await app.inject({
        url: `${base()}/${fileId}/title-copy?expectedRevision=${revision}${mode ? "&mode=tags" : ""}`,
        headers,
      });
      expect(previewResponse.statusCode, previewResponse.body).toBe(200);
      const preview = previewResponse.json();
      expect(preview.status, previewResponse.body).toBe("ready");
      const applied = await app.inject({
        method: "POST",
        url: `${base()}/${fileId}/title-copy`,
        headers,
        payload: { expectedRevision: revision, token: preview.token, ...(mode ? { mode } : {}) },
      });
      expect(applied.statusCode, applied.body).toBe(202);
      await runtime.engine.start();
      await vi.waitFor(
        async () => {
          const job = await runtime.engine.get(applied.json().jobId);
          expect(job?.status, job?.error ?? undefined).toBe("succeeded");
        },
        { timeout: 20_000, interval: 25 }
      );
      await runtime.engine.stop();
      const row = await db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", preview.derivationId)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        phase: "completed",
        source_file_asset_id: fileId,
        active_source_file_asset_id: null,
      });
      expect(row.derived_file_asset_id).not.toBe(fileId);
      expect(
        await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).toEqual(originalAsset);
      expect(
        await db
          .selectFrom("track_file_mappings")
          .selectAll()
          .where("file_asset_id", "=", fileId)
          .execute()
      ).toEqual(originalMappings);
      expect(await readFile(source)).toEqual(originalBytes);
      const derived = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", row.derived_file_asset_id!)
        .executeTakeFirstOrThrow();
      expect(derived.path).toBe(path.join(path.dirname(source), preview.proposedFileName));
      expect(derived.inode).not.toBe(originalAsset.inode);
      expect(JSON.parse(derived.media_info!).musicAudioInspection.tags.title).toBe("Catalog track");
      expect(JSON.parse(derived.media_info!).musicTitleCopy).not.toHaveProperty("partial");
      if (mode) {
        expect(row.kind).toBe("flac_tags");
        expect(JSON.parse(derived.media_info!).musicAudioInspection.tags).toMatchObject({
          album: "Catalog album",
          discNumber: 1,
          trackNumber: 1,
        });
        const nativeTags = await readFlacPreservation(derived.path);
        expect(nativeTags.comments!.entries).toEqual(
          expect.arrayContaining([
            "ALBUM=Catalog album",
            "DISCNUMBER=1",
            "TRACKNUMBER=1/2",
            "DATE=2001-04",
          ])
        );
      }
      expect(JSON.parse(derived.media_info!).musicAudioInspection.technical.bitsPerSample).toBe(24);
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.title-copied")
          .execute()
      ).toHaveLength(1);
      const after = await view();
      expect(after.statusCode, after.body).toBe(200);
      expect(after.json().files).toHaveLength(2);
      expect(after.body).not.toContain(dir);
    },
    30_000
  );
  it.runIf(process.platform === "linux" && process.env.MEDIARR_MP3_ACCEPTANCE === "1").each([
    { version: 3, padding: 1024, capacity: "sufficient" },
    { version: 4, padding: 1024, capacity: "sufficient" },
    { version: 3, padding: 0, capacity: "insufficient" },
  ])(
    "runs actual ID3v2.$version MP3 with $capacity fixed-layout headroom through guarded copy",
    async ({ version, padding }) => {
      const db = ctx.handle.db;
      source = source.replace(/\.flac$/, ".mp3");
      const encoded = await spawnFfmpeg("ffmpeg")(
        [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100",
          "-t",
          "1",
          "-c:a",
          "libmp3lame",
          "-id3v2_version",
          String(version),
          // The fixed-layout writer must fit UTF-16 replacement frames inside existing padding.
          "-metadata_header_padding",
          String(padding),
          "-metadata",
          "title=Old title",
          "-metadata",
          "album=Old album",
          "-metadata",
          "artist=First / Second",
          "-metadata",
          "album_artist=Album artist",
          "-metadata",
          "date=2020-02-03",
          "-metadata",
          "track=3/12",
          "-metadata",
          "disc=1/2",
          source,
        ],
        { timeoutMs: 20_000, maxOutputBytes: 64 * 1024 }
      );
      expect(encoded.code, encoded.stderr).toBe(0);
      await db.updateTable("file_assets").set({ path: source }).where("id", "=", fileId).execute();
      await new FileAssetRepository(db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      });
      const originalBytes = await readFile(source),
        originalProof = await readMp3Preservation(source);
      if (padding > 0) expect(originalProof.paddingBytes).toBe(padding);
      else {
        // FFmpeg 5 reserves its ten-byte minimum even when zero padding is requested.
        expect(originalProof.paddingBytes).toBe(10);
        await expect(
          planMp3TagEdit(originalProof, {
            title: "Catalog track",
            album: "Catalog album",
            discNumber: 1,
            trackNumber: 1,
          })
        ).rejects.toThrow("insufficient existing padding");
      }
      const probed = await spawnFfmpeg("ffprobe")(
        ["-v", "error", "-show_format", "-show_streams", "-of", "json", source],
        { timeoutMs: 20_000, maxOutputBytes: 1024 * 1024 }
      );
      expect(probed.code, probed.stderr).toBe(0);
      probe.mockResolvedValue(probed.stdout);
      await complete();
      const originalAsset = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      const revision = (await view()).json().files[0].revision;
      const mutationSnapshot = async () => ({
        assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        mappings: await db
          .selectFrom("track_file_mappings")
          .selectAll()
          .orderBy("file_asset_id")
          .orderBy("track_id")
          .execute(),
        derivations: await db.selectFrom("staged_derivations").selectAll().orderBy("id").execute(),
        plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
        operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
      });
      const heldSnapshot = padding === 0 ? await mutationSnapshot() : null;
      const response = await app.inject({
        url: `${base()}/${fileId}/title-copy?expectedRevision=${revision}&mode=mp3-tags`,
        headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      const preview = response.json();
      if (padding === 0) {
        expect(preview).toMatchObject({
          status: "held",
          reason: "Tag layout, padding or numbering totals require review",
          token: null,
          derivationId: null,
        });
        const refused = await app.inject({
          method: "POST",
          url: `${base()}/${fileId}/title-copy`,
          headers,
          payload: { expectedRevision: revision, token: "a".repeat(64), mode: "mp3-tags" },
        });
        expect(refused.statusCode, refused.body).toBe(409);
        expect(await mutationSnapshot()).toEqual(heldSnapshot);
        expect(await readFile(source)).toEqual(originalBytes);
        return;
      }
      expect(preview.status, response.body).toBe("ready");
      const queued = await app.inject({
        method: "POST",
        url: `${base()}/${fileId}/title-copy`,
        headers,
        payload: { expectedRevision: revision, token: preview.token, mode: "mp3-tags" },
      });
      expect(queued.statusCode, queued.body).toBe(202);
      await runtime.engine.start();
      try {
        await vi.waitFor(
          async () => {
            const job = await runtime.engine.get(queued.json().jobId);
            expect(job?.status, job?.error ?? undefined).toBe("succeeded");
          },
          { timeout: 30_000, interval: 25 }
        );
      } finally {
        await runtime.engine.stop();
      }
      const row = await db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", preview.derivationId)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        kind: "mp3_tags",
        phase: "completed",
        source_file_asset_id: fileId,
        active_source_file_asset_id: null,
      });
      const derived = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", row.derived_file_asset_id!)
        .executeTakeFirstOrThrow();
      const proof = await readMp3Preservation(derived.path);
      assertMp3TagsPreserved(originalProof, proof, {
        title: "Catalog track",
        album: "Catalog album",
        discNumber: 1,
        trackNumber: 1,
      });
      expect(derived.inode).not.toBe(originalAsset.inode);
      expect(await readFile(source)).toEqual(originalBytes);
      expect(
        await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).toEqual(originalAsset);
      expect(JSON.parse(derived.media_info!).musicAudioInspection.tags).toMatchObject({
        title: "Catalog track",
        album: "Catalog album",
        discNumber: 1,
        trackNumber: 1,
        trackTotal: 12,
      });
      expect((await view()).json().files).toHaveLength(2);
    }
  );
  it("does not record a mutation or authority decision during stored GET, including Observe", async () => {
    const db = ctx.handle.db;
    const snapshot = async () => ({
      settings: await db.selectFrom("app_settings").selectAll().execute(),
      events: await db.selectFrom("events").selectAll().execute(),
      jobs: await db.selectFrom("jobs").selectAll().execute(),
      assets: await db.selectFrom("file_assets").selectAll().execute(),
    });
    for (const observe of [false, true]) {
      await runtime.mode.setObserve(observe);
      const before = await snapshot();
      expect((await view()).statusCode).toBe(200);
      expect(await snapshot()).toEqual(before);
    }
  });
  it.each(["probe", "audit"])(
    "rejects a replaced root during %s despite unchanged source identity and bytes",
    async (stage) => {
      const root = path.join(dir, "music");
      const before = await sourceContentSnapshot(source);
      const containment = await captureTargetContainment(root, source);
      const assets = await ctx.handle.db.selectFrom("file_assets").selectAll().execute();
      const replaceRoot = async () => {
        const retired = path.join(dir, "retired-root");
        await fs.rename(root, retired);
        await mkdir(root);
        await fs.rename(path.join(retired, "album"), path.join(root, "album"));
        expect(await verifyTargetContainment(containment)).toBe(false);
        expect(await sourceContentSnapshot(source)).toEqual(before);
      };
      if (stage === "probe")
        probe.mockImplementationOnce(async () => {
          await replaceRoot();
          return raw;
        });
      else {
        const append = EventLog.prototype.append;
        vi.spyOn(EventLog.prototype, "append").mockImplementation(async function (
          this: EventLog,
          ...args: Parameters<EventLog["append"]>
        ) {
          const event = await append.apply(this, args);
          if (args[0] === "music.audio-analyzed") await replaceRoot();
          return event;
        });
      }
      await complete("failed");
      expect(probe).toHaveBeenCalledTimes(1);
      expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
      expect(
        await ctx.handle.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.audio-analyzed")
          .execute()
      ).toEqual([]);
    }
  );
  it.each([false, true])(
    "records sole-audio-stream tags with field-level precedence (container tags: %s)",
    async (withContainer) => {
      const answer = JSON.parse(raw);
      answer.format.tags = withContainer
        ? {
            TITLE: "Container title",
            ARTIST: "Container artist",
            ALBUM: "Container album",
            DATE: "2001",
            TRACK: "9/10",
          }
        : undefined;
      answer.streams[0].tags = {
        title: "Stream title",
        AUTHOR: "Stream artist",
        TRACKNUMBER: "2/3",
      };
      answer.streams.push({
        codec_type: "video",
        codec_name: "mjpeg",
        disposition: { attached_pic: 1 },
        tags: { TITLE: "Cover title", ARTIST: "Cover artist" },
      });
      probe.mockResolvedValueOnce(JSON.stringify(answer));
      await complete();
      expect(probe).toHaveBeenCalledTimes(1);
      expect((await view()).json().files[0].inspection.tags).toMatchObject({
        title: "Stream title",
        artist: "Stream artist",
        trackNumber: 2,
        trackTotal: 3,
        album: withContainer ? "Container album" : null,
        date: withContainer ? "2001" : null,
      });
    }
  );
  it.each([false, true])(
    "does not confuse stream album artist with track artist (container artist: %s)",
    async (hasArtist) => {
      const answer = JSON.parse(raw);
      answer.format.tags = hasArtist
        ? { ARTIST: "Actual track artist", ALBUM_ARTIST: "Container album artist" }
        : {};
      answer.streams[0].tags = { ALBUM_ARTIST: "Stream album artist" };
      probe.mockResolvedValueOnce(JSON.stringify(answer));
      await complete();
      expect(probe).toHaveBeenCalledTimes(1);
      expect((await view()).json().files[0].inspection.tags).toMatchObject({
        artist: hasArtist ? "Actual track artist" : null,
        albumArtist: "Stream album artist",
      });
    }
  );
  it("refuses a same-size same-inode rewrite predating the first capture", async () => {
    const bytes = await readFile(source);
    await writeFile(source, Buffer.alloc(bytes.length, 65));
    const changed = new Date(Date.now() + 5000);
    await utimes(source, changed, changed);
    await complete("failed");
    expect(probe).not.toHaveBeenCalled();
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("media_info")
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).media_info
    ).toBeNull();
  });
  it("rechecks authority after bulk hashing and before starting the probe", async () => {
    const original = fs.open;
    let changed = false;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await original(...args);
      if (args[0] === source && !changed) {
        changed = true;
        await runtime.mode.setObserve(true);
      }
      return handle;
    });
    await complete("failed");
    expect(changed).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });
  it("rechecks queued job proof after the final grant", async () => {
    const revision = (await view()).json().files[0].revision;
    const original = runtime.authorizeDatabaseMutation;
    let changed = false;
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
      const grant = await original(trx, op);
      const queued = await trx
        .selectFrom("jobs")
        .select("id")
        .where("type", "=", "music.audio-analyze")
        .executeTakeFirst();
      if (queued) {
        changed = true;
        await trx.updateTable("jobs").set({ payload: "{}" }).where("id", "=", queued.id).execute();
      }
      return grant;
    });
    expect((await queue(revision)).statusCode).toBe(409);
    expect(changed).toBe(true);
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  });
  it("holds a file mapped to multiple tracks", async () => {
    const music = new MusicRepository(ctx.handle.db);
    // addTracks intentionally does not replace an already populated edition.
    const second = randomUUID();
    const existing = await ctx.handle.db
      .selectFrom("tracks")
      .selectAll()
      .where("id", "=", trackId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .insertInto("tracks")
      .values({ ...existing, id: second, track_number: 2 })
      .execute();
    await music.mapFileToTracks(fileId, [second]);
    expect((await view()).json().files[0].access.canAnalyze).toBe(false);
  });
  it("holds incomplete canonical physical identity", async () => {
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ mtime: null })
      .where("id", "=", fileId)
      .execute();
    expect((await view()).json().files[0].access.canAnalyze).toBe(false);
  });
  it("keeps unchanged audio inspection recorded after an unrelated integrity update", async () => {
    await complete();
    const file = await ctx.handle.db
      .selectFrom("file_assets")
      .select("media_info")
      .where("id", "=", fileId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .updateTable("file_assets")
      .set({
        media_info: JSON.stringify({
          ...JSON.parse(file.media_info!),
          integrity: { revision: "new" },
        }),
        updated_at: new Date(Date.now() + 5000).toISOString(),
      })
      .where("id", "=", fileId)
      .execute();
    expect((await view()).json().files[0].evidenceStatus).toBe("recorded");
  });
  it("globally orders track sizes before pagination, with stable ties and unknowns last", async () => {
    const db = ctx.handle.db;
    await db.updateTable("file_assets").set({ size_bytes: -1 }).where("id", "=", fileId).execute();
    const assets = [];
    for (const size of [100, 0, 9, 9]) {
      const added = await new FileAssetRepository(db).upsertByPath({
        path: path.join(dir, `sort-${randomUUID()}.flac`),
        sizeBytes: size,
      });
      await new MusicRepository(db).mapFileToTracks(added.id, [trackId]);
      assets.push({ id: added.id, size });
    }
    const before = await db.selectFrom("file_assets").selectAll().execute();
    for (const sort of ["size-asc", "size-desc"] as const) {
      const expected = [...assets]
        .sort(
          (a, b) =>
            (sort === "size-asc" ? a.size - b.size : b.size - a.size) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        )
        .map((x) => x.id)
        .concat(fileId);
      const seen = [];
      for (let offset = 0; offset < expected.length; offset += 2) {
        const response = await app.inject({
          url: `${base()}?sort=${sort}&offset=${offset}&limit=2`,
          headers,
        });
        expect(response.statusCode, response.body).toBe(200);
        const dto = musicTrackFilesSnapshotSchema.parse(response.json());
        expect(dto.page).toEqual({
          offset,
          limit: 2,
          sort,
          total: expected.length,
          hasMore: offset + dto.files.length < expected.length,
        });
        seen.push(...dto.files.map((f) => f.id));
        expect(dto.files).toHaveLength(Math.min(2, expected.length - offset));
        if (offset === 4) expect(dto.files[0]!.sizeBytes).toBeNull();
      }
      expect(seen).toEqual(expected);
    }
    expect(probe).not.toHaveBeenCalled();
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  });
  it("rejects invalid track-file size sort names", async () => {
    expect((await app.inject({ url: `${base()}?sort=arbitrary`, headers })).statusCode).toBe(400);
  });
  it("paginates only exact track files and rejects foreign scope or injected writes", async () => {
    const music = new MusicRepository(ctx.handle.db);
    for (let i = 0; i < 2; i++) {
      const added = await new FileAssetRepository(ctx.handle.db).upsertByPath({
        path: path.join(dir, `extra-${i}.flac`),
        sizeBytes: i,
      });
      await music.mapFileToTracks(added.id, [trackId]);
    }
    const first = (await app.inject({ url: `${base()}?offset=0&limit=2`, headers })).json();
    const second = (await app.inject({ url: `${base()}?offset=2&limit=2`, headers })).json();
    expect(first.page).toEqual({ offset: 0, limit: 2, sort: "default", total: 3, hasMore: true });
    expect(second.page).toEqual({ offset: 2, limit: 2, sort: "default", total: 3, hasMore: false });
    expect(new Set([...first.files, ...second.files].map((f) => f.id)).size).toBe(3);
    expect(
      (await app.inject({ url: base().replace(editionId, randomUUID()), headers })).statusCode
    ).toBe(404);
    expect((await app.inject({ url: `${base()}?limit=101`, headers })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${base()}/${fileId}/analyze`,
          headers,
          payload: { expectedRevision: "a".repeat(64), path: source },
        })
      ).statusCode
    ).toBe(400);
  });
  it.each(["viewer", "Observe", "unknown mode"])(
    "reads but refuses %s analysis without a job",
    async (kind) => {
      const revision = (await view()).json().files[0].revision;
      if (kind === "viewer")
        await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
      else if (kind === "Observe") await runtime.mode.setObserve(true);
      else
        await ctx.handle.db
          .updateTable("app_settings")
          .set({ value: "future-mode" })
          .where("key", "=", "runtime.mode")
          .execute();
      const response = await view();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().files[0].access.canAnalyze).toBe(false);
      expect((await queue(revision)).statusCode).toBe(kind === "viewer" ? 403 : 503);
      expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    }
  );
  it("reuses only a live exact request and permits an explicit retry after failure", async () => {
    const revision = (await view()).json().files[0].revision;
    const first = await queue(revision),
      second = await queue(revision);
    expect(first.statusCode, first.body).toBe(202);
    expect(second.json()).toMatchObject({ jobId: first.json().jobId, disposition: "reused" });
    await ctx.handle.db
      .updateTable("jobs")
      .set({ status: "failed" })
      .where("id", "=", first.json().jobId)
      .execute();
    const next = await queue(revision);
    expect(next.statusCode, next.body).toBe(202);
    expect(next.json().jobId).not.toBe(first.json().jobId);
    await ctx.handle.db
      .updateTable("tracks")
      .set({ title: "Changed" })
      .where("id", "=", trackId)
      .execute();
    expect((await queue(revision)).statusCode).toBe(409);
  });
  it.each(["role", "Observe"])(
    "rolls back enqueue on %s revoked by the final grant",
    async (kind) => {
      const revision = (await view()).json().files[0].revision;
      const original = runtime.authorizeDatabaseMutation;
      let calls = 0;
      vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
        const grant = await original(trx, op);
        if (++calls === 2) {
          if (kind === "role") await trx.updateTable("users").set({ role: "user" }).execute();
          else
            await trx
              .updateTable("app_settings")
              .set({ value: "1" })
              .where("key", "=", "runtime.denyAllSideEffects")
              .execute();
        }
        return grant;
      });
      expect((await queue(revision)).statusCode).toBe(kind === "role" ? 403 : 503);
      expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    }
  );
  it.each(["missing", "postprocessor", "shared object", "pending import", "active rename"])(
    "holds %s without probing",
    async (kind) => {
      const db = ctx.handle.db;
      if (kind === "missing")
        await db
          .updateTable("file_assets")
          .set({ missing_since: new Date().toISOString() })
          .where("id", "=", fileId)
          .execute();
      else if (kind === "postprocessor")
        await db
          .updateTable("file_assets")
          .set({ post_processing_until: new Date(Date.now() + 60000).toISOString() })
          .where("id", "=", fileId)
          .execute();
      else if (kind === "shared object")
        await db
          .updateTable("file_assets")
          .set({ link_count: 2 })
          .where("id", "=", fileId)
          .execute();
      else {
        const id = randomUUID(),
          now = new Date().toISOString();
        await db
          .insertInto("import_plans")
          .values({
            id,
            status: "planned",
            plan: "{}",
            correlation_id: randomUUID(),
            created_at: now,
            updated_at: now,
            completed_at: null,
            error: null,
            op_count: 0,
          })
          .execute();
        if (kind === "pending import")
          await db
            .insertInto("music_import_fulfillments")
            .values({
              plan_id: id,
              transfer_id: randomUUID(),
              edition_id: editionId,
              track_id: trackId,
              payload: "{}",
              status: "pending",
              file_asset_id: null,
              created_at: now,
              completed_at: null,
            })
            .execute();
        else
          await db
            .insertInto("rename_operations")
            .values({
              plan_id: id,
              resource_ref: `album:${albumId}`,
              file_asset_id: fileId,
              active_file_asset_id: fileId,
              payload: "{}",
              status: "planned",
              actor_id: "fixture",
              error: null,
              created_at: now,
              updated_at: now,
            })
            .execute();
      }
      const response = await view();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().files[0].access.canAnalyze).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    }
  );
  it.each(["role", "Observe", "job payload", "source", "mapping", "integrity"])(
    "rejects late %s drift during the single probe",
    async (kind) => {
      const db = ctx.handle.db;
      const bytes = await readFile(source);
      probe.mockImplementationOnce(async () => {
        if (kind === "role") await db.updateTable("users").set({ role: "user" }).execute();
        else if (kind === "Observe") await runtime.mode.setObserve(true);
        else if (kind === "job payload")
          await db
            .updateTable("jobs")
            .set({ payload: "{}" })
            .where("type", "=", "music.audio-analyze")
            .execute();
        else if (kind === "source") await writeFile(source, Buffer.alloc(bytes.length, 66));
        else if (kind === "mapping")
          await db.deleteFrom("track_file_mappings").where("file_asset_id", "=", fileId).execute();
        else
          await db
            .updateTable("file_assets")
            .set({ media_info: JSON.stringify({ integrity: { fresh: true } }) })
            .where("id", "=", fileId)
            .execute();
        return raw;
      });
      await complete("failed");
      const file = await db
        .selectFrom("file_assets")
        .select("media_info")
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      expect(
        file.media_info ? JSON.parse(file.media_info).musicAudioInspection : undefined
      ).toBeUndefined();
      if (kind === "integrity")
        expect(JSON.parse(file.media_info!)).toEqual({ integrity: { fresh: true } });
      if (kind !== "source") expect(await readFile(source)).toEqual(bytes);
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.audio-analyzed")
          .execute()
      ).toEqual([]);
    }
  );
  it("rolls back the inspection if its transactional audit fails", async () => {
    const append = EventLog.prototype.append;
    vi.spyOn(EventLog.prototype, "append").mockImplementation(function (
      this: EventLog,
      type,
      ...args
    ) {
      if (type === "music.audio-analyzed") throw new Error("Synthetic audit failure");
      return append.call(this, type, ...args);
    });
    await complete("failed");
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("media_info")
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).media_info
    ).toBeNull();
  });
  it.each(["media_info", "mtime", "device_id", "inode", "size_bytes", "link_count"])(
    "bounds %s before driver hydration",
    async (column) => {
      if (name !== "sqlite" && ["size_bytes", "link_count"].includes(column)) return;
      const db = ctx.handle.db,
        // Native device/inode values are decimal stat BigInts. The reader's explicit limit is
        // 64 bytes; 65 digits tests rejection before hydration while fitting PostgreSQL's new
        // file_assets_native_namespace index. A megabyte identifier cannot reach this reader
        // through that index. Keep the original megabyte probes for the non-indexed columns.
        huge = name === "postgres" && ["device_id", "inode"].includes(column)
          ? "9".repeat(65)
          : "x".repeat(1_100_000);
      await sql`update file_assets set ${sql.ref(column)} = ${huge} where id = ${fileId}`.execute(
        db
      );
      const rows: unknown[] = [];
      const inspected = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          rows.push(...result.rows);
          return result;
        },
      });
      const actorUserId = (await db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
      const result = await getMusicTrackFiles(inspected, runtime, {
        albumId,
        editionId,
        trackId,
        actorUserId,
      });
      expect(result.files[0]?.access.canAnalyze).toBe(false);
      expect(JSON.stringify(rows)).not.toContain(huge);
    }
  );
  it("serializes concurrent exact requests to one durable job", async () => {
    const revision = (await view()).json().files[0].revision;
    const [a, b] = await Promise.all([queue(revision), queue(revision)]);
    expect(a.statusCode, a.body).toBe(202);
    expect(b.statusCode, b.body).toBe(202);
    expect(a.json().jobId).toBe(b.json().jobId);
    expect(
      await ctx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where("type", "=", "music.audio-analyze")
        .execute()
    ).toHaveLength(1);
  });
  it.each(["cancel", "lease", "generation", "resource"])(
    "rejects retired %s before any probe with a real job context",
    async (kind) => {
      const db = ctx.handle.db;
      let settled = false;
      const worker = (fixtureWorker = new JobEngine(db, {
        pollMs: 20,
        governor: runtime.governor,
      }));
      worker.registerHandler("music.audio-analyze", async (job) => {
        try {
          if (kind === "cancel")
            await db
              .updateTable("jobs")
              .set({ cancel_requested: 1 })
              .where("id", "=", job.jobId)
              .execute();
          else if (kind === "lease")
            await db
              .updateTable("jobs")
              .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
              .where("id", "=", job.jobId)
              .execute();
          else if (kind === "generation")
            await db
              .updateTable("jobs")
              .set({ execution_generation: sql`execution_generation + 1` })
              .where("id", "=", job.jobId)
              .execute();
          else
            await db
              .updateTable("jobs")
              .set({ resource_ref: `album:${randomUUID()}` })
              .where("id", "=", job.jobId)
              .execute();
          await expect(executeMusicAudioAnalysis(db, runtime, job, probe)).rejects.toThrow();
        } finally {
          settled = true;
        }
      });
      expect((await queue((await view()).json().files[0].revision)).statusCode).toBe(202);
      await worker.start();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 15000 });
      await worker.stop();
      expect(probe).not.toHaveBeenCalled();
      expect(
        (
          await db
            .selectFrom("file_assets")
            .select("media_info")
            .where("id", "=", fileId)
            .executeTakeFirstOrThrow()
        ).media_info
      ).toBeNull();
    }
  );
  it.each(["role", "Observe", "cancel", "lease", "generation", "resource"])(
    "rolls back final %s drift after writing the audit, before commit",
    async (kind) => {
      const db = ctx.handle.db;
      let finalAuditReached = false,
        settled = false;
      const worker = (fixtureWorker = new JobEngine(db, {
        pollMs: 20,
        governor: runtime.governor,
      }));
      worker.registerHandler("music.audio-analyze", async (job) => {
        try {
          await expect(
            executeMusicAudioAnalysis(
              db,
              {
                ...runtime,
                authorizeDatabaseMutation: async (trx, op) => {
                  const grant = await runtime.authorizeDatabaseMutation(trx, op);
                  const audit = await trx
                    .selectFrom("events")
                    .select("id")
                    .where("type", "=", "music.audio-analyzed")
                    .where("correlation_id", "=", job.correlationId)
                    .executeTakeFirst();
                  if (audit) {
                    finalAuditReached = true;
                    if (kind === "role")
                      await trx.updateTable("users").set({ role: "user" }).execute();
                    else if (kind === "Observe")
                      await trx
                        .updateTable("app_settings")
                        .set({ value: "1" })
                        .where("key", "=", "runtime.denyAllSideEffects")
                        .execute();
                    else if (kind === "cancel")
                      await trx
                        .updateTable("jobs")
                        .set({ cancel_requested: 1 })
                        .where("id", "=", job.jobId)
                        .execute();
                    else if (kind === "lease")
                      await trx
                        .updateTable("jobs")
                        .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
                        .where("id", "=", job.jobId)
                        .execute();
                    else if (kind === "generation")
                      await trx
                        .updateTable("jobs")
                        .set({ execution_generation: sql`execution_generation + 1` })
                        .where("id", "=", job.jobId)
                        .execute();
                    else
                      await trx
                        .updateTable("jobs")
                        .set({ resource_ref: `album:${randomUUID()}` })
                        .where("id", "=", job.jobId)
                        .execute();
                  }
                  return grant;
                },
              },
              job,
              probe
            )
          ).rejects.toThrow();
        } finally {
          settled = true;
        }
      });
      expect((await queue((await view()).json().files[0].revision)).statusCode).toBe(202);
      await worker.start();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 15000 });
      await worker.stop();
      expect(finalAuditReached).toBe(true);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(
        (
          await db
            .selectFrom("file_assets")
            .select("media_info")
            .where("id", "=", fileId)
            .executeTakeFirstOrThrow()
        ).media_info
      ).toBeNull();
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.audio-analyzed")
          .execute()
      ).toEqual([]);
    }
  );
  it("analyzes a real imported then reviewed-renamed file without modifying immutable receipts", async () => {
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Receipt artist" });
    const album = await music.addAlbum(artist, {
      title: "Receipt album",
      tracks: [{ disc: 1, track: 1, title: "Verified Track", durationSeconds: 75 }],
    });
    albumId = album.albumId;
    editionId = album.editionId;
    trackId = album.trackIds[0]!;
    const downloads = path.join(dir, "downloads");
    await mkdir(path.join(downloads, "batch"), { recursive: true });
    await writeFile(
      path.join(downloads, "batch", "01 Verified Track.flac"),
      "fLaC disposable real import receipt fixture"
    );
    const input = {
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      transferId: randomUUID(),
      binding: await captureMusicImportBinding(db, albumId),
      completedPath: "batch",
      policy: { requireLossless: true, preserveSource: false },
    };
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: path.join(dir, "music"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
      ffprobeRunner: async () => raw,
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.track-inspection"),
    });
    expect(await importer.importAlbumTransfer(input)).toMatchObject({ status: "imported" });
    fileId = (
      await db
        .selectFrom("music_import_fulfillments")
        .select("file_asset_id")
        .where("edition_id", "=", editionId)
        .executeTakeFirstOrThrow()
    ).file_asset_id!;
    const receipt = async () => ({
      intents: await db.selectFrom("music_import_fulfillments").selectAll().execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      steps: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      links: await db.selectFrom("track_file_mappings").selectAll().orderBy("track_id").execute(),
    });
    await db
      .insertInto("app_settings")
      .values({
        key: "naming.trackFile",
        value: "{Title} - Inspected",
        updated_at: new Date().toISOString(),
      })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "{Title} - Inspected" }))
      .execute();
    const reviewed = await app.inject({
      url: `/api/v1/library/rename-review?resourceRef=album:${albumId}&fileAssetId=${fileId}`,
      headers,
    });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const renamed = await app.inject({
      method: "POST",
      url: "/api/v1/library/rename-apply",
      headers,
      payload: {
        resourceRef: `album:${albumId}`,
        fileAssetId: fileId,
        token: reviewed.json().token,
      },
    });
    expect(renamed.statusCode, renamed.body).toBe(202);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const job = await runtime.engine.get(renamed.json().jobId);
        expect(job?.status, job?.error ?? undefined).toBe("succeeded");
      },
      { timeout: 15000 }
    );
    await runtime.engine.stop();
    const before = await receipt();
    source = (
      await db
        .selectFrom("file_assets")
        .select("path")
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow()
    ).path;
    const identity = await statIdentity(source),
      bytes = await readFile(source);
    await complete();
    expect(await receipt()).toEqual(before);
    expect(await statIdentity(source)).toEqual(identity);
    expect(await readFile(source)).toEqual(bytes);
    expect(await importer.importAlbumTransfer(input)).toMatchObject({ status: "imported" });
    expect(await receipt()).toEqual(before);
  });
  it("queues an explicit analysis through the durable job engine and preserves unrelated evidence", async () => {
    const original = { integrity: { status: "retained" }, custom: { unchanged: true } };
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify(original) })
      .where("id", "=", fileId)
      .execute();
    const response = await queue((await view()).json().files[0].revision);
    expect(response.statusCode, response.body).toBe(202);
    const jobId = response.json().jobId as string;
    await runtime.engine.start();
    await vi.waitFor(
      async () => expect((await runtime.engine.get(jobId))?.status).toBe("succeeded"),
      { timeout: 15000, interval: 20 }
    );
    await runtime.engine.stop();
    const file = await ctx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", fileId)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(file.media_info!)).toMatchObject({
      ...original,
      musicAudioInspection: {
        version: 1,
        tags: {
          title: "Embedded title",
          artist: "Embedded artist",
          date: "2001-04",
          trackNumber: 1,
          trackTotal: 2,
        },
        technical: { sampleRate: 44100, bitsPerSample: 24 },
      },
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect((await view()).json().files[0].evidenceStatus).toBe("recorded");
  });
  it.each([3, 4])(
    "connects ID3v2.%s proof to analysis, mode-bound review and safe platform admission",
    async (version) => {
      const db = ctx.handle.db;
      source = source.replace(/\.flac$/, ".mp3");
      const bytes = await mp3Fixture(version);
      await writeFile(source, bytes, { flag: "wx" });
      await db.updateTable("file_assets").set({ path: source }).where("id", "=", fileId).execute();
      await new FileAssetRepository(db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      });
      probe.mockResolvedValue(
        JSON.stringify({
          format: {
            format_name: "mp3",
            duration: "1",
            bit_rate: "192000",
            tags: {
              title: "Old title",
              album: "Old album",
              artist: "First / Second",
              album_artist: "Album artist",
              track: "3/12",
              disc: "1/2",
            },
          },
          streams: [{ codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 2 }],
        })
      );
      const before = await sourceContentSnapshot(source);
      await complete();
      const asset = await db
        .selectFrom("file_assets")
        .select("media_info")
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      const info = JSON.parse(asset.media_info!);
      expect(info.musicMp3TagCopyReview).toMatchObject({
        version: 3,
        codec: "mp3",
        tags: { title: "Catalog track", album: "Catalog album", discNumber: 1, trackNumber: 1 },
        source: before,
      });
      expect(info.musicFlacTagCopyReview).toBeNull();
      const revision = (await view()).json().files[0].revision;
      const response = await app.inject({
        url: `${base()}/${fileId}/title-copy?expectedRevision=${revision}&mode=mp3-tags`,
        headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        mode: "mp3-tags",
        originalFileName: "alternate.mp3",
        audio: { bitsPerSample: null },
        tags: {
          current: { title: "Old title", album: "Old album", discNumber: 1, trackNumber: 3 },
        },
      });
      expect(response.body).not.toContain(dir);
      const actorUserId = (await db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
      const target = { albumId, editionId, trackId, fileId, actorUserId };
      const candidate = await readMusicTitleCopyCandidate(db, runtime, {
        ...target,
        mode: "mp3-tags",
      });
      const legacy = await readMusicTitleCopyCandidate(db, runtime, target);
      expect(candidate.token).not.toBe(legacy.token);
      const stripped = await app.inject({
        method: "POST",
        url: `${base()}/${fileId}/title-copy`,
        headers,
        payload: { expectedRevision: revision, token: candidate.token },
      });
      expect(stripped.statusCode).toBe(409);
      if (process.platform !== "linux") {
        expect(response.json().status).toBe("held");
        const apply = await app.inject({
          method: "POST",
          url: `${base()}/${fileId}/title-copy`,
          headers,
          payload: { expectedRevision: revision, token: candidate.token, mode: "mp3-tags" },
        });
        expect(apply.statusCode).toBe(409);
      }
      expect(await readFile(source)).toEqual(bytes);
      expect(await sourceContentSnapshot(source)).toEqual(before);
    }
  );
  it("records a bounded title-copy witness during explicit analysis without changing original bytes", async () => {
    const integer = (value: number) => {
      const data = Buffer.alloc(4);
      data.writeUInt32LE(value);
      return data;
    };
    const block = (kind: number, data: Buffer) => {
      const header = Buffer.alloc(4);
      header[0] = kind;
      header.writeUIntBE(data.length, 1, 3);
      return Buffer.concat([header, data]);
    };
    const info = Buffer.alloc(34);
    info.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (23n << 36n) | 3307500n, 10);
    const vendor = Buffer.from("synthetic framing fixture"),
      tag = Buffer.from("TITLE=Embedded title");
    const comments = Buffer.concat([
      integer(vendor.length),
      vendor,
      integer(1),
      integer(tag.length),
      tag,
    ]);
    const bytes = Buffer.concat([
      Buffer.from("fLaC"),
      block(0, info),
      block(4, comments),
      block(129, Buffer.alloc(4096)),
      Buffer.from("framing fixture, not native codec acceptance"),
    ]);
    await writeFile(source, bytes);
    await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: source,
      ...(await statIdentity(source)),
    });
    const before = await sourceContentSnapshot(source);
    await complete();
    const asset = await ctx.handle.db
      .selectFrom("file_assets")
      .select("media_info")
      .where("id", "=", fileId)
      .executeTakeFirstOrThrow();
    const review = JSON.parse(asset.media_info!).musicFlacTitleCopyReview;
    expect(review).toMatchObject({
      version: 1,
      title: "Catalog track",
      source: {
        sha256: before.sha256,
        mtimeNs: before.mtimeNs,
        ctimeNs: before.ctimeNs,
        identity: before.identity,
      },
    });
    expect(Buffer.byteLength(JSON.stringify(review))).toBeLessThan(2048);
    expect(JSON.parse(asset.media_info!).musicFlacTagCopyReview).toMatchObject({
      version: 2,
      tags: { title: "Catalog track", album: "Catalog album", discNumber: 1, trackNumber: 1 },
      source: review.source,
    });
    const revision = (await view()).json().files[0].revision;
    const tagPreview = await app.inject({
      url: `${base()}/${fileId}/title-copy?expectedRevision=${revision}&mode=tags`,
      headers,
    });
    expect(tagPreview.statusCode, tagPreview.body).toBe(200);
    expect(tagPreview.json()).toMatchObject({
      mode: "tags",
      tags: {
        proposed: { title: "Catalog track", album: "Catalog album", discNumber: 1, trackNumber: 1 },
      },
    });
    const actorUserId = (
      await ctx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()
    ).id;
    const target = { albumId, editionId, trackId, fileId, actorUserId };
    const legacyCandidate = await readMusicTitleCopyCandidate(ctx.handle.db, runtime, target);
    const tagCandidate = await readMusicTitleCopyCandidate(ctx.handle.db, runtime, {
      ...target,
      mode: "tags",
    });
    expect(legacyCandidate.token).not.toBe(tagCandidate.token);
    const strippedApply = await app.inject({
      method: "POST",
      url: `${base()}/${fileId}/title-copy`,
      headers,
      payload: { expectedRevision: revision, token: tagCandidate.token },
    });
    expect(strippedApply.statusCode).toBe(409);
    expect(await ctx.handle.db.selectFrom("staged_derivations").selectAll().execute()).toEqual([]);
    expect(JSON.parse(asset.media_info!).musicFlacTitleCopyContainment).toEqual(
      await captureTargetContainment(path.join(dir, "music"), source)
    );
    expect(await sourceContentSnapshot(source)).toEqual(before);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
