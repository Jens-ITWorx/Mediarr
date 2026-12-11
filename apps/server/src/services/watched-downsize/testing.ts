/** Disposable native import/ownership fixture shared by focused FE013 service and command controls. */
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import {
  ImportExecutor,
  OwnershipGraph,
  planImport,
  statIdentity,
  type RegisteredRoot,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { recordGrabImportCompletion } from "../../../../../packages/acquisition/src/import-completion.js";
import { analyzeCurrentMediaAsset } from "../mediaAnalysisEvidence.js";
import { readWatchedDownsizeSettings, saveWatchedDownsizeSettings } from "../watchedDownsize.js";
const authorize = async () => {};
export async function createWatchedDownsizeFixture() {
  const ctx = await createSqliteTestDb(),
    db = ctx.handle.db,
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-watched-downsize-"));
  const cleanup = async () => {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  };
  const library = path.join(dir, "library");
  await mkdir(library);
  const roots: RegisteredRoot[] = [
    { id: "movie-library", kind: "library", domain: "movie", path: library, writable: true },
  ];
  const rootId = await new RootFolderRepository(db).create({
    domain: "movie",
    path: library,
    label: "Movies",
  });
  const quality = async (name: string, allowed: string[]) => {
    const id = randomUUID(),
      at = nowIso();
    await db
      .insertInto("quality_profiles")
      .values({
        id,
        name,
        items: JSON.stringify(allowed),
        cutoff: allowed[0]!,
        quality_groups: null,
        audio_policy: null,
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: at,
        updated_at: at,
      })
      .execute();
    return id;
  };
  const sourceQuality = await quality("UHD", ["Remux-2160p"]),
    targetQuality = await quality("Smaller", ["WEBDL-1080p"]);
  const profileId = await new RepresentationProfileRepository(db).create({
    name: "Watched downsize",
    domain: "movie",
    isDefault: true,
    slots: [
      {
        key: "uhd",
        label: "UHD",
        qualityProfileId: sourceQuality,
        rootFolderId: rootId,
        clientTag: null,
        required: true,
        lifecycle: {
          subtitlesEnabled: true,
          subtitleProfileId: null,
          publishToMediaServer: true,
          publishToTdarr: false,
          retention: { mode: "managed", minimumAgeDays: 1, requireWatched: true },
        },
      },
      {
        key: "small",
        label: "Small",
        qualityProfileId: targetQuality,
        rootFolderId: rootId,
        clientTag: null,
        required: false,
      },
    ],
  });
  const movies = new MovieRepository(db),
    movieId = await movies.create({ title: "Disposable movie", status: "released" });
  await db
    .updateTable("movies")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", movieId)
    .execute();
  const editionId = (await movies.get(movieId))!.editions[0]!.id,
    reps = new MovieRepresentationRepository(db);
  const sourceRepresentationId = await reps.ensureSlot({
    editionId,
    slotKey: "uhd",
    rootFolderId: rootId,
    qualityProfileId: sourceQuality,
    monitored: true,
  });
  const targetRepresentationId = await reps.ensureSlot({
    editionId,
    slotKey: "small",
    rootFolderId: rootId,
    qualityProfileId: targetQuality,
    monitored: true,
  });
  const sourcePath = path.join(library, "source-claim.mkv");
  await writeFile(sourcePath, "source".repeat(100));
  const sourceStat = await statIdentity(sourcePath),
    sourceAsset = await new FileAssetRepository(db).upsertByPath({
      path: sourcePath,
      ...sourceStat,
      importQuality: "Remux-2160p",
    });
  await movies.attachFile(editionId, sourceAsset.id);
  await reps.attachFile(sourceRepresentationId, sourceAsset.id);
  await db
    .updateTable("file_assets")
    .set({ created_at: "2020-01-01T00:00:00.000Z" })
    .where("id", "=", sourceAsset.id)
    .execute();
  await new OwnershipGraph(db).ingestLibraryFile(sourceAsset.id, sourcePath);
  const probe = async (id: string, file: string, width: number, height: number) =>
    analyzeCurrentMediaAsset(
      db,
      { id, path: file },
      { signal: new AbortController().signal, assertActive: async () => {} },
      async () =>
        JSON.stringify({
          format: { format_name: "matroska", duration: "60" },
          streams: [
            { codec_type: "video", codec_name: "h264", width, height },
            { codec_type: "audio", codec_name: "aac", tags: { language: "eng" } },
          ],
        })
    );
  await probe(sourceAsset.id, sourcePath, 3840, 2160);
  const integrationId = randomUUID(),
    at = nowIso();
  await db
    .insertInto("integrations")
    .values({
      id: integrationId,
      kind: "plex",
      name: "Fixture",
      settings: "{}",
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: at,
      updated_at: at,
    })
    .execute();
  await db
    .insertInto("media_server_play_states")
    .values({
      integration_id: integrationId,
      file_asset_id: sourceAsset.id,
      played: 1,
      last_played_at: new Date(Date.now() - 2 * 86400_000).toISOString(),
      observed_at: at,
      file_size_bytes: sourceStat.sizeBytes,
      file_mtime: sourceStat.mtime,
    })
    .execute();
  const initial = await readWatchedDownsizeSettings(db, profileId);
  const enable = () =>
    saveWatchedDownsizeSettings(
      db,
      profileId,
      {
        enabled: true,
        sourceSlotKey: "uhd",
        targetSlotKey: "small",
        expectedRevision: initial.revision,
      },
      authorize
    );
  const targetPath = path.join(library, "target-1080p.mkv");
  async function importTarget(override?: {
    resourceRef: string;
    targetRepresentationId: string;
    attach: (assetId: string) => Promise<void>;
  }) {
    const download = path.join(dir, `payload-${randomUUID()}.mkv`);
    await writeFile(download, "smaller-inert-payload");
    const correlationId = randomUUID(),
      grabId = randomUUID();
    const plan = await planImport({
      correlationId,
      files: [{ sourcePath: download, targetPath, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
      probeCapabilities: false,
    });
    const executor = new ImportExecutor(db, {
      authorizeWrite: testWriteAuthorizer(),
      capturePlacementIdentity: true,
    });
    await executor.createPlan(plan);
    expect((await executor.execute(plan.id)).status).toBe("completed");
    const stat = await statIdentity(targetPath),
      asset = await new FileAssetRepository(db).upsertByPath({
        path: targetPath,
        ...stat,
        importQuality: "WEBDL-1080p",
      });
    if (override) await override.attach(asset.id);
    else {
      await movies.attachFile(editionId, asset.id);
      await reps.attachFile(targetRepresentationId, asset.id);
    }
    await new OwnershipGraph(db).ingestLibraryFile(asset.id, targetPath);
    await db
      .insertInto("grabs")
      .values({
        id: grabId,
        resource_ref: override?.resourceRef ?? `movie:${movieId}`,
        release_title: "Disposable.Movie.1080p.WEB-DL.ENGLISH",
        indexer_id: null,
        download_client_id: null,
        external_client_job_id: null,
        status: "completed",
        grabbed_at: nowIso(),
        completed_at: nowIso(),
        import_plan_id: plan.id,
        correlation_id: correlationId,
        stall_strikes: null,
        last_progress: 1,
        last_progress_at: nowIso(),
        failure_reason: null,
        output_path: null,
        representation_slot: null,
        representation_slot_id: override?.targetRepresentationId ?? targetRepresentationId,
        representation_slot_key: "small",
        idempotency_key: randomUUID(),
      })
      .execute();
    await recordGrabImportCompletion(db, grabId, plan.id, [targetPath]);
    await probe(asset.id, targetPath, 1920, 1080);
    return { asset, grabId, plan };
  }
  return {
    db,
    dbHandle: ctx.handle,
    cleanup,
    dir,
    roots,
    movieId,
    profileId,
    sourceRepresentationId,
    targetRepresentationId,
    sourceAsset,
    sourcePath,
    targetPath,
    initial,
    enable,
    importTarget,
    targetQuality,
  };
}
