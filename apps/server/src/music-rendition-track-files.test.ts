import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "@mediarr/config";
import { musicTrackFilesSnapshotSchema, type MusicEditionCredits } from "@mediarr/contracts";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  IdentityRepository,
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import {
  OwnershipGraph,
  statIdentity,
  RemotePathMapper,
  sourceContentSnapshot,
  planImport,
  ImportExecutor,
  captureTargetContainment,
  partialPathFor,
  StagedDerivationJournal,
  readMusicReceiptChain,
  readFlacPreservation,
  assertFlacTagsPreserved,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureMusicRenditionBinding, SoulseekMusicImport } from "@mediarr/soulseek";
import { EventLog, JobEngine } from "@mediarr/jobs";
import { spawnFfmpeg } from "@mediarr/audiobooks";
import {
  executeMusicAudioAnalysis,
  admitMusicTrackFileWrite,
  authorizeMusicTrackFileMutation,
} from "./services/musicTrackFiles.js";
import { readMusicRenditionFileProof } from "./services/musicRename.js";
import {
  musicTitleCopyJobSchema,
  proposedMusicTagCopyName,
} from "./services/musicTitleCopyContracts.js";
import {
  createMusicRenditionStageOwnership,
  assertStoppedMusicRenditionExecution,
} from "./services/musicRenditionStageOwnership.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createSession } from "./services/sessions.js";

const uuid = z.string().uuid();
const reviewSchema = z
  .object({
    version: z.literal(1),
    actorUserId: uuid,
    target: z
      .object({
        albumIdentityId: uuid,
        editionId: uuid,
        representationId: uuid,
        trackId: uuid,
        fileAssetId: uuid,
      })
      .strict(),
    root: z.object({ id: uuid, label: z.string().min(1).max(64) }).strict(),
    catalog: musicTrackFilesSnapshotSchema.shape.catalog,
    artistCredits: musicTrackFilesSnapshotSchema.shape.artistCredits,
    file: musicTrackFilesSnapshotSchema.shape.files.element,
  })
  .strict();

