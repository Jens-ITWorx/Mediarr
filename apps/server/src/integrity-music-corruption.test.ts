import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { JobEngine } from "@mediarr/jobs";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MusicRepository,
  RootFolderRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import {
  captureDurableMediaIntegrityEvidence,
  OwnershipGraph,
  statIdentity,
} from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { readMusicRenditionTrackState } from "@mediarr/soulseek";
import { musicCorruptionRepair } from "./services/musicCorruptionRepair.js";
import { IntegrityRepairExecutor } from "./services/integrityRepairExecutor.js";

const findingClass = "corruption.music-rendition-recycle";
const scope = { adult: false };

describe.each(await testDialects())("reviewed Music corruption [$name]", ({ create }) => {
  let ctx: TestDbContext,
    runtime: ReturnType<typeof createRuntime>,
    app: Awaited<ReturnType<typeof buildApp>>;
  let dir: string,
    slotRoot: string,
    actor: string,
    albumId: string,
    editionId: string,
    representationId: string;
  let trackIds: string[];
  let broken: { id: string; file: string }, healthy: { id: string; file: string };
  const db = () => ctx.handle.db;
  const target = () => ({ representationId, trackId: trackIds[0]!, fileAssetId: broken.id });

  async function audio(trackId: string, conclusive: boolean, corrupt = conclusive) {
    const file = path.join(slotRoot, `${trackId}.flac`);
    await writeFile(file, corrupt ? "owned corrupt audio fixture" : "owned healthy audio fixture");
    const asset = await new FileAssetRepository(db()).upsertByPath({
      path: file,
      ...(await statIdentity(file)),
    });
    await new OwnershipGraph(db()).ingestLibraryFile(asset.id, file);
    const captured = await captureDurableMediaIntegrityEvidence(file, {
      hasAudio: true,
      toolVersionRunner: async () => "fixture FFmpeg",
      corruptionRunner: async () =>
        corrupt
          ? conclusive
            ? {
                ok: false,
                failureKind: "decode_frame_errors",
                contentProtection: "clear",
                verifiedAudio: { container: "flac", codec: "flac" },
              }
            : { ok: false }
          : { ok: true },
      audioFingerprintRunner: async () => `SHA256=${"ab".repeat(32)}`,
    });
    if (!captured.record) throw new Error("fixture source changed");
    await db()
      .updateTable("file_assets")
      .set({
        media_info: JSON.stringify({
          container: "flac",
          video: null,
          audio: [{ codec: "flac", channels: 1, language: null }],
          integrity: captured.record,
        }),
      })
      .where("id", "=", asset.id)
      .execute();
    await db()
      .insertInto("music_representation_files")
      .values({
        representation_id: representationId,
        edition_id: editionId,
        track_id: trackId,
        file_asset_id: asset.id,
      })
      .execute();
    return { id: asset.id, file };
  }

  beforeEach(async () => {
    ctx = await create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-music-corruption-"));
    slotRoot = path.join(dir, "slot");
    const canonical = path.join(dir, "canonical");
    await mkdir(slotRoot);
    await mkdir(canonical);
    const music = new MusicRepository(db());
    const artistId = await music.createArtist({ name: "Integrity fixture artist" });
    const album = await music.addAlbum(artistId, {
      title: "Integrity fixture album",
      tracks: [
        { disc: 1, track: 1, title: "Damaged", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Healthy", durationSeconds: 60 },
      ],
    });
    albumId = album.albumId;
    editionId = album.editionId;
    trackIds = album.trackIds;
    const rootId = await new RootFolderRepository(db()).create({
      domain: "music",
      label: "Integrity fixture",
      path: slotRoot,
    });
    const audioTarget = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profileId = await new RepresentationProfileRepository(db()).create({
      domain: "music",
      name: "Integrity fixture profile",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          qualityProfileId: null,
          rootFolderId: rootId,
          clientTag: "fixture",
          required: true,
          audioTarget,
        },
      ],
    });
    representationId = randomUUID();
    await db()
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
        created_at: nowIso(),
      })
      .execute();
    broken = await audio(trackIds[0]!, true);
    await db()
      .insertInto("music_rendition_desired_assignments")
      .values({
        representation_id: representationId,
        profile_id: profileId,
        root_folder_id: rootId,
        audio_target: JSON.stringify(audioTarget),
        revision: 1,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    healthy = await audio(trackIds[1]!, false);
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: canonical } };
    runtime = createRuntime(db(), { dataDir: dir, appConfig: config, pollMs: 20 });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    expect(runtime.integrityRepairs.classes()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: findingClass, effect: "recycle" })])
    );
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "integrity-admin", password: "disposable-music-fixture-password" },
    });
    expect(setup.statusCode).toBeLessThan(300);
    actor = (
      await db()
        .selectFrom("users")
        .select("id")
        .where("username", "=", "integrity-admin")
        .executeTakeFirstOrThrow()
    ).id;
    await runtime.mode.setObserve(false);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime?.stop();
    await app?.close();
    await ctx?.cleanup();
    if (dir && path.basename(dir).startsWith("mediarr-music-corruption-"))
      await rm(dir, { recursive: true, force: true });
  });

  async function review() {
    return runtime.integrityRepairs.createPlan(findingClass, target(), actor, scope, randomUUID());
  }
  async function execute(plan: Awaited<ReturnType<typeof review>>) {
    const job = await runtime.integrityRepairs.execute(
      plan.plan.id,
      plan.token,
      actor,
      scope,
      randomUUID()
    );
    await runtime.engine.start();
    await expect
      .poll(async () => (await runtime.engine.get(job.jobId))?.status, { timeout: 30_000 })
      .toMatch(/succeeded|failed/);
    return runtime.integrityRepairs.getPlan(plan.plan.id, scope);
  }

  it("resumes after recycle from its own exact journal without consuming a healthy track or recycling twice", async () => {
    const engine = new JobEngine(db(), { pollMs: 10, leaseMs: 60_000 });
    try {
      const executor = new IntegrityRepairExecutor({
        db: db(),
        enqueue: (type, payload, options) => engine.enqueue(type, payload, options),
        jobStatus: async (id) => (await engine.get(id))?.status ?? null,
        appendEvent: async () => {},
        authorize: async (connection, op) =>
          (await runtime.authorizeDatabaseMutation(connection, op)) !== null,
      });
      const definition = musicCorruptionRepair({
        roots: () => runtime.workbench.roots(),
        recycler: runtime.recycleBin,
        authorize: async (connection, op) =>
          (await runtime.authorizeDatabaseMutation(connection, op)) !== null,
        allowsDestructive: async () => (await runtime.mode.semantics()).allowsDestructive,
        allowsRegisteredRootWrites: () => true,
        removalBlocked: async (connection, albumId, editionId) =>
          (await runtime.commands.musicRenditionRemovalBlockerView(
            albumId,
            editionId,
            connection
          )) !== null,
      });
      let crash = true;
      executor.register({
        ...definition,
        execute: async (ctx) => {
          const result = await definition.execute(ctx);
          if (crash && ctx.step.kind === "recycle-music-corruption") {
            crash = false;
            throw new Error("fixture crash after exact journal before acknowledgment");
          }
          return result;
        },
      });
      engine.registerHandler("integrity.repair-execute", (ctx) => executor.run(ctx));
      const plan = await executor.createPlan(findingClass, target(), actor, scope, randomUUID());
      const first = await executor.execute(plan.plan.id, plan.token, actor, scope, randomUUID());
      await engine.start();
      await expect
        .poll(async () => (await engine.get(first.jobId))?.status, { timeout: 30_000 })
        .toBe("succeeded");
      const interrupted = await executor.getPlan(plan.plan.id, scope);
      expect(interrupted.status).toBe("failed");
      expect(
        await db()
          .selectFrom("music_representation_files")
          .selectAll()
          .where("representation_id", "=", representationId)
          .execute()
      ).toHaveLength(2);
      expect(await readFile(healthy.file, "utf8")).toBe("owned healthy audio fixture");
      const resumed = await executor.execute(plan.plan.id, null, actor, scope, randomUUID());
      await expect
        .poll(async () => (await engine.get(resumed.jobId))?.status, { timeout: 30_000 })
        .toBe("succeeded");
      const done = await executor.getPlan(plan.plan.id, scope);
      expect(done.status).toBe("completed");
      expect(done.steps.map((s) => s.status)).toEqual(["already_done", "done"]);
      expect(await db().selectFrom("recycle_items").select("id").execute()).toHaveLength(1);
      expect(await db().selectFrom("integrity_music_repairs").selectAll().execute()).toHaveLength(
        1
      );
      expect(await db().selectFrom("file_operations").select("id").execute()).toHaveLength(1);
      expect(
        await db()
          .selectFrom("music_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", representationId)
          .execute()
      ).toEqual([{ file_asset_id: healthy.id }]);
    } finally {
      await engine.stop();
    }
  });

  it("recycles only the corrupt rendition track and preserves the healthy track and canonical wishes", async () => {
    const artist = await db().selectFrom("artists").selectAll().executeTakeFirstOrThrow();
    const desired = await db()
      .selectFrom("music_rendition_desired_assignments")
      .selectAll()
      .where("representation_id", "=", representationId)
      .executeTakeFirstOrThrow();
    const wishes = await db()
      .selectFrom("album_groups")
      .select(["identity_id", "monitored"])
      .where("identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    const slot = await db()
      .selectFrom("music_representations")
      .select([
        "id",
        "edition_id",
        "profile_id",
        "root_folder_id",
        "slot_key",
        "audio_target",
        "configuration_revision",
      ])
      .where("id", "=", representationId)
      .executeTakeFirstOrThrow();
    const bytes = await readFile(broken.file);
    const done = await execute(await review());
    expect(done.status).toBe("completed");
    expect(await readFile(healthy.file, "utf8")).toBe("owned healthy audio fixture");
    const recycle = await db().selectFrom("recycle_items").selectAll().executeTakeFirstOrThrow();
    expect(await readFile(recycle.recycle_path)).toEqual(bytes);
    expect(
      await db()
        .selectFrom("music_representation_files")
        .select(["track_id", "file_asset_id"])
        .where("representation_id", "=", representationId)
        .execute()
    ).toEqual([{ track_id: trackIds[1], file_asset_id: healthy.id }]);
    expect(
      await db()
        .selectFrom("album_groups")
        .select(["identity_id", "monitored"])
        .where("identity_id", "=", albumId)
        .executeTakeFirstOrThrow()
    ).toEqual(wishes);
    expect(
      await db()
        .selectFrom("music_representations")
        .select([
          "id",
          "edition_id",
          "profile_id",
          "root_folder_id",
          "slot_key",
          "audio_target",
          "configuration_revision",
        ])
        .where("id", "=", representationId)
        .executeTakeFirstOrThrow()
    ).toEqual(slot);
    expect(await db().selectFrom("deletion_tombstones").select("id").execute()).toEqual([]);
    expect(JSON.stringify(done)).not.toContain(dir);
    expect(done.titleMessage?.params).toMatchObject({
      apiValue1: artist.name,
      apiValue2: "Integrity fixture album",
      apiValue3: "flac",
    });
    expect(await db().selectFrom("artists").selectAll().executeTakeFirstOrThrow()).toEqual(artist);
    expect(
      await db()
        .selectFrom("music_rendition_desired_assignments")
        .selectAll()
        .where("representation_id", "=", representationId)
        .executeTakeFirstOrThrow()
    ).toEqual(desired);
    const tracks = await db()
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", editionId)
      .execute();
    const wanted = await readMusicRenditionTrackState(db(), {
      editionId,
      representationId,
      tracks,
    });
    expect(wanted.counts).toEqual({ total: 2, registered: 1, unmapped: 1, registeredMissing: 0 });
    expect(wanted.unmappedTracks.map((t) => t.id)).toEqual([trackIds[0]]);
  });

  it("finds a verified corrupt candidate after more than one hundred unflagged mappings", async () => {
    const original = await db()
      .selectFrom("tracks")
      .selectAll()
      .where("id", "=", trackIds[0]!)
      .executeTakeFirstOrThrow();
    const sibling = await db()
      .selectFrom("tracks")
      .selectAll()
      .where("id", "=", trackIds[1]!)
      .executeTakeFirstOrThrow();
    const asset = await db()
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", healthy.id)
      .executeTakeFirstOrThrow();
    const laterTrack = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await db()
      .insertInto("tracks")
      .values({
        ...original,
        id: laterTrack,
        track_number: 1000,
        title: "Verified corrupt candidate beyond unflagged mappings",
      })
      .execute();
    await db()
      .deleteFrom("music_representation_files")
      .where("representation_id", "=", representationId)
      .where("track_id", "=", trackIds[0]!)
      .execute();
    await db()
      .insertInto("music_representation_files")
      .values({
        representation_id: representationId,
        edition_id: editionId,
        track_id: laterTrack,
        file_asset_id: broken.id,
      })
      .execute();
    trackIds[0] = laterTrack;
    for (let index = 0; index < 105; index++) {
      const trackId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const assetId = randomUUID();
      await db()
        .insertInto("tracks")
        .values({
          ...sibling,
          id: trackId,
          track_number: 100 + index,
          title: `Unflagged fixture ${index}`,
        })
        .execute();
      // Metadata-only non-candidates need no filesystem or destructive effects.
      await db()
        .insertInto("file_assets")
        .values({
          ...asset,
          id: assetId,
          path: path.join(slotRoot, `unflagged-${index}.flac`),
          media_info:
            [
              null,
              "{broken JSON",
              '{"legacyNumber": 1e999999}',
              '{"legacyText": "\\u0000"}',
              JSON.stringify({ integrity: { evidence: { status: "healthy" } } }),
              JSON.stringify({
                integrity: {
                  evidence: {
                    status: "corrupt",
                    corruptionChecked: true,
                    corruptionOutcome: "ffmpeg-frame-errors-v1",
                    contentProtection: "unknown",
                  },
                },
              }),
              '"scalar metadata"',
            ][index % 7] ?? null,
        })
        .execute();
      await db()
        .insertInto("music_representation_files")
        .values({
          representation_id: representationId,
          edition_id: editionId,
          track_id: trackId,
          file_asset_id: assetId,
        })
        .execute();
    }
    // Establish that the canonical target itself is still repairable before inspecting discovery.
    expect(
      (await runtime.integrityRepairs.dryRun(findingClass, target(), actor, scope)).evidenceRevision
    ).toBeTruthy();
    const findings = await runtime.integrityRepairs.findings(findingClass, scope);
    expect(findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ target: target() })])
    );
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
    expect(await db().selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("holds healthy audio and inconclusive decoder failures without a recycle intent", async () => {
    await expect(
      runtime.integrityRepairs.dryRun(
        findingClass,
        { representationId, trackId: trackIds[1]!, fileAssetId: healthy.id },
        actor,
        scope
      )
    ).rejects.toThrow();
    const captured = await captureDurableMediaIntegrityEvidence(broken.file, {
      hasAudio: true,
      toolVersionRunner: async () => "fixture FFmpeg",
      corruptionRunner: async () => ({ ok: false }),
      audioFingerprintRunner: async () => null,
    });
    expect(captured.record).toBeTruthy();
    await db()
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify({ integrity: captured.record }) })
      .where("id", "=", broken.id)
      .execute();
    await expect(review()).rejects.toThrow();
    expect(await db().selectFrom("integrity_music_repairs").selectAll().execute()).toEqual([]);
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
  });

  it.skipIf(process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE !== "1")(
    "repairs actual AAC frame corruption with a misleading filename and preserves native healthy audio",
    async () => {
      const executeNative = promisify(execFile);
      const native = path.join(dir, "owned.aac");
      await executeNative(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-c:a",
          "aac",
          "-b:a",
          "96k",
          "-f",
          "adts",
          native,
        ],
        { timeout: 30_000 }
      );
      const bytes = await readFile(native);
      const packets = JSON.parse(
        (
          await executeNative("ffprobe", ["-v", "error", "-show_packets", "-of", "json", native], {
            timeout: 30_000,
          })
        ).stdout
      ).packets as { pos: string; size: string }[];
      const corrupt = Buffer.from(bytes);
      // Keep ADTS headers/probe identity intact, but invalidate every raw AAC payload.
      // FFmpeg 6.1's integer error-rate division only attests exit 69 when all frames fail.
      for (const packet of packets) {
        const position = Number(packet.pos), size = Number(packet.size);
        expect(Number.isSafeInteger(position) && position >= 0).toBe(true);
        expect(position + size).toBeLessThanOrEqual(bytes.length);
        expect(bytes[position]).toBe(0xff);
        expect(bytes[position + 1]! & 0xf0).toBe(0xf0);
        const headerBytes = (bytes[position + 1]! & 1) === 1 ? 7 : 9;
        expect(size).toBeGreaterThan(headerBytes);
        corrupt.fill(0, position + headerBytes, position + size);
      }
      const corruptProof = path.join(dir, "native-corrupt-proof.aac");
      await writeFile(corruptProof, corrupt);
      await expect(executeNative("ffmpeg", ["-nostdin", "-v", "error", "-max_error_rate", "0", "-err_detect", "crccheck+explode", "-i", corruptProof, "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"], { timeout: 30_000 })).rejects.toMatchObject({ code: 69 });
      for (const [fixture, content] of [
        [broken, corrupt],
        [healthy, bytes],
      ] as const) {
        await writeFile(fixture.file, content);
        const asset = await new FileAssetRepository(db()).upsertByPath({
          path: fixture.file,
          ...(await statIdentity(fixture.file)),
        });
        expect(asset.id).toBe(fixture.id);
        const captured = await captureDurableMediaIntegrityEvidence(fixture.file, {
          hasAudio: true,
          audioFingerprintRunner: async () => null,
        });
        expect(captured.record).toBeTruthy();
        await db()
          .updateTable("file_assets")
          .set({ media_info: JSON.stringify({ integrity: captured.record }) })
          .where("id", "=", fixture.id)
          .execute();
      }
      const stored = await db()
        .selectFrom("file_assets")
        .select("media_info")
        .where("id", "=", broken.id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(stored.media_info!).integrity.evidence).toMatchObject({
        status: "corrupt",
        corruptionOutcome: "ffmpeg-frame-errors-v1",
        verifiedAudio: { container: "aac", codec: "aac" },
      });
      await expect(
        runtime.integrityRepairs.dryRun(
          findingClass,
          { representationId, trackId: trackIds[1]!, fileAssetId: healthy.id },
          actor,
          scope
        )
      ).rejects.toThrow();
      const done = await execute(await review());
      expect(done.status).toBe("completed");
      const recycled = await db().selectFrom("recycle_items").selectAll().executeTakeFirstOrThrow();
      expect(await readFile(recycled.recycle_path)).toEqual(corrupt);
      expect(await readFile(healthy.file)).toEqual(bytes);
      expect(
        await db()
          .selectFrom("music_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", representationId)
          .execute()
      ).toEqual([{ file_asset_id: healthy.id }]);
    }
  );

  it("holds a corrupted file that also serves another canonical track", async () => {
    // Seed a pre-existing foreign consumer; the normal writer correctly refuses creating it.
    await db()
      .insertInto("track_file_mappings")
      .values({ track_id: trackIds[1]!, file_asset_id: broken.id })
      .execute();
    await expect(review()).rejects.toThrow();
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it("refuses stale bytes after review without consuming the replacement", async () => {
    const plan = await review();
    await writeFile(broken.file, "replacement written after corruption review");
    await expect(execute(plan)).rejects.toMatchObject({ statusCode: 409 });
    expect((await runtime.integrityRepairs.getPlan(plan.plan.id, scope)).status).toBe("refused");
    expect(await readFile(broken.file, "utf8")).toBe("replacement written after corruption review");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it("keeps Observe closed and does not mutate the healthy or corrupt source", async () => {
    const plan = await review();
    await runtime.mode.setObserve(true);
    await expect(
      runtime.integrityRepairs.execute(plan.plan.id, plan.token, actor, scope, randomUUID())
    ).rejects.toThrow();
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it("rechecks an actor revoked immediately before the source-consuming recycle", async () => {
    const plan = await review();
    const original = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
    let reached = false;
    vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(
      async (...args) => {
        reached = true;
        await db()
          .updateTable("users")
          .set({ disabled_at: nowIso() })
          .where("id", "=", actor)
          .execute();
        return original(...args);
      }
    );
    expect((await execute(plan)).status).not.toBe("completed");
    expect(reached).toBe(true);
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it.each(["observe", "root"] as const)(
    "holds the source when %s changes at the final recycle fence",
    async (race) => {
      const plan = await review();
      const original = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
      let reached = false;
      vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(
        async (...args) => {
          reached = true;
          if (race === "observe") await runtime.mode.setObserve(true);
          else
            await db()
              .updateTable("root_folders")
              .set({ path: path.join(dir, "changed-root") })
              .where("path", "=", slotRoot)
              .execute();
          return original(...args);
        }
      );
      expect((await execute(plan)).status).not.toBe("completed");
      expect(reached).toBe(true);
      expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
      expect(await readFile(healthy.file, "utf8")).toBe("owned healthy audio fixture");
      expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    }
  );

  it("holds an exact corrupt track when an edition import is admitted after review", async () => {
    const plan = await review();
    const id = randomUUID(),
      stamp = nowIso();
    await db()
      .insertInto("import_plans")
      .values({
        id,
        correlation_id: randomUUID(),
        plan: "{}",
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    await db()
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: id,
        transfer_id: randomUUID(),
        edition_id: editionId,
        track_id: trackIds[0]!,
        payload: "{}",
        status: "pending",
        file_asset_id: null,
        created_at: stamp,
        completed_at: null,
      })
      .execute();
    await expect(execute(plan)).rejects.toMatchObject({ statusCode: 409 });
    expect((await runtime.integrityRepairs.getPlan(plan.plan.id, scope)).status).toBe("refused");
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
    expect(await readFile(healthy.file, "utf8")).toBe("owned healthy audio fixture");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it("requires fresh review when Artist wishes change after the track was reviewed", async () => {
    const plan = await review();
    const album = await db()
      .selectFrom("album_groups")
      .select("artist_identity_id")
      .where("identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    await db()
      .updateTable("artists")
      .set({ monitored: 0 })
      .where("identity_id", "=", album.artist_identity_id)
      .execute();
    await expect(execute(plan)).rejects.toMatchObject({ statusCode: 409 });
    expect((await runtime.integrityRepairs.getPlan(plan.plan.id, scope)).status).toBe("refused");
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it.each(["read-only", "foreign-domain"] as const)(
    "does not widen a %s namespace for a registered rendition root",
    async (boundary) => {
      const loaded = loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      });
      const guarded = createRuntime(db(), {
        dataDir: dir,
        appConfig: {
          ...loaded,
          mediaRootsReadOnly: boundary === "read-only",
          mediaRoots: {
            ...loaded.mediaRoots,
            music: path.join(dir, "canonical"),
            ...(boundary === "foreign-domain" ? { movie: slotRoot } : {}),
          },
        },
      });
      try {
        await expect(
          guarded.integrityRepairs.dryRun(findingClass, target(), actor, scope)
        ).rejects.toThrow();
        expect(await readFile(broken.file, "utf8")).toBe("owned corrupt audio fixture");
        expect(await db().selectFrom("integrity_music_repairs").selectAll().execute()).toEqual([]);
        expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
      } finally {
        await guarded.stop();
      }
    }
  );
});
