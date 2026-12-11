import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import {
  ImportExecutor,
  hasProtectedFileClaim,
  OwnershipGraph,
  RemotePathMapper,
  statIdentity,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureMusicRenditionBinding, SoulseekMusicImport } from "@mediarr/soulseek";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { RenameOperationsService } from "./services/renameOperations.js";
import { RenameEvidenceService, RenditionAlreadyOrganized } from "./services/renameEvidence.js";
import { createSession } from "./services/sessions.js";

describe("reviewed rendition-track organization", () => {
  let ctx: TestDbContext, folder: string;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let actorId: string, albumId: string, editionId: string, representationId: string;
  let trackId: string, fileAssetId: string, rootId: string, source: string;
  let headers: { cookie: string };
  const bytes = Buffer.from("unclassified synthetic audio, not codec evidence");
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-slot-organization-"));
    const db = ctx.handle.db;
    const now = new Date().toISOString();
    actorId = randomUUID();
    await db
      .insertInto("users")
      .values({
        id: actorId,
        username: "organization-fixture",
        password_hash: "not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Organization artist" });
    ({ albumId, editionId } = await music.addAlbum(artist, {
      title: "Organization album",
      tracks: [{ disc: 1, track: 1, title: "Track", durationSeconds: 60 }],
    }));
    trackId = (
      await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .executeTakeFirstOrThrow()
    ).id;
    const root = path.join(folder, "private-slot-root");
    await mkdir(root);
    rootId = await new RootFolderRepository(db).create({
      domain: "music",
      label: "Archive",
      path: root,
    });
    const audioTarget = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Organization profile",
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
    runtime = createRuntime(db, { dataDir: folder });
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: folder,
        MEDIARR_LOG_LEVEL: "error",
      }),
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
    await ctx.cleanup();
    await rm(folder, { recursive: true, force: true });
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
    `${base()}/organization-review?${new URLSearchParams({ editionId, fileAssetId })}`;
  const cancellationIntent = (planId: string, selected = target()) => ({
    version: 1,
    editionId: selected.editionId,
    fileAssetId: selected.fileAssetId,
    planId,
    expectedActorUserId: actorId,
  });
  async function inventory() {
    const db = ctx.handle.db;
    return {
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      operations: await db.selectFrom("rename_operations").selectAll().orderBy("plan_id").execute(),
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      mappings: await db
        .selectFrom("music_representation_files")
        .selectAll()
        .orderBy("track_id")
        .execute(),
      slots: await db.selectFrom("music_representations").selectAll().orderBy("id").execute(),
      fulfillments: await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .orderBy("track_id")
        .execute(),
      imports: await db
        .selectFrom("music_rendition_imports")
        .selectAll()
        .orderBy("representation_id")
        .execute(),
    };
  }
  async function importedFixture(organize = true, withSibling = false) {
    const db = ctx.handle.db;
    const originalId = fileAssetId;
    const originalPath = source;
    await db
      .deleteFrom("music_representation_files")
      .where("representation_id", "=", representationId)
      .execute();
    await db
      .insertInto("track_file_mappings")
      .values({ track_id: trackId, file_asset_id: originalId })
      .execute();
    const downloadRoot = path.join(folder, "downloads");
    await mkdir(path.join(downloadRoot, "flac"), { recursive: true });
    await writeFile(path.join(downloadRoot, "flac", "01 Track.flac"), bytes);
    let siblingRepresentationId: string | null = null;
    if (withSibling) {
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
        name: "Independent roots",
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
      siblingRepresentationId = randomUUID();
      await db
        .insertInto("music_representations")
        .values({
          id: siblingRepresentationId,
          edition_id: editionId,
          profile_id: profileId,
          root_folder_id: siblingRootId,
          slot_key: "sibling",
          audio_target: JSON.stringify(audioTarget),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
    }
    const binding = await captureMusicRenditionBinding(db, {
      albumIdentityId: albumId,
      editionId,
      representationId,
    });
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: path.join(folder, "must-not-use-legacy-root"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([{ remotePrefix: downloadRoot, localPrefix: downloadRoot }]),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.organization-import"),
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "flac", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
        }),
    });
    const request = {
      resourceRef: `music-rendition:${representationId}`,
      albumIdentityId: albumId,
      completedPath: "flac",
      transferId: randomUUID(),
      binding,
      policy: { requireLossless: true, preserveSource: false },
    };
    expect((await importer.importRenditionTransfer(request)).status).toBe("imported");
    let siblingRequest: typeof request | null = null;
    let siblingFileId: string | null = null;
    if (siblingRepresentationId) {
      await mkdir(path.join(downloadRoot, "sibling"));
      await writeFile(path.join(downloadRoot, "sibling", "01 Track.flac"), bytes);
      siblingRequest = {
        ...request,
        resourceRef: `music-rendition:${siblingRepresentationId}`,
        completedPath: "sibling",
        transferId: randomUUID(),
        binding: await captureMusicRenditionBinding(db, {
          albumIdentityId: albumId,
          editionId,
          representationId: siblingRepresentationId,
        }),
      };
      expect((await importer.importRenditionTransfer(siblingRequest)).status).toBe("imported");
      siblingFileId = (
        await db
          .selectFrom("music_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", siblingRepresentationId)
          .executeTakeFirstOrThrow()
      ).file_asset_id;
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
    if (organize)
      await db
        .insertInto("app_settings")
        .values({
          key: "naming.artistFolder",
          value: "Organized {Artist}",
          updated_at: new Date().toISOString(),
        })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: "Organized {Artist}" }))
        .execute();
    const siblingSnapshot = async () => {
      if (!siblingRepresentationId || !siblingFileId) return null;
      const file = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", siblingFileId)
        .executeTakeFirstOrThrow();
      return {
        file,
        bytes: await readFile(file.path),
        mappings: await db
          .selectFrom("music_representation_files")
          .selectAll()
          .where("representation_id", "=", siblingRepresentationId)
          .execute(),
        imports: await db
          .selectFrom("music_rendition_imports")
          .selectAll()
          .where("representation_id", "=", siblingRepresentationId)
          .execute(),
        fulfillment: await db
          .selectFrom("music_import_fulfillments")
          .selectAll()
          .where("file_asset_id", "=", siblingFileId)
          .execute(),
      };
    };
    return { originalId, originalPath, importer, request, siblingRequest, siblingSnapshot };
  }
  it("reports an unchanged imported track without a token, mutation or private path", async () => {
    const f = await importedFixture(false);
    const before = await inventory();
    await expect(
      new RenameOperationsService(ctx.handle.db, runtime).evidence.reviewRendition(target())
    ).rejects.toBeInstanceOf(RenditionAlreadyOrganized);
    const response = await app.inject({ url: reviewPath(), headers });
    expect(response.statusCode, response.body).toBe(200);
    const view = response.json();
    expect(view).toMatchObject({
      status: "unchanged",
      reviewToken: null,
      access: { canOrganize: false },
    });
    expect(view.proposedRelativePath).toBe(view.currentRelativePath);
    expect(response.body).not.toContain(folder);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(f.originalPath)).toEqual(bytes);
  });
  it("reviews an actually imported rendition's artist/album/track folder target without mutation", async () => {
    const f = await importedFixture();
    const before = await inventory();
    const evidence = await new RenameOperationsService(
      ctx.handle.db,
      runtime
    ).evidence.reviewRendition(target());
    expect(evidence.files).toHaveLength(1);
    const response = await app.inject({ url: reviewPath(), headers });
    expect(response.statusCode, response.body).toBe(200);
    const view = response.json();
    expect(view).toMatchObject({
      version: 1,
      actorUserId: actorId,
      target: target(),
      status: "ready",
    });
    expect(view.reviewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(view.proposedRelativePath).toMatch(/^Organized Organization artist\//);
    expect(view.proposedRelativePath.split("/")).toHaveLength(3);
    expect(view.currentRelativePath).not.toBe(view.proposedRelativePath);
    expect(response.body).not.toContain(folder);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(f.originalPath)).toEqual(bytes);
    expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
      { track_id: trackId, file_asset_id: f.originalId },
    ]);
  });
  it.each(["actor", "root label"] as const)(
    "refuses %s drift during a real byte review",
    async (kind) => {
      await importedFixture();
      const before = await inventory();
      const original = RenameEvidenceService.prototype.reviewRendition;
      vi.spyOn(RenameEvidenceService.prototype, "reviewRendition").mockImplementationOnce(
        async function (this: RenameEvidenceService, target) {
          const evidence = await original.call(this, target);
          if (kind === "actor")
            await ctx.handle.db
              .updateTable("users")
              .set({ role: "user" })
              .where("id", "=", actorId)
              .execute();
          else
            await ctx.handle.db
              .updateTable("root_folders")
              .set({ label: "Changed archive" })
              .where("id", "=", rootId)
              .execute();
          return evidence;
        }
      );
      const response = await app.inject({ url: reviewPath(), headers });
      expect(response.statusCode, response.body).toBe(kind === "actor" ? 403 : 409);
      expect(await inventory()).toEqual(before);
      expect(await readFile(source)).toEqual(bytes);
    }
  );
  it.skipIf(process.platform !== "linux")("keeps rendition claims closed for absent, revoked and tampered relocation proof", async () => {
    await importedFixture(true, true);
    const review = await app.inject({ url: reviewPath(), headers });
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organize`,
      headers,
      payload: { version: 1, editionId, fileAssetId, reviewToken: review.json().reviewToken },
    });
    expect(response.statusCode, response.body).toBe(202);
    const planId = response.json().planId as string;
    const db = ctx.handle.db;
    const claim = (id?: string) =>
      hasProtectedFileClaim(db, { fileAssetId, reviewedMusicRenditionRenamePlanId: id });
    expect(await claim()).toBe(true);
    expect(await claim("rename-" + "a".repeat(64))).toBe(true);
    expect(await claim(planId)).toBe(true); // queued is not execution authority
    await db
      .updateTable("rename_operations")
      .set({ status: "executing" })
      .where("plan_id", "=", planId)
      .execute();
    expect(await claim(planId)).toBe(false);
    const operation = await db.selectFrom("rename_operations").select("resource_ref").where("plan_id", "=", planId).executeTakeFirstOrThrow();
    await db.updateTable("rename_operations").set({ status: "x".repeat(2_000_000) as "planned" }).where("plan_id", "=", planId).execute();
    expect(await claim(planId)).toBe(true);
    await db.updateTable("rename_operations").set({ status: "executing", resource_ref: "x".repeat(2_000_000) }).where("plan_id", "=", planId).execute();
    expect(await claim(planId)).toBe(true);
    await db.updateTable("rename_operations").set(operation).where("plan_id", "=", planId).execute();
    expect(await claim(planId)).toBe(false);
    const stagedId = randomUUID();
    const stamp = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id: stagedId,
        correlation_id: stagedId,
        plan: "{}",
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    await sql`insert into staged_derivations (id, kind, resource_ref, request_key, source_file_asset_id, active_source_file_asset_id,
      copy_plan_id, stage_path, target_path, intent, phase, created_at, updated_at)
      values (${stagedId}, 'mp3_tags', 'music:synthetic', ${stagedId}, ${fileAssetId}, ${fileAssetId}, ${stagedId}, ${source + ".stage"}, ${source + ".target"}, '{}', 'needs_review', ${stamp}, ${stamp})`.execute(
      db
    );
    expect(await claim(planId)).toBe(true);
    await db.deleteFrom("staged_derivations").where("id", "=", stagedId).execute();
    await db.deleteFrom("import_plans").where("id", "=", stagedId).execute();
    expect(await claim(planId)).toBe(false);
    const asset = await db
      .selectFrom("file_assets")
      .select(["device_id", "inode"])
      .where("id", "=", fileAssetId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("file_assets")
      .set({ device_id: null })
      .where("id", "=", fileAssetId)
      .execute();
    expect(await claim(planId)).toBe(true); // malformed exact row is still a global hold
    await db.updateTable("file_assets").set(asset).where("id", "=", fileAssetId).execute();
    const mappings = await db
      .selectFrom("music_representation_files")
      .select("file_asset_id")
      .where("file_asset_id", "!=", fileAssetId)
      .execute();
    expect(mappings.length).toBeGreaterThan(0);
    for (const mapping of mappings)
      expect(
        await hasProtectedFileClaim(db, {
          fileAssetId: mapping.file_asset_id,
          reviewedMusicRenditionRenamePlanId: planId,
        })
      ).toBe(true);
    await db
      .updateTable("rename_operations")
      .set({ status: "cancelled" })
      .where("plan_id", "=", planId)
      .execute();
    expect(await claim(planId)).toBe(true);
    await db
      .updateTable("rename_operations")
      .set({ status: "executing" })
      .where("plan_id", "=", planId)
      .execute();
    await db
      .updateTable("file_operations")
      .set({ expected: "{}" })
      .where("plan_id", "=", planId)
      .where("kind", "=", "place")
      .execute();
    expect(await claim(planId)).toBe(true);
    expect(await readFile(source)).toEqual(bytes);
  });
  for (const crash of [false, true])
    it.skipIf(process.platform !== "linux")(
      `organizes through the actual worker and keeps original import receipt continuity (crash=${crash})`,
      async () => {
        const f = await importedFixture(true, true);
        const sibling = await f.siblingSnapshot();
        expect(sibling).not.toBeNull();
        if (crash) {
          const crashed = new RenameOperationsService(ctx.handle.db, runtime, {
            afterJournal: async () => {
              throw new Error("Synthetic post-placement interruption");
            },
          });
          vi.spyOn(runtime.renameOperations, "execute").mockImplementation(
            (plan, resume, context) => crashed.execute(plan, resume, context)
          );
        }
        const review = await app.inject({ url: reviewPath(), headers });
        expect(review.statusCode, review.body).toBe(200);
        const view = review.json();
        expect(view.access.canOrganize).toBe(true);
        const response = await app.inject({
          method: "POST",
          url: `${base()}/organize`,
          headers,
          payload: { version: 1, editionId, fileAssetId, reviewToken: view.reviewToken },
        });
        expect(response.statusCode, response.body).toBe(202);
        const ack = response.json();
        expect(ack.target).toEqual(target());
        await runtime.engine.start();
        try {
          await vi.waitFor(
            async () => {
              const job = await runtime.engine.get(ack.jobId);
              const steps = await ctx.handle.db
                .selectFrom("file_operations")
                .select(["kind", "state", "error"])
                .where("plan_id", "=", ack.planId)
                .execute();
              expect(job?.status, JSON.stringify({ error: job?.error, steps })).toBe(
                crash ? "failed" : "succeeded"
              );
            },
            { timeout: 15000, interval: 25 }
          );
        } finally {
          await runtime.engine.stop();
        }
        if (crash) {
          const pending = await app.inject({
            url: `${base()}/organization-history?${new URLSearchParams({ editionId, fileAssetId })}`,
            headers,
          });
          expect(pending.statusCode, pending.body).toBe(200);
          expect(pending.json().operations).toMatchObject([
            { planId: ack.planId, status: "metadata_pending", canRecover: true },
          ]);
          const journal = await ctx.handle.db
            .selectFrom("file_operations")
            .selectAll()
            .where("plan_id", "=", ack.planId)
            .execute();
          const recovery = await app.inject({
            method: "POST",
            url: `${base()}/organization-recover`,
            headers,
            payload: { version: 1, editionId, fileAssetId, planId: ack.planId },
          });
          expect(recovery.statusCode, recovery.body).toBe(202);
          const repeated = await app.inject({
            method: "POST",
            url: `${base()}/organization-recover`,
            headers,
            payload: { version: 1, editionId, fileAssetId, planId: ack.planId },
          });
          expect(repeated.statusCode, repeated.body).toBe(202);
          expect(repeated.json()).toEqual(recovery.json());
          await runtime.engine.start();
          try {
            await vi.waitFor(
              async () => {
                const job = await runtime.engine.get(recovery.json().jobId);
                expect(job?.status, job?.error ?? undefined).toBe("succeeded");
              },
              { timeout: 15000, interval: 25 }
            );
          } finally {
            await runtime.engine.stop();
          }
          expect(
            await ctx.handle.db
              .selectFrom("file_operations")
              .selectAll()
              .where("plan_id", "=", ack.planId)
              .execute()
          ).toEqual(journal);
        }
        const history = await app.inject({
          url: `${base()}/organization-history?${new URLSearchParams({ editionId, fileAssetId })}`,
          headers,
        });
        expect(history.statusCode, history.body).toBe(200);
        expect(history.json().operations).toMatchObject([
          { planId: ack.planId, status: "completed", canRecover: false },
        ]);
        expect(history.body).not.toContain(folder);
        const current = await ctx.handle.db
          .selectFrom("file_assets")
          .select("path")
          .where("id", "=", fileAssetId)
          .executeTakeFirstOrThrow();
        expect(
          path.relative(path.dirname(f.originalPath), current.path).split(path.sep).join("/")
        ).toBe(view.proposedRelativePath);
        expect(await readFile(current.path)).toEqual(bytes);
        expect(await readFile(f.originalPath)).toEqual(bytes);
        const confirmation = await f.importer.reconcileRenditionTransfer(f.request);
        expect(confirmation.status).toBe("imported");
        expect(confirmation.fulfilled[0]?.file).toBe(current.path);
        expect(await f.siblingSnapshot()).toEqual(sibling);
        expect((await f.importer.reconcileRenditionTransfer(f.siblingRequest!)).status).toBe(
          "imported"
        );
        expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(
          [{ track_id: trackId, file_asset_id: f.originalId }]
        );
      }
    );
  it("returns exact scoped empty organization history without private paths or mutations", async () => {
    const f = await importedFixture();
    const before = await inventory();
    const response = await app.inject({
      url: `${base()}/organization-history?${new URLSearchParams({ editionId, fileAssetId })}`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ version: 1, target: target(), operations: [] });
    expect(response.body).not.toContain(folder);
    expect(await inventory()).toEqual(before);
    expect(await readFile(f.originalPath)).toEqual(bytes);
  });
  it("refuses recovery of an unknown or foreign plan before enqueue", async () => {
    await importedFixture();
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organization-recover`,
      headers,
      payload: { version: 1, editionId, fileAssetId, planId: `rename-${"f".repeat(64)}` },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
  it("refuses scoped cancellation of an unknown plan without jobs, journals or file changes", async () => {
    await importedFixture();
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organization-cancel`,
      headers,
      payload: cancellationIntent(`rename-${"f".repeat(64)}`),
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
  async function plannedFixture() {
    const original = await importedFixture(true, true);
    const evidence = await new RenameOperationsService(
      ctx.handle.db,
      runtime
    ).evidence.reviewRendition(target());
    // Persist a reviewed plan only; no executor or native folder-placement proof is claimed.
    await new ImportExecutor(ctx.handle.db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
      evidence.plan,
      async (trx) => {
        const now = new Date().toISOString();
        await trx
          .insertInto("rename_operations")
          .values({
            plan_id: evidence.plan.id,
            resource_ref: evidence.resourceRef,
            file_asset_id: fileAssetId,
            active_file_asset_id: fileAssetId,
            payload: JSON.stringify(evidence),
            status: "planned",
            actor_id: actorId,
            error: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
    );
    return { ...original, evidence };
  }
  it("cancels the exact unplaced plan idempotently without touching original bytes or import evidence", async () => {
    const f = await plannedFixture();
    const sibling = await f.siblingSnapshot();
    expect(sibling).not.toBeNull();
    const before = await inventory();
    const history = await app.inject({
      url: `${base()}/organization-history?${new URLSearchParams({ editionId, fileAssetId })}`,
      headers,
    });
    expect(history.statusCode, history.body).toBe(200);
    expect(history.json().operations).toMatchObject([
      { planId: f.evidence.plan.id, canCancel: true, canRecover: false },
    ]);
    expect(history.body).not.toContain(folder);
    const request = {
      method: "POST" as const,
      url: `${base()}/organization-cancel`,
      headers,
      payload: cancellationIntent(f.evidence.plan.id),
    };
    const response = await app.inject(request);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      version: 1,
      target: target(),
      planId: f.evidence.plan.id,
      status: "cancelled",
    });
    const after = await inventory();
    expect(after.operations[0]).toMatchObject({ status: "cancelled", active_file_asset_id: null });
    expect(after.plans.find((row) => row.id === f.evidence.plan.id)?.status).toBe("invalidated");
    for (const key of [
      "jobs",
      "files",
      "claims",
      "mappings",
      "slots",
      "fulfillments",
      "imports",
    ] as const)
      expect(after[key], key).toEqual(before[key]);
    expect(after.events.filter((row) => row.type === "library.rename_cancelled")).toHaveLength(1);
    expect(
      JSON.parse(after.events.find((row) => row.type === "library.rename_cancelled")!.payload)
    ).toEqual({ planId: f.evidence.plan.id, target: target(), actorUserId: actorId });
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(f.originalPath)).toEqual(bytes);
    expect((await f.importer.reconcileRenditionTransfer(f.request)).status).toBe("imported");
    expect(await f.siblingSnapshot()).toEqual(sibling);
    expect((await f.importer.reconcileRenditionTransfer(f.siblingRequest!)).status).toBe(
      "imported"
    );
    const again = await app.inject(request);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toEqual(response.json());
    expect(await inventory()).toEqual(after);
  });
  it("requires an explicit current actor in cancellation intent", async () => {
    const f = await plannedFixture();
    const before = await inventory();
    const { expectedActorUserId: _actor, ...withoutActor } = cancellationIntent(f.evidence.plan.id);
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organization-cancel`,
      headers,
      payload: withoutActor,
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(await inventory()).toEqual(before);
  });
  it("refuses another valid admin session adopting the displayed actor's cancellation intent", async () => {
    const f = await plannedFixture();
    const otherId = randomUUID();
    const now = new Date().toISOString();
    await ctx.handle.db
      .insertInto("users")
      .values({
        id: otherId,
        username: "second-admin",
        password_hash: "not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const session = await createSession(ctx.handle.db, otherId, {});
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organization-cancel`,
      headers: { cookie: `mediarr_session=${app.signCookie(session.token)}` },
      payload: cancellationIntent(f.evidence.plan.id),
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
  it("rolls back cancellation when its durable audit record cannot commit", async () => {
    const f = await plannedFixture();
    await sql`CREATE TRIGGER fixture_deny_cancel_audit BEFORE INSERT ON events WHEN NEW.type = 'library.rename_cancelled' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`.execute(
      ctx.handle.db
    );
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organization-cancel`,
      headers,
      payload: cancellationIntent(f.evidence.plan.id),
    });
    expect(response.statusCode, response.body).toBe(500);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    expect(await readFile(f.originalPath)).toEqual(bytes);
  });
  it.each(["albumIdentityId", "editionId", "representationId", "trackId", "fileAssetId"] as const)(
    "refuses cancellation in another %s scope",
    async (field) => {
      const f = await plannedFixture();
      const before = await inventory();
      const foreign = { ...target(), [field]: randomUUID() };
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/music/albums/${foreign.albumIdentityId}/representations/${foreign.representationId}/tracks/${foreign.trackId}/organization-cancel`,
        headers,
        payload: cancellationIntent(f.evidence.plan.id, foreign),
      });
      expect(response.statusCode, response.body).toBe(404);
      expect(await inventory()).toEqual(before);
      expect(await readFile(source)).toEqual(bytes);
    }
  );
  it.each(["executing", "metadata_pending", "completed"] as const)(
    "cannot cancel a %s operation",
    async (status) => {
      const f = await plannedFixture();
      await ctx.handle.db
        .updateTable("rename_operations")
        .set({ status, ...(status === "completed" ? { active_file_asset_id: null } : {}) })
        .where("plan_id", "=", f.evidence.plan.id)
        .execute();
      const before = await inventory();
      const response = await app.inject({
        method: "POST",
        url: `${base()}/organization-cancel`,
        headers,
        payload: cancellationIntent(f.evidence.plan.id),
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(await inventory()).toEqual(before);
      expect(await readFile(source)).toEqual(bytes);
    }
  );
  it.each(["source changed", "destination occupied", "Observe"] as const)(
    "keeps cancellation closed when %s",
    async (condition) => {
      const f = await plannedFixture();
      const destination = f.evidence.files[0]!.targetPath;
      if (condition === "source changed") await writeFile(source, "changed synthetic bytes");
      if (condition === "destination occupied") {
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, "occupied synthetic bytes");
      }
      if (condition === "Observe") await runtime.mode.setObserve(true);
      const before = await inventory();
      const history = await app.inject({
        url: `${base()}/organization-history?${new URLSearchParams({ editionId, fileAssetId })}`,
        headers,
      });
      expect(history.statusCode, history.body).toBe(200);
      expect(history.json().operations).toMatchObject([
        { planId: f.evidence.plan.id, canCancel: false },
      ]);
      const response = await app.inject({
        method: "POST",
        url: `${base()}/organization-cancel`,
        headers,
        payload: cancellationIntent(f.evidence.plan.id),
      });
      expect(response.statusCode, response.body).toBe(condition === "Observe" ? 503 : 409);
      expect(await inventory()).toEqual(before);
      expect(await readFile(source)).toEqual(
        condition === "source changed" ? Buffer.from("changed synthetic bytes") : bytes
      );
      if (condition === "destination occupied")
        expect(await readFile(destination, "utf8")).toBe("occupied synthetic bytes");
      expect(await readFile(f.originalPath)).toEqual(bytes);
    }
  );
  it("refuses rendition plan cancellation by a viewer before any mutation", async () => {
    await ctx.handle.db
      .updateTable("users")
      .set({ role: "user" })
      .where("id", "=", actorId)
      .execute();
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organization-cancel`,
      headers,
      payload: cancellationIntent(`rename-${"f".repeat(64)}`),
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
  it("offers pure review-required feedback for an unclassified mapped asset without inferring codec from its suffix", async () => {
    const before = await inventory();
    const response = await app.inject({ url: reviewPath(), headers });
    expect(response.statusCode, response.body).toBe(200);
    const view = response.json();
    expect(view).toMatchObject({
      version: 1,
      target: target(),
      slotKey: "flac",
      root: { id: rootId, label: "Archive" },
      status: "needs_review",
      currentRelativePath: "unclassified.flac",
      proposedRelativePath: null,
      reviewToken: null,
      access: { canOrganize: false },
    });
    expect(view.access.reason).toEqual(expect.any(String));
    expect(response.body).not.toContain(folder);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
  it("requires current admin review even for an authenticated viewer", async () => {
    await ctx.handle.db
      .updateTable("users")
      .set({ role: "user" })
      .where("id", "=", actorId)
      .execute();
    const before = await inventory();
    const response = await app.inject({ url: reviewPath(), headers });
    expect(response.statusCode, response.body).toBe(403);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
  it("refuses a caller-invented review token before creating jobs or rename journals", async () => {
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `${base()}/organize`,
      headers,
      payload: { version: 1, editionId, fileAssetId, reviewToken: "b".repeat(64) },
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });
});