describe.each(await testDialects())("scoped Music rendition audio review [$name]", ({ create }) => {
  const tempPrefix = "mediarr-rendition-audio-review-";
  const absoluteTempRoot = path.resolve(tmpdir());
  const bytes = Buffer.from("unclassified disposable bytes; suffix is not audio evidence");
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let folder: string, source: string, actorId: string, rootId: string;
  let albumId: string, editionId: string, representationId: string, trackId: string;
  let fileAssetId: string, headers: { cookie: string };

  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(absoluteTempRoot, tempPrefix));
    const db = ctx.handle.db;
    const now = new Date().toISOString();
    actorId = randomUUID();
    await db
      .insertInto("users")
      .values({
        id: actorId,
        username: "rendition-audio-fixture",
        password_hash: "not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const music = new MusicRepository(db);
    const artistId = await music.createArtist({ name: "Audio review artist" });
    const album = await music.addAlbum(artistId, {
      title: "Audio review album",
      tracks: [{ disc: 1, track: 1, title: "Unclassified track", durationSeconds: 60 }],
    });
    albumId = album.albumId;
    editionId = album.editionId;
    trackId = album.trackIds[0]!;
    const root = path.join(folder, "private-slot-root");
    const canonicalRoot = path.join(folder, "canonical-music");
    await mkdir(root);
    await mkdir(canonicalRoot);
    rootId = await new RootFolderRepository(db).create({
      domain: "music",
      label: "Archive",
      path: root,
    });
    const audioTarget = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Audio review profile",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          qualityProfileId: null,
          rootFolderId: rootId,
          clientTag: "archive",
          required: true,
          audioTarget,
        },
      ],
    });
    representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        profile_id: profileId,
        root_folder_id: rootId,
        slot_key: "flac",
        audio_target: JSON.stringify(audioTarget),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: now,
      })
      .execute();
    source = path.join(root, "unclassified.flac");
    await writeFile(source, bytes);
    const file = await new FileAssetRepository(db).upsertByPath({
      path: source,
      ...(await statIdentity(source)),
    });
    fileAssetId = file.id;
    await new OwnershipGraph(db).ingestLibraryFile(fileAssetId, source);
    await db
      .insertInto("music_representation_files")
      .values({
        representation_id: representationId,
        edition_id: editionId,
        track_id: trackId,
        file_asset_id: fileAssetId,
      })
      .execute();
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: folder,
      MEDIARR_LOG_LEVEL: "fatal",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: canonicalRoot } };
    runtime = createRuntime(db, { dataDir: folder, appConfig: config });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(folder, "no-web"),
    });
    await app.ready();
    await runtime.mode.setObserve(false);
    const session = await createSession(db, actorId, {});
    headers = { cookie: `mediarr_session=${app.signCookie(session.token)}` };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (folder) {
      const resolved = path.resolve(folder);
      if (
        path.dirname(resolved) !== absoluteTempRoot ||
        !path.basename(resolved).startsWith(tempPrefix)
      )
        throw new Error("Unsafe rendition audio fixture cleanup");
      await rm(resolved, { recursive: true, force: true });
    }
  });

  const base = () =>
    `/api/v1/music/albums/${albumId}/representations/${representationId}/tracks/${trackId}`;
  const target = () => ({
    albumIdentityId: albumId,
    editionId,
    representationId,
    trackId,
    fileAssetId,
  });
  const reviewPath = () =>
    `${base()}/audio-review?${new URLSearchParams({ editionId, fileAssetId })}`;
  const analysisIntent = () => ({
    version: 1,
    editionId,
    fileAssetId,
    expectedActorUserId: actorId,
    expectedRevision: "a".repeat(64),
  });

  async function inventory() {
    const db = ctx.handle.db;
    return {
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      steps: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
      derivations: await db.selectFrom("staged_derivations").selectAll().orderBy("id").execute(),
      artifactHolds: await db
        .selectFrom("staged_derivation_artifact_holds")
        .selectAll()
        .orderBy("derivation_id")
        .orderBy("role")
        .execute(),
      renames: await db.selectFrom("rename_operations").selectAll().orderBy("plan_id").execute(),
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      artists: await db.selectFrom("artists").selectAll().orderBy("identity_id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      albums: await db.selectFrom("album_groups").selectAll().orderBy("identity_id").execute(),
      editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
      tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
      roots: await db.selectFrom("root_folders").selectAll().orderBy("id").execute(),
      profiles: await db.selectFrom("representation_profiles").selectAll().orderBy("id").execute(),
      slots: await db.selectFrom("music_representations").selectAll().orderBy("id").execute(),
      mappings: await db
        .selectFrom("music_representation_files")
        .selectAll()
        .orderBy("track_id")
        .execute(),
      legacyMappings: await db
        .selectFrom("track_file_mappings")
        .selectAll()
        .orderBy("track_id")
        .execute(),
      assignments: await db
        .selectFrom("music_file_assignments")
        .selectAll()
        .orderBy("file_asset_id")
        .execute(),
      fulfillments: await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .orderBy("plan_id")
        .execute(),
      imports: await db
        .selectFrom("music_rendition_imports")
        .selectAll()
        .orderBy("plan_id")
        .execute(),
    };
  }

  async function importedPair(importBytes = bytes, nativeProbe = false) {
    const db = ctx.handle.db;
    const originalId = fileAssetId,
      originalPath = source;
    await db
      .deleteFrom("music_representation_files")
      .where("representation_id", "=", representationId)
      .execute();
    await db
      .insertInto("track_file_mappings")
      .values({ track_id: trackId, file_asset_id: originalId })
      .execute();
    const siblingRoot = path.join(folder, "private-sibling-root");
    await mkdir(siblingRoot);
    const siblingRootId = await new RootFolderRepository(db).create({
      domain: "music",
      label: "Sibling",
      path: siblingRoot,
    });
    const audioTarget = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Independent audio roots",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          qualityProfileId: null,
          rootFolderId: rootId,
          clientTag: "archive",
          required: true,
          audioTarget,
        },
        {
          key: "sibling",
          label: "Sibling",
          qualityProfileId: null,
          rootFolderId: siblingRootId,
          clientTag: "sibling",
          required: true,
          audioTarget,
        },
      ],
    });
    await db
      .updateTable("music_representations")
      .set({ profile_id: profileId })
      .where("id", "=", representationId)
      .execute();
    const siblingId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: siblingId,
        edition_id: editionId,
        profile_id: profileId,
        root_folder_id: siblingRootId,
        slot_key: "sibling",
        audio_target: JSON.stringify(audioTarget),
        status: "prepared",
        configuration_revision: "a".repeat(64),
        created_at: new Date().toISOString(),
      })
      .execute();
    const downloads = path.join(folder, "downloads");
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: path.join(folder, "must-not-use-legacy-root"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.rendition-audio-import"),
      ...(nativeProbe
        ? {}
        : {
            ffprobeRunner: async () =>
              JSON.stringify({
                format: { format_name: "flac", duration: "60" },
                streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
              }),
          }),
    });
    const transfers: Parameters<SoulseekMusicImport["importRenditionTransfer"]>[0][] = [];
    for (const [id, name] of [
      [representationId, "primary"],
      [siblingId, "sibling"],
    ] as const) {
      await mkdir(path.join(downloads, name), { recursive: true });
      await writeFile(path.join(downloads, name, "01 Track.flac"), importBytes);
      const binding = await captureMusicRenditionBinding(db, {
        albumIdentityId: albumId,
        editionId,
        representationId: id,
      });
      const transfer = {
        resourceRef: `music-rendition:${id}`,
        albumIdentityId: albumId,
        completedPath: name,
        transferId: randomUUID(),
        binding,
        policy: { requireLossless: true, preserveSource: false },
      };
      transfers.push(transfer);
      expect((await importer.importRenditionTransfer(transfer)).status).toBe("imported");
    }
    fileAssetId = (
      await db
        .selectFrom("music_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", representationId)
        .executeTakeFirstOrThrow()
    ).file_asset_id;
    source = (
      await db
        .selectFrom("file_assets")
        .select("path")
        .where("id", "=", fileAssetId)
        .executeTakeFirstOrThrow()
    ).path;
    const siblingFileId = (
      await db
        .selectFrom("music_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", siblingId)
        .executeTakeFirstOrThrow()
    ).file_asset_id;
    const siblingFile = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", siblingFileId)
      .executeTakeFirstOrThrow();
    return {
      importer,
      transfers,
      originalId,
      originalPath,
      siblingFile,
      siblingBytes: await readFile(siblingFile.path),
    };
  }

  it
    .runIf(process.platform === "linux" && process.env.MEDIARR_FLAC_ACCEPTANCE === "1")
    .each(["normal", "audit-recovery"] as const)(
    "retains a native FLAC copy through %s without replacing renditions or rewriting import receipts",
    async (scenario) => {
      const generated = path.join(folder, "native-input.flac");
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
          "flac",
          "-metadata",
          "title=Native embedded title",
          "-metadata",
          "artist=Native embedded artist",
          "-metadata",
          "album=Native embedded album",
          generated,
        ],
        { timeoutMs: 20000, maxOutputBytes: 65536 }
      );
      expect(encoded.code, encoded.stderr).toBe(0);
      const nativeBytes = await readFile(generated);
      await ctx.handle.db
        .updateTable("tracks")
        .set({ duration_seconds: 1 })
        .where("id", "=", trackId)
        .execute();
      const fixture = await importedPair(nativeBytes, true);
      const before = await inventory();
      const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
      expect(view.file.access).toEqual({ canAnalyze: true, reason: null });
      const queued = await app.inject({
        method: "POST",
        url: `${base()}/audio-analyze`,
        headers,
        payload: { ...analysisIntent(), expectedRevision: view.file.revision },
      });
      expect(queued.statusCode, queued.body).toBe(202);
      await runtime.engine.start();
      try {
        await vi.waitFor(
          async () => {
            const job = await runtime.engine.get(queued.json().jobId);
            expect(job?.status, job?.error ?? undefined).toBe("succeeded");
          },
          { timeout: 20000, interval: 25 }
        );
      } finally {
        await runtime.engine.stop();
      }
      const after = await inventory();
      for (const key of Object.keys(before) as (keyof typeof before)[]) {
        if (["jobs", "events", "files"].includes(key)) continue;
        expect(after[key], key).toEqual(before[key]);
      }
      expect(after.files.filter((file) => file.id !== fileAssetId)).toEqual(
        before.files.filter((file) => file.id !== fileAssetId)
      );
      const selectedBefore = before.files.find((file) => file.id === fileAssetId)!;
      const selectedAfter = after.files.find((file) => file.id === fileAssetId)!;
      expect(selectedAfter).toEqual({
        ...selectedBefore,
        media_info: selectedAfter.media_info,
        updated_at: selectedAfter.updated_at,
      });
      const fresh = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
      expect(fresh.file).toMatchObject({
        evidenceStatus: "recorded",
        inspection: {
          technical: { codec: "flac", sampleRate: 44100 },
          tags: {
            title: "Native embedded title",
            artist: "Native embedded artist",
            album: "Native embedded album",
          },
        },
      });
      expect(await readFile(source)).toEqual(nativeBytes);
      expect(await readFile(fixture.siblingFile.path)).toEqual(nativeBytes);
      expect(await readFile(fixture.originalPath)).toEqual(bytes);
      const copyReview = await app.inject({
        url: `${base()}/tag-copy-review?${new URLSearchParams({ editionId, fileAssetId, expectedRevision: fresh.file.revision!, mode: "tags" })}`,
        headers,
      });
      expect(copyReview.statusCode, copyReview.body).toBe(200);
      const reviewed = copyReview.json().preview;
      expect(reviewed.status, copyReview.body).toBe("ready");
      const copyQueued = await app.inject({
        method: "POST",
        url: `${base()}/tag-copy`,
        headers,
        payload: {
          ...analysisIntent(),
          expectedRevision: fresh.file.revision,
          mode: "tags",
          token: reviewed.token,
        },
      });
      expect(copyQueued.statusCode, copyQueued.body).toBe(202);
      const beforeCopy = await inventory();
      const music = new MusicRepository(ctx.handle.db);
      const diskBefore = (await music.listAlbumsPage({ limit: 1, offset: 0, sort: "size" }))
        .albums[0]!.sizeBytes!;
      const audit = EventLog.prototype.append;
      const failure =
        scenario === "audit-recovery"
          ? vi.spyOn(EventLog.prototype, "append").mockImplementation(function (
              this: EventLog,
              ...args: Parameters<EventLog["append"]>
            ) {
              if (args[0] === "music.title-copied")
                throw new Error("Synthetic native rendition copy metadata audit failure");
              return audit.apply(this, args);
            })
          : null;
      await runtime.engine.start();
      try {
        await vi.waitFor(
          async () => {
            const job = await runtime.engine.get(copyQueued.json().jobId);
            expect(["succeeded", "failed", "cancelled"]).toContain(job?.status);
          },
          { timeout: 20000, interval: 25 }
        );
        const job = await runtime.engine.get(copyQueued.json().jobId);
        expect(job?.status, job?.error ?? undefined).toBe(
          scenario === "normal" ? "succeeded" : "failed"
        );
      } finally {
        await runtime.engine.stop();
        failure?.mockRestore();
      }
      if (scenario === "audit-recovery") {
        const failed = await inventory();
        const stage = failed.derivations.find((row) => row.id === copyQueued.json().derivationId)!;
        expect(stage).toMatchObject({ phase: "needs_review", derived_file_asset_id: null });
        expect(stage.sealed_evidence).not.toBeNull();
        expect(stage.placement_plan).not.toBeNull();
        expect(failed.files).toEqual(beforeCopy.files);
        expect(failed.claims).toEqual(beforeCopy.claims);
        expect(failed.physical).toEqual(beforeCopy.physical);
        expect(
          (await music.listAlbumsPage({ limit: 1, offset: 0, sort: "size" })).albums[0]!.sizeBytes
        ).toBe(diskBefore);
        expect(failed.events.filter((row) => row.type === "music.title-copied")).toEqual([]);
        const placedBytes = await readFile(stage.target_path);
        const history = await app.inject({
          url: `${base()}/tag-copy-history?${new URLSearchParams({ editionId, fileAssetId })}`,
          headers,
        });
        expect(history.statusCode, history.body).toBe(200);
        expect(history.json().operations).toContainEqual(
          expect.objectContaining({
            derivationId: stage.id,
            canRecover: true,
            canRetire: false,
          })
        );
        const recovery = await app.inject({
          method: "POST",
          url: `${base()}/tag-copy-recover`,
          headers,
          payload: {
            version: 1,
            editionId,
            fileAssetId,
            expectedActorUserId: actorId,
            derivationId: stage.id,
          },
        });
        expect(recovery.statusCode, recovery.body).toBe(202);
        await runtime.engine.start();
        try {
          await vi.waitFor(
            async () => {
              const job = await runtime.engine.get(recovery.json().jobId);
              expect(["succeeded", "failed", "cancelled"]).toContain(job?.status);
            },
            { timeout: 20000, interval: 25 }
          );
          const recovered = await runtime.engine.get(recovery.json().jobId);
          expect(recovered?.status, recovered?.error ?? undefined).toBe("succeeded");
        } finally {
          await runtime.engine.stop();
        }
        const recovered = await inventory();
        expect(recovered.plans).toEqual(failed.plans);
        expect(recovered.steps).toEqual(failed.steps);
        expect(await readFile(stage.target_path)).toEqual(placedBytes);
      }
      const copied = await inventory();
      expect(copied.events.filter((row) => row.type === "music.title-copied")).toHaveLength(1);
      const stage = copied.derivations.find((row) => row.id === copyQueued.json().derivationId)!;
      expect(stage).toMatchObject({
        phase: "completed",
        source_file_asset_id: fileAssetId,
        active_source_file_asset_id: null,
        execution_owner: null,
        execution_token: null,
      });
      const derived = copied.files.find((file) => file.id === stage.derived_file_asset_id)!;
      expect(derived).toBeDefined();
      expect(derived.id).not.toBe(fileAssetId);
      expect(
        (await music.listAlbumsPage({ limit: 1, offset: 0, sort: "size" })).albums[0]!.sizeBytes
      ).toBe(diskBefore + derived.size_bytes);
      expect(derived.inode).not.toBe(
        beforeCopy.files.find((file) => file.id === fileAssetId)!.inode
      );
      expect(copied.files.filter((file) => file.id !== derived.id)).toEqual(beforeCopy.files);
      for (const key of [
        "mappings",
        "legacyMappings",
        "assignments",
        "fulfillments",
        "imports",
        "roots",
        "profiles",
        "slots",
      ] as const)
        expect(copied[key], key).toEqual(beforeCopy[key]);
      for (const old of beforeCopy.plans)
        expect(copied.plans.find((plan) => plan.id === old.id)).toEqual(old);
      for (const old of beforeCopy.steps)
        expect(copied.steps.find((step) => step.id === old.id)).toEqual(old);
      expect(JSON.parse(derived.media_info!)).toMatchObject({
        musicTitleCopy: {
          version: 2,
          kind: "music-rendition",
          representationId,
          originalFileId: fileAssetId,
          originalRetained: true,
        },
      });
      assertFlacTagsPreserved(
        await readFlacPreservation(source),
        await readFlacPreservation(derived.path),
        {
          title: fresh.catalog.title!,
          album: fresh.catalog.album!,
          discNumber: fresh.catalog.discNumber!,
          trackNumber: fresh.catalog.trackNumber!,
        }
      );
      expect(await readFile(source)).toEqual(nativeBytes);
      expect(await readFile(fixture.siblingFile.path)).toEqual(nativeBytes);
      expect(await readFile(fixture.originalPath)).toEqual(bytes);
      for (const transfer of fixture.transfers)
        expect((await fixture.importer.importRenditionTransfer(transfer)).status).toBe("imported");
      expect(await inventory()).toEqual(copied);
    },
    60000
  );

  it("uses the durable scoped worker to record inspection only, retaining original and sibling bytes and import evidence", async () => {
    const f = await importedPair();
    const before = await inventory();
    const review = await app.inject({ url: reviewPath(), headers });
    expect(review.statusCode, review.body).toBe(200);
    const view = reviewSchema.parse(review.json());
    expect(view.file.access, review.body).toMatchObject({ canAnalyze: true, reason: null });
    const response = await app.inject({
      method: "POST",
      url: `${base()}/audio-analyze`,
      headers,
      payload: { ...analysisIntent(), expectedRevision: view.file.revision },
    });
    expect(response.statusCode, response.body).toBe(202);
    const ack = response.json();
    expect(ack.target).toEqual(target());
    const reused = await app.inject({
      method: "POST",
      url: `${base()}/audio-analyze`,
      headers,
      payload: { ...analysisIntent(), expectedRevision: view.file.revision },
    });
    expect(reused.statusCode, reused.body).toBe(202);
    expect(reused.json()).toEqual({ ...ack, disposition: "reused" });
    const engine = new JobEngine(ctx.handle.db);
    engine.registerHandler("music.audio-analyze", (job) =>
      executeMusicAudioAnalysis(ctx.handle.db, runtime, job, async () =>
        JSON.stringify({
          format: { format_name: "flac", duration: "60", tags: { TITLE: "Observed title" } },
          streams: [
            {
              codec_type: "audio",
              codec_name: "flac",
              channels: 2,
              sample_rate: "44100",
              bits_per_raw_sample: "16",
            },
          ],
        })
      )
    );
    await engine.start();
    try {
      await vi.waitFor(
        async () =>
          expect(["succeeded", "failed", "cancelled"]).toContain(
            (await engine.get(ack.jobId))?.status
          ),
        { timeout: 15000, interval: 25 }
      );
      const job = await engine.get(ack.jobId);
      expect(job?.status, JSON.stringify(job?.error)).toBe("succeeded");
      expect(JSON.parse(job!.payload)).toMatchObject({
        version: 2,
        kind: "music-rendition",
        representationId,
        fileId: fileAssetId,
      });
    } finally {
      await engine.stop();
    }
    const after = await inventory();
    for (const key of [
      "plans",
      "steps",
      "derivations",
      "renames",
      "physical",
      "claims",
      "artists",
      "albums",
      "editions",
      "tracks",
      "roots",
      "profiles",
      "slots",
      "mappings",
      "legacyMappings",
      "assignments",
      "fulfillments",
      "imports",
    ] as const)
      expect(after[key], key).toEqual(before[key]);
    expect(after.files.filter((file) => file.id !== fileAssetId)).toEqual(
      before.files.filter((file) => file.id !== fileAssetId)
    );
    const selectedBefore = before.files.find((file) => file.id === fileAssetId)!;
    const selectedAfter = after.files.find((file) => file.id === fileAssetId)!;
    expect(selectedAfter).toEqual({
      ...selectedBefore,
      media_info: selectedAfter.media_info,
      updated_at: selectedAfter.updated_at,
    });
    const fresh = await app.inject({ url: reviewPath(), headers });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(reviewSchema.parse(fresh.json()).file).toMatchObject({
      evidenceStatus: "recorded",
      inspection: { tags: { title: "Observed title" }, technical: { codec: "flac" } },
    });
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(f.originalPath)).toEqual(bytes);
    expect(await readFile(f.siblingFile.path)).toEqual(f.siblingBytes);
    for (const transfer of f.transfers)
      expect((await f.importer.importRenditionTransfer(transfer)).status).toBe("imported");
    expect(await inventory()).toEqual(after);
  });

  it.each(["detached", "missing", "actor", "observe"] as const)(
    "refuses %s admission without an internal error or domain effects",
    async (drift) => {
      await importedPair();
      const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
      if (drift === "detached")
        await ctx.handle.db
          .deleteFrom("music_representation_files")
          .where("file_asset_id", "=", fileAssetId)
          .execute();
      if (drift === "missing")
        await ctx.handle.db
          .deleteFrom("music_representation_files")
          .where("file_asset_id", "=", fileAssetId)
          .execute();
      if (drift === "missing")
        await ctx.handle.db.deleteFrom("file_assets").where("id", "=", fileAssetId).execute();
      if (drift === "observe") await runtime.mode.setObserve(true);
      const before = await inventory();
      const response = await app.inject({
        method: "POST",
        url: `${base()}/audio-analyze`,
        headers,
        payload: {
          ...analysisIntent(),
          expectedRevision: view.file.revision,
          ...(drift === "actor" ? { expectedActorUserId: randomUUID() } : {}),
        },
      });
      expect(response.statusCode, response.body).toBe(
        drift === "missing" ? 404 : drift === "actor" ? 403 : drift === "observe" ? 503 : 409
      );
      expect(await inventory()).toEqual(before);
      expect(await readFile(source)).toEqual(bytes);
    }
  );

  it("refuses each foreign scope member without adopting canonical or sibling files", async () => {
    const fixture = await importedPair();
    const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
    const before = await inventory();
    for (const field of [
      "albumIdentityId",
      "editionId",
      "representationId",
      "trackId",
      "fileAssetId",
    ] as const) {
      const foreign = {
        ...target(),
        [field]: field === "fileAssetId" ? fixture.siblingFile.id : randomUUID(),
      };
      const route = `/api/v1/music/albums/${foreign.albumIdentityId}/representations/${foreign.representationId}/tracks/${foreign.trackId}`;
      const read = await app.inject({
        url: `${route}/audio-review?${new URLSearchParams({ editionId: foreign.editionId, fileAssetId: foreign.fileAssetId })}`,
        headers,
      });
      expect(read.statusCode, `${field}: ${read.body}`).toBe(404);
      const write = await app.inject({
        method: "POST",
        url: `${route}/audio-analyze`,
        headers,
        payload: {
          ...analysisIntent(),
          editionId: foreign.editionId,
          fileAssetId: foreign.fileAssetId,
          expectedRevision: view.file.revision,
        },
      });
      expect([404, 409], `${field}: ${write.body}`).toContain(write.statusCode);
      expect(await inventory()).toEqual(before);
    }
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(fixture.originalPath)).toEqual(bytes);
    expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
  });

  it("returns review-required evidence instead of an internal error when the historical import binding drifts", async () => {
    await importedPair();
    const beforeView = reviewSchema.parse(
      (await app.inject({ url: reviewPath(), headers })).json()
    );
    await ctx.handle.db.updateTable("artists").set({ sort_name: "New artist sort name" }).execute();
    const before = await inventory();
    const read = await app.inject({ url: reviewPath(), headers });
    expect(read.statusCode, read.body).toBe(200);
    expect(reviewSchema.parse(read.json()).file.access.canAnalyze).toBe(false);
    const write = await app.inject({
      method: "POST",
      url: `${base()}/audio-analyze`,
      headers,
      payload: { ...analysisIntent(), expectedRevision: beforeView.file.revision },
    });
    expect(write.statusCode, write.body).toBe(409);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });

  it("keeps active tagged-copy ownership fenced and never accepts a caller derivation exemption", async () => {
    const fixture = await importedPair();
    const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
    const planId = randomUUID(),
      derivationId = `flac-title-${"f".repeat(64)}`;
    const stamp = new Date().toISOString();
    await ctx.handle.db
      .insertInto("import_plans")
      .values({
        id: planId,
        correlation_id: planId,
        plan: "{}",
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    await ctx.handle.db
      .insertInto("staged_derivations")
      .values({
        id: derivationId,
        kind: "flac_tags",
        resource_ref: `album:${albumId}`,
        request_key: randomUUID(),
        source_file_asset_id: fileAssetId,
        active_source_file_asset_id: fileAssetId,
        copy_plan_id: planId,
        stage_path: path.join(folder, "never-created-stage.flac"),
        target_path: path.join(folder, "never-created-target.flac"),
        intent: "{}",
        phase: "planned",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    const before = await inventory();
    const review = await app.inject({ url: reviewPath(), headers });
    expect(review.statusCode, review.body).toBe(200);
    expect(reviewSchema.parse(review.json()).file.access.canAnalyze).toBe(false);
    for (const exemption of [false, true]) {
      const response = await app.inject({
        method: "POST",
        url: `${base()}/audio-analyze`,
        headers,
        payload: {
          ...analysisIntent(),
          expectedRevision: view.file.revision,
          ...(exemption ? { derivationId } : {}),
        },
      });
      expect(response.statusCode, response.body).toBe(exemption ? 400 : 409);
      expect(await inventory()).toEqual(before);
    }
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(fixture.originalPath)).toEqual(bytes);
    expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
  });

  it.each(["naming", "audit", "source", "receipt", "role", "cancel", "observe"] as const)(
    "revalidates %s at the durable worker boundary without changing source lineage",
    async (change) => {
      const fixture = await importedPair();
      const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
      const queued = await app.inject({
        method: "POST",
        url: `${base()}/audio-analyze`,
        headers,
        payload: { ...analysisIntent(), expectedRevision: view.file.revision },
      });
      expect(queued.statusCode, queued.body).toBe(202);
      const id = queued.json().jobId as string;
      if (change === "naming")
        await ctx.handle.db
          .insertInto("app_settings")
          .values({
            key: "naming.albumFolder",
            value: "{Album} ({Year})",
            updated_at: new Date().toISOString(),
          })
          .execute();
      if (change === "audit") {
        const append = EventLog.prototype.append;
        vi.spyOn(EventLog.prototype, "append").mockImplementation(function (
          this: EventLog,
          ...args: Parameters<EventLog["append"]>
        ) {
          if (args[0] === "music.audio-analyzed")
            throw new Error("Synthetic rendition analysis audit failure");
          return append.apply(this, args);
        });
      }
      const before = await inventory();
      if (change === "receipt") await writeFile(source, Buffer.alloc(bytes.length, 88));
      const probe = vi.fn(async () => {
        if (change === "source") await writeFile(source, Buffer.alloc(bytes.length, 88));
        if (change === "role")
          await ctx.handle.db
            .updateTable("users")
            .set({ role: "user" })
            .where("id", "=", actorId)
            .execute();
        if (change === "cancel")
          await ctx.handle.db
            .updateTable("jobs")
            .set({ cancel_requested: 1 })
            .where("id", "=", id)
            .execute();
        if (change === "observe") await runtime.mode.setObserve(true);
        return JSON.stringify({
          format: { format_name: "flac", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
        });
      });
      const engine = new JobEngine(ctx.handle.db);
      engine.registerHandler("music.audio-analyze", (job) =>
        executeMusicAudioAnalysis(ctx.handle.db, runtime, job, probe)
      );
      await engine.start();
      try {
        await vi.waitFor(
          async () =>
            expect(["succeeded", "failed", "cancelled"]).toContain((await engine.get(id))?.status),
          { timeout: 15000, interval: 25 }
        );
        const job = await engine.get(id);
        expect(job?.status, JSON.stringify(job?.error)).toBe(
          change === "naming" ? "succeeded" : change === "cancel" ? "cancelled" : "failed"
        );
        if (change === "receipt") expect(probe).not.toHaveBeenCalled();
        else expect(probe).toHaveBeenCalledOnce();
      } finally {
        await engine.stop();
      }
      const after = await inventory();
      for (const key of Object.keys(before) as (keyof typeof before)[]) {
        if (key === "jobs" || key === "events" || (key === "files" && change === "naming"))
          continue;
        expect(after[key], key).toEqual(before[key]);
      }
      if (change !== "naming")
        expect(after.events.filter((event) => event.type === "music.audio-analyzed")).toEqual([]);
      expect(await readFile(fixture.originalPath)).toEqual(bytes);
      expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
      expect(await readFile(source)).toEqual(
        change === "source" || change === "receipt" ? Buffer.alloc(bytes.length, 88) : bytes
      );
    }
  );

  it("reviews exactly the scoped file without adopting it or inferring audio from its suffix", async () => {
    const before = await inventory();
    expect(before.legacyMappings).toEqual([]);
    expect(before.assignments).toEqual([]);
    expect(before.plans).toEqual([]);
    const response = await app.inject({ url: reviewPath(), headers });
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect(response.statusCode, response.body).toBe(200);
    const view = reviewSchema.parse(response.json());
    expect(view).toMatchObject({
      version: 1,
      actorUserId: actorId,
      target: target(),
      root: { id: rootId, label: "Archive" },
      catalog: {
        artist: "Audio review artist",
        album: "Audio review album",
        title: "Unclassified track",
        date: null,
        discNumber: 1,
        trackNumber: 1,
      },
      file: {
        id: fileAssetId,
        fileName: "unclassified.flac",
        inspection: null,
        evidenceStatus: "unavailable",
        access: { canAnalyze: false },
      },
    });
    expect(response.body).not.toContain(folder);
    expect(response.body).not.toContain("private-slot-root");
  });

  async function creditedImportedPair() {
    const db = ctx.handle.db;
    const release = randomUUID(),
      group = randomUUID();
    await new IdentityRepository(db).setExternalAlias(albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: group,
    });
    await db
      .updateTable("album_editions")
      .set({ external_release_id: release })
      .where("id", "=", editionId)
      .execute();
    const fixture = await importedPair();
    const credits: MusicEditionCredits = {
      version: 1,
      releaseMbid: release,
      releaseGroupMbid: group,
      release: [{ name: "Various Artists", joinphrase: "", artistMbid: randomUUID() }],
      tracks: [
        {
          disc: 1,
          track: 1,
          title: "Unclassified track",
          recordingId: null,
          credits: [
            { name: "Singer One", joinphrase: " feat. ", artistMbid: randomUUID() },
            { name: "Guest Two", joinphrase: " & ", artistMbid: null },
            { name: "Guest Three", joinphrase: "", artistMbid: randomUUID() },
          ],
        },
      ],
    };
    return { fixture, credits, release };
  }

  it("projects exact edition credits for an imported two-root rendition without changing canonical proofs, receipts or bytes", async () => {
    const db = ctx.handle.db;
    const { fixture, credits } = await creditedImportedPair();
    const before = await inventory();
    const initial = await app.inject({ url: reviewPath(), headers });
    expect(initial.statusCode, initial.body).toBe(200);
    const initialView = initial.json();
    const canonical = `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
    const legacyBefore = musicTrackFilesSnapshotSchema.parse((await app.inject({ url: canonical, headers })).json());
    const original = legacyBefore.files[0];
    if (!original || original.id !== fixture.originalId || original.revision === null)
      throw new Error("Credits fixture requires its current original file and review revision");
    const oldCopyPath = `${canonical}/${fixture.originalId}/title-copy?expectedRevision=${original.revision}`;
    const oldCopyBefore = await app.inject({ url: oldCopyPath, headers });
    expect(oldCopyBefore.statusCode, oldCopyBefore.body).toBe(200);
    const scopedCopyPath = `${base()}/tag-copy-review?${new URLSearchParams({ editionId, fileAssetId, expectedRevision: initialView.file.revision, mode: "tags" })}`;
    const scopedCopyBefore = await app.inject({ url: scopedCopyPath, headers });
    expect(scopedCopyBefore.statusCode, scopedCopyBefore.body).toBe(200);
    expect(initialView.artistCredits).toEqual({ status: "unknown", release: null, track: null });
    expect(await inventory()).toEqual(before);

    await db
      .updateTable("album_editions")
      .set({ artist_credits: JSON.stringify(credits) })
      .where("id", "=", editionId)
      .execute();
    const withCredits = await inventory();
    const response = await app.inject({ url: reviewPath(), headers });
    expect(response.statusCode, response.body).toBe(200);
    const current = reviewSchema.parse(response.json());
    expect(current.artistCredits).toEqual({
      status: "recorded",
      release: credits.release,
      track: credits.tracks[0]!.credits,
    });
    expect(current.catalog.artist).toBe("Audio review artist");
    expect({ ...current, artistCredits: undefined }).toEqual({
      ...initialView,
      artistCredits: undefined,
    });
    expect((await app.inject({ url: oldCopyPath, headers })).body).toBe(oldCopyBefore.body);
    expect((await app.inject({ url: scopedCopyPath, headers })).body).toBe(scopedCopyBefore.body);
    const legacyAfter = musicTrackFilesSnapshotSchema.parse((await app.inject({ url: canonical, headers })).json());
    expect(legacyAfter.catalog).toEqual(legacyBefore.catalog);
    // Exact credit evidence now explains the missing recording ID; all remaining file/tag
    // properties, native source/byte proofs and existing copy receipts must remain identical.
    expect(legacyAfter.files).toEqual(legacyBefore.files.map((file) => {
      const comparison = file.musicBrainzTags;
      if (!comparison) throw new Error("Credits fixture requires an explicit MusicBrainz comparison");
      expect(comparison.reason).toBe("musicbrainz-evidence-missing");
      return { ...file, musicBrainzTags: { ...comparison, reason: "recording-identity-missing" } };
    }));
    expect(await inventory()).toEqual(withCredits);
    for (const key of Object.keys(before) as (keyof typeof before)[])
      if (key !== "editions") expect(withCredits[key], key).toEqual(before[key]);

    await runtime.mode.setObserve(true);
    const observeBefore = await inventory();
    const observe = await app.inject({ url: reviewPath(), headers });
    expect(observe.statusCode, observe.body).toBe(200);
    expect(observe.json().artistCredits).toEqual(current.artistCredits);
    expect(observe.json().file.access.canAnalyze).toBe(false);
    expect(observe.json().file.revision).toBe(initialView.file.revision);
    expect(await inventory()).toEqual(observeBefore);

    await db.updateTable("users").set({ role: "user" }).where("id", "=", actorId).execute();
    const viewerBefore = await inventory();
    const viewer = await app.inject({ url: reviewPath(), headers });
    expect(viewer.statusCode, viewer.body).toBe(403);
    expect(viewer.body).not.toContain("Singer One");
    expect(await inventory()).toEqual(viewerBefore);
    expect(await readFile(fixture.originalPath)).toEqual(bytes);
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
  });

  it.each(["foreign-edition", "title", "recording"] as const)(
    "does not adopt %s credit witnesses or mutate an imported rendition",
    async (drift) => {
      const db = ctx.handle.db;
      const { fixture, credits, release } = await creditedImportedPair();
      await db
        .updateTable("album_editions")
        .set({ artist_credits: JSON.stringify(credits) })
        .where("id", "=", editionId)
        .execute();
      const good = await app.inject({ url: reviewPath(), headers });
      expect(good.statusCode, good.body).toBe(200);
      expect(good.json().artistCredits).toMatchObject({ status: "recorded" });
      let expectedRevision = good.json().file.revision;
      if (drift === "foreign-edition") {
        const foreignEdition = randomUUID();
        await db
          .insertInto("album_editions")
          .values({
            id: foreignEdition,
            album_group_identity_id: albumId,
            name: "Other release",
            is_default: 0,
            disc_count: 1,
            external_release_id: randomUUID(),
          })
          .execute();
        const beforeForeign = await inventory();
        const foreign = await app.inject({
          url: `${base()}/audio-review?${new URLSearchParams({ editionId: foreignEdition, fileAssetId })}`,
          headers,
        });
        expect(foreign.statusCode, foreign.body).toBe(404);
        expect(foreign.body).not.toContain("Singer One");
        expect(await inventory()).toEqual(beforeForeign);
        // Another edition changes current ownership evidence; credits alone must not.
        const afterForeign = await app.inject({ url: reviewPath(), headers });
        expect(afterForeign.statusCode, afterForeign.body).toBe(200);
        expect(afterForeign.json().artistCredits).toMatchObject({ status: "recorded" });
        expectedRevision = afterForeign.json().file.revision;
        credits.releaseMbid = randomUUID();
        expect(credits.releaseMbid).not.toBe(release);
      } else if (drift === "title") credits.tracks[0]!.title = "Another recording title";
      else credits.tracks[0]!.recordingId = randomUUID();
      await db
        .updateTable("album_editions")
        .set({ artist_credits: JSON.stringify(credits) })
        .where("id", "=", editionId)
        .execute();
      const before = await inventory();
      const response = await app.inject({ url: reviewPath(), headers });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().artistCredits).toEqual({
        status: "invalid",
        release: null,
        track: null,
      });
      expect(response.json().file.revision).toBe(expectedRevision);
      expect(await inventory()).toEqual(before);
      expect(await readFile(fixture.originalPath)).toEqual(bytes);
      expect(await readFile(source)).toEqual(bytes);
      expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
    }
  );

  it("holds a scoped retained tag-copy review without import or audio preservation evidence", async () => {
    const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
    const before = await inventory();
    const response = await app.inject({
      url: `${base()}/tag-copy-review?${new URLSearchParams({ editionId, fileAssetId, expectedRevision: view.file.revision!, mode: "tags" })}`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      version: 1,
      actorUserId: actorId,
      target: target(),
      preview: {
        status: "held",
        mode: "tags",
        token: null,
        derivationId: null,
        originalRetained: true,
      },
    });
    expect(response.body).not.toContain(folder);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });

  it.each([
    "owned",
    "owner",
    "intent",
    "source",
    "job-payload",
    "actor",
    "retire",
    "retire-audit",
  ] as const)(
    "checks %s rendition stage ownership around actual journal insert and claim, without codec or filesystem mutation claims",
    async (change) => {
      const fixture = await importedPair();
      const before = await inventory();
      const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
      const request = musicTitleCopyJobSchema.parse({
        version: 2,
        kind: "music-rendition",
        mode: "tags",
        representationId,
        albumId,
        editionId,
        trackId,
        fileId: fileAssetId,
        actorUserId: actorId,
        expectedRevision: view.file.revision,
        token: "e".repeat(64),
      });
      if (request.version !== 2) throw new Error("Expected rendition fixture");
      const id = `flac-title-${request.token}`;
      const stage = path.join(path.dirname(source), `.mediarr-${id}.flac`);
      const destination = path.join(
        path.dirname(source),
        proposedMusicTagCopyName(path.basename(source), request.token)
      );
      const proof = await readMusicRenditionFileProof(ctx.handle.db, target());
      const chain = await readMusicReceiptChain(ctx.handle.db, fileAssetId, {
        scope: {
          version: 2,
          albumId,
          editionId,
          representationId,
          trackId,
        },
      });
      expect(chain).not.toBeNull();
      const captured = await sourceContentSnapshot(source);
      const containment = await Promise.all(
        [source, stage, partialPathFor(stage), destination].map((file) =>
          captureTargetContainment(proof.root.path, file)
        )
      );
      const plan = await planImport({
        probeCapabilities: false,
        correlationId: randomUUID(),
        files: [{ sourcePath: source, targetPath: stage, sourceContentSha256: captured.sha256 }],
        preserveSource: true,
        policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      });
      plan.captureTargetIdentity = true;
      const engine = new JobEngine(ctx.handle.db);
      engine.registerHandler("music.title-copy", async (job) => {
        const lease = await ctx.handle.db
          .selectFrom("jobs")
          .select(["worker_id", "execution_generation"])
          .where("id", "=", job.jobId)
          .executeTakeFirstOrThrow();
        const owner = {
          jobId: job.jobId,
          owner: lease.worker_id!,
          generation: lease.execution_generation,
          token: randomUUID(),
        };
        const ownedStage = createMusicRenditionStageOwnership({
          request,
          owner: () => owner,
          recovery: false,
          assertCurrent: async (trx) => {
            await job.assertActive!(trx);
            await authorizeMusicTrackFileMutation(trx, runtime, actorId, true, "music.title-copy");
            const exact = await trx
              .selectFrom("jobs")
              .select("id")
              .where("id", "=", job.jobId)
              .where("payload", "=", JSON.stringify(request))
              .where("status", "=", "running")
              .where("cancel_requested", "=", 0)
              .executeTakeFirst();
            if (!exact) throw new Error("Fixture job scope changed");
          },
        });
        const admitted = <T>(
          trx: typeof ctx.handle.db,
          work: (tx: typeof ctx.handle.db) => Promise<T>
        ) => admitMusicTrackFileWrite(trx, request, work, { ownedStage });
        const journal = new StagedDerivationJournal(ctx.handle.db, {
          withWrite: (trx, stageId, work) => {
            if (stageId !== id) throw new Error("Wrong fixture stage");
            return admitted(trx, work);
          },
          guardWrite: (trx) =>
            admitted(trx, async (tx) => {
              await readMusicRenditionFileProof(tx, target());
            }),
        });
        // Schema-valid ledger evidence only; synthetic input is not a decodable FLAC claim.
        const review = {
          version: 2,
          tags: { title: "Reviewed title", album: "Reviewed album", discNumber: 1, trackNumber: 1 },
          source: {
            sha256: captured.sha256,
            mtimeNs: captured.mtimeNs,
            ctimeNs: captured.ctimeNs,
            identity: { ...captured.identity, linkCount: 1 },
          },
        };
        await new ImportExecutor(ctx.handle.db, {
          authorizeWrite: testWriteAuthorizer(),
        }).createPlan(plan, (trx) =>
          journal.materialize(trx, {
            id,
            kind: "flac_tags",
            resourceRef: `album:${albumId}`,
            requestKey: id,
            sourceFileAssetId: fileAssetId,
            copyPlanId: plan.id,
            copyPlan: plan,
            stagePath: stage,
            targetPath: destination,
            intent: review,
            bindings: {
              version: 2,
              kind: "music-rendition",
              request,
              containment,
              origin: { receiptChain: proof.receiptChain, sourceReceipt: chain!.receipt },
            },
          })
        );
        const row = await journal.claimCopy(id, 0, owner);
        expect(row.phase).toBe("copying");
        if (change === "owner")
          await ctx.handle.db
            .updateTable("staged_derivations")
            .set({ execution_generation: owner.generation + 1 })
            .where("id", "=", id)
            .execute();
        if (change === "intent") {
          const frozen = JSON.parse(row.intent);
          frozen.bindings.request.trackId = randomUUID();
          await ctx.handle.db
            .updateTable("staged_derivations")
            .set({ intent: JSON.stringify(frozen) })
            .where("id", "=", id)
            .execute();
        }
        if (change === "source")
          await ctx.handle.db
            .updateTable("staged_derivations")
            .set({
              source_file_asset_id: fixture.siblingFile.id,
              active_source_file_asset_id: fixture.siblingFile.id,
            })
            .where("id", "=", id)
            .execute();
        if (change === "job-payload")
          await ctx.handle.db
            .updateTable("jobs")
            .set({ payload: "{}" })
            .where("id", "=", job.jobId)
            .execute();
        if (change === "actor")
          await ctx.handle.db
            .updateTable("users")
            .set({ role: "user" })
            .where("id", "=", actorId)
            .execute();
        const ledgerBefore = await ctx.handle.db
          .selectFrom("staged_derivations")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        if (change === "owned" || change.startsWith("retire")) {
          await journal.retainForReview(id, row.revision, owner, "Fixture original retained");
          expect((await journal.read(id)).phase).toBe("needs_review");
        } else {
          await expect(
            journal.retainForReview(id, row.revision, owner, "Must not commit")
          ).rejects.toThrow();
          expect(
            await ctx.handle.db
              .selectFrom("staged_derivations")
              .selectAll()
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).toEqual(ledgerBefore);
        }
        if (change !== "source")
          await expect(
            admitMusicTrackFileWrite(ctx.handle.db, request, async () => "unowned")
          ).rejects.toThrow();
        return { fixtureOnly: true, change };
      });
      const queued = await engine.enqueue("music.title-copy", request, {
        resourceRef: `album:${albumId}`,
        correlationId: randomUUID(),
        maxAttempts: 1,
      });
      await engine.start();
      try {
        await vi.waitFor(
          async () => {
            const job = await engine.get(queued);
            expect(["succeeded", "failed", "cancelled"]).toContain(job?.status);
          },
          { timeout: 15000, interval: 25 }
        );
        const job = await engine.get(queued);
        expect(job?.status, job?.error ?? undefined).toBe("succeeded");
      } finally {
        await engine.stop();
      }
      const after = await inventory();
      for (const key of Object.keys(before) as (keyof typeof before)[]) {
        if (["jobs", "events", "plans", "steps", "derivations"].includes(key)) continue;
        expect(after[key], key).toEqual(before[key]);
      }
      await expect(readFile(stage)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(source)).toEqual(bytes);
      expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
      if (change === "owned") {
        await ctx.handle.db
          .updateTable("jobs")
          .set({ status: "failed" })
          .where("id", "=", queued)
          .execute();
        const completedJob = await ctx.handle.db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", queued)
          .executeTakeFirstOrThrow();
        const stoppedStage = await new StagedDerivationJournal(ctx.handle.db, {
          guardWrite: async () => {
            throw new Error("Read only");
          },
        }).read(id);
        await expect(
          assertStoppedMusicRenditionExecution(ctx.handle.db, stoppedStage, request)
        ).resolves.toBeUndefined();
        for (const drift of [
          { payload: "{}" },
          { worker_id: "foreign-worker" },
          { execution_generation: completedJob.execution_generation + 1 },
          { type: "music.audio-analyze" },
          { resource_ref: `album:${randomUUID()}` },
        ]) {
          await ctx.handle.db.updateTable("jobs").set(drift).where("id", "=", queued).execute();
          await expect(
            assertStoppedMusicRenditionExecution(ctx.handle.db, stoppedStage, request)
          ).rejects.toThrow();
          await ctx.handle.db
            .updateTable("jobs")
            .set({
              payload: completedJob.payload,
              worker_id: completedJob.worker_id,
              execution_generation: completedJob.execution_generation,
              type: completedJob.type,
              resource_ref: completedJob.resource_ref,
            })
            .where("id", "=", queued)
            .execute();
        }
      }
      if (change.startsWith("retire")) {
        await ctx.handle.db
          .updateTable("jobs")
          .set({
            status: "failed",
            error: JSON.stringify({ message: "Disposable stopped-copy fixture" }),
          })
          .where("id", "=", queued)
          .execute();
        const selection = { editionId, fileAssetId, derivationId: id };
        const history = await app.inject({
          url: `${base()}/tag-copy-history?${new URLSearchParams({ editionId, fileAssetId })}`,
          headers,
        });
        expect(history.statusCode, history.body).toBe(200);
        const preview = await app.inject({
          url: `${base()}/tag-copy-retirement-review?${new URLSearchParams(selection)}`,
          headers,
        });
        expect(preview.statusCode, preview.body).toBe(200);
        expect(preview.json().preview.status, preview.body).toBe("ready");
        expect(history.json().operations, preview.body).toMatchObject([
          { derivationId: id, canRetire: true, canRecover: false, status: "needs_review" },
        ]);
        expect(preview.body).not.toContain(folder);
        const reviewed = preview.json().preview;
        const response = await app.inject({
          method: "POST",
          url: `${base()}/tag-copy-retire`,
          headers,
          payload: {
            version: 1,
            ...selection,
            expectedActorUserId: actorId,
            expectedRevision: reviewed.expectedRevision,
            revision: reviewed.revision,
            token: reviewed.token,
          },
        });
        expect(response.statusCode, response.body).toBe(202);
        const beforeRetire = await inventory();
        if (change === "retire-audit") {
          const append = EventLog.prototype.append;
          vi.spyOn(EventLog.prototype, "append").mockImplementation(function (
            this: EventLog,
            ...args: Parameters<EventLog["append"]>
          ) {
            if (args[0] === "music.title-copy-retired")
              throw new Error("Synthetic rendition retirement audit failure");
            return append.apply(this, args);
          });
        }
        await runtime.engine.start();
        try {
          await vi.waitFor(
            async () =>
              expect(["succeeded", "failed", "cancelled"]).toContain(
                (await runtime.engine.get(response.json().jobId))?.status
              ),
            { timeout: 15000, interval: 25 }
          );
          const retired = await runtime.engine.get(response.json().jobId);
          expect(retired?.status, retired?.error ?? undefined).toBe(
            change === "retire" ? "succeeded" : "failed"
          );
        } finally {
          await runtime.engine.stop();
        }
        const retired = await inventory();
        if (change === "retire-audit") {
          for (const key of Object.keys(beforeRetire) as (keyof typeof beforeRetire)[]) {
            if (["jobs", "events"].includes(key)) continue;
            expect(retired[key], key).toEqual(beforeRetire[key]);
          }
          expect(
            retired.events.filter((event) => event.type === "music.title-copy-retired")
          ).toEqual([]);
          vi.restoreAllMocks();
          const retryView = await app.inject({
            url: `${base()}/tag-copy-retirement-review?${new URLSearchParams(selection)}`,
            headers,
          });
          expect(retryView.statusCode, retryView.body).toBe(200);
          const retryReview = retryView.json().preview;
          expect(retryReview.status, retryView.body).toBe("ready");
          const retried = await app.inject({
            method: "POST",
            url: `${base()}/tag-copy-retire`,
            headers,
            payload: {
              version: 1,
              ...selection,
              expectedActorUserId: actorId,
              expectedRevision: retryReview.expectedRevision,
              revision: retryReview.revision,
              token: retryReview.token,
            },
          });
          expect(retried.statusCode, retried.body).toBe(202);
          expect(retryReview.token).toBe(reviewed.token);
          expect(retried.json().jobId).not.toBe(response.json().jobId);
          await runtime.engine.start();
          try {
            await vi.waitFor(
              async () =>
                expect(["succeeded", "failed", "cancelled"]).toContain(
                  (await runtime.engine.get(retried.json().jobId))?.status
                ),
              { timeout: 15000, interval: 25 }
            );
            const job = await runtime.engine.get(retried.json().jobId);
            expect(job?.status, job?.error ?? undefined).toBe("succeeded");
          } finally {
            await runtime.engine.stop();
          }
          const recovered = await inventory();
          expect(recovered.derivations.find((row) => row.id === id)).toMatchObject({
            phase: "cancelled",
            active_source_file_asset_id: null,
          });
          expect(
            recovered.events.filter((event) => event.type === "music.title-copy-retired")
          ).toHaveLength(1);
          for (const key of [
            "files",
            "physical",
            "claims",
            "mappings",
            "legacyMappings",
            "assignments",
            "fulfillments",
            "imports",
          ] as const)
            expect(recovered[key], key).toEqual(beforeRetire[key]);
        } else {
          expect(retired.derivations.find((row) => row.id === id)).toMatchObject({
            phase: "cancelled",
            active_source_file_asset_id: null,
            execution_owner: null,
            derived_file_asset_id: null,
          });
          expect(retired.artifactHolds.filter((row) => row.derivation_id === id)).toHaveLength(3);
          for (const key of [
            "files",
            "physical",
            "claims",
            "mappings",
            "legacyMappings",
            "assignments",
            "fulfillments",
            "imports",
          ] as const)
            expect(retired[key], key).toEqual(beforeRetire[key]);
          for (const old of before.plans)
            expect(retired.plans.find((row) => row.id === old.id)).toEqual(old);
          for (const old of before.steps)
            expect(retired.steps.find((row) => row.id === old.id)).toEqual(old);
          for (const transfer of fixture.transfers)
            expect((await fixture.importer.importRenditionTransfer(transfer)).status).toBe(
              "imported"
            );
          expect(await inventory()).toEqual(retired);
        }
        expect(await readFile(source)).toEqual(bytes);
        expect(await readFile(fixture.siblingFile.path)).toEqual(fixture.siblingBytes);
        expect(await readFile(fixture.originalPath)).toEqual(bytes);
      }
    }
  );

  it("refuses a retained tag-copy command before staging when its source is unclassified", async () => {
    const view = reviewSchema.parse((await app.inject({ url: reviewPath(), headers })).json());
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/tag-copy`,
      headers,
      payload: {
        ...analysisIntent(),
        expectedRevision: view.file.revision,
        mode: "tags",
        token: "f".repeat(64),
      },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });

  it("refuses the audio review to a viewer before exposing scoped evidence", async () => {
    await ctx.handle.db
      .updateTable("users")
      .set({ role: "user" })
      .where("id", "=", actorId)
      .execute();
    const before = await inventory();
    const response = await app.inject({ url: reviewPath(), headers });
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect(response.statusCode, response.body).toBe(403);
    expect(response.body).not.toContain(folder);
  });

  it("refuses analysis of unclassified evidence before creating a job or changing domain state", async () => {
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/audio-analyze`,
      headers,
      payload: analysisIntent(),
    });
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect(response.statusCode, response.body).toBe(409);
  });

  it("rejects caller paths in both the review query and analysis body without side effects", async () => {
    const before = await inventory();
    const query = await app.inject({
      url: `${reviewPath()}&${new URLSearchParams({ path: source })}`,
      headers,
    });
    const body = await app.inject({
      method: "POST",
      url: `${base()}/audio-analyze`,
      headers,
      payload: { ...analysisIntent(), path: source },
    });
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect([query.statusCode, body.statusCode], `${query.body}\n${body.body}`).toEqual([400, 400]);
  });
});
