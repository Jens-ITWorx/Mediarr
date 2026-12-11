import { randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NamingEngine } from "@mediarr/naming";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import {
  FileAssetRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  ImportExecutor,
  MusicRenameProofConflict,
  OwnershipGraph,
  RemotePathMapper,
  captureTargetContainment,
  planImport,
  parseMusicRenameEvidence,
  readMusicReceiptChain,
  sourceContentSnapshot,
  statIdentity,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { captureMusicRenditionBinding, type MusicRenditionBinding } from "./rendition-binding.js";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./rendition-desired-assignment.js";
import { SoulseekMusicImport } from "./import.js";
import { captureMusicImportBinding } from "./binding.js";
import { down, up } from "../../database/src/migrations/0097_music_rendition_imports.js";

describe.each(await testDialects())("root-bound Music rendition import [$name]", ({ create }) => {
  let ctx: TestDbContext, db: Db, temp: string;
  let albumId: string, editionId: string;
  let bindings: MusicRenditionBinding[];
  const bytes = Buffer.from("disposable rendition fixture, not native codec evidence");
  const mutate = () => mintTestCapability("DB_MUTATE", "test.rendition-import");
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "mediarr-rendition-import-"));
    const music = new MusicRepository(db);
    const artistId = await music.createArtist({ name: "Rendition artist" });
    ({ albumId, editionId } = await music.addAlbum(artistId, {
      title: "Same edition",
      tracks: [{ disc: 1, track: 1, title: "First track", durationSeconds: 60 }],
    }));
    const slots = [];
    const ids = [randomUUID(), randomUUID()];
    for (const [index, codec] of ["flac", "mp3"].entries()) {
      const rootFolderId = await new RootFolderRepository(db).create({
        domain: "music",
        path: path.join(temp, codec),
        label: codec,
      });
      slots.push({
        key: codec,
        label: codec,
        qualityProfileId: null,
        rootFolderId,
        clientTag: `music-${codec}`,
        required: true,
        audioTarget: {
          version: 1 as const,
          tier: codec === "flac" ? ("lossless" as const) : ("lossy" as const),
          codec,
        },
      });
      await mkdir(path.join(temp, "downloads", codec), { recursive: true });
      await writeFile(path.join(temp, "downloads", codec, `01 First track.${codec}`), bytes);
      if (index === 1)
        await new PolicyRepository(db).setFields(
          { scopeType: "representation", scopeId: ids[index]! },
          { minFormatTier: "lossy" }
        );
    }
    const profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Two roots",
      slots,
    });
    for (const [index, slot] of slots.entries()) {
      await db
        .insertInto("music_representations")
        .values({
          id: ids[index]!,
          edition_id: editionId,
          profile_id: profileId,
          root_folder_id: slot.rootFolderId,
          slot_key: slot.key,
          audio_target: JSON.stringify(slot.audioTarget),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
    }
    bindings = await Promise.all(
      ids.map((representationId) =>
        captureMusicRenditionBinding(db, { albumIdentityId: albumId, editionId, representationId })
      )
    );
  });
  afterEach(async () => {
    await ctx.cleanup();
    await rm(temp, { recursive: true, force: true });
  });
  const input = (index: number, transferId = randomUUID()) => ({
    resourceRef: `music-rendition:${bindings[index]!.representationId}`,
    albumIdentityId: albumId,
    completedPath: bindings[index]!.slotKey,
    transferId,
    binding: bindings[index]!,
    policy: { requireLossless: index === 0, preserveSource: false },
  });
  const importer = (
    codec: string,
    overrides: Partial<ConstructorParameters<typeof SoulseekMusicImport>[1]> = {},
    connection = db
  ) =>
    new SoulseekMusicImport(connection, {
      musicLibraryRoot: path.join(temp, "must-not-use-legacy-root"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([
        { remotePrefix: path.join(temp, "downloads"), localPrefix: path.join(temp, "downloads") },
      ]),
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: codec, duration: "60" },
          streams: [{ codec_type: "audio", codec_name: codec, channels: 2 }],
        }),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: mutate,
      ...overrides,
    });
  it("preserves actual imported bytes and filled immutable recipes while storing future wishes", async () => {
    expect((await importer("flac").importRenditionTransfer(input(0))).status).toBe("imported");
    const retained = await inventory();
    expect(retained.intents).toHaveLength(1);
    expect(retained.anchors).toHaveLength(1);
    expect(retained.plans).toHaveLength(1);
    expect(retained.steps.length).toBeGreaterThan(0);
    const file = await slotFile(0);
    const beforeBytes = await readFile(file.path);
    const target = {
      albumIdentityId: albumId,
      editionId,
      representationId: bindings[0]!.representationId,
    };
    const before = await readMusicRenditionDesiredAssignment(db, target);
    const saved = await saveMusicRenditionDesiredAssignment(
      db,
      target,
      {
        expectedRevision: before.revision,
        assignment: {
          profileId: bindings[0]!.profileId,
          rootFolderId: bindings[1]!.root.id,
          audioTarget: bindings[1]!.audioGoal,
        },
      },
      async () => {}
    );
    expect(saved.source).toBe("desired");
    expect(await inventory()).toEqual(retained);
    expect(await readFile(file.path)).toEqual(beforeBytes);
    expect(await captureMusicRenditionBinding(db, target)).toEqual(bindings[0]);
  });
  async function inventory() {
    return {
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      mappings: await db
        .selectFrom("music_representation_files")
        .selectAll()
        .orderBy("representation_id")
        .execute(),
      legacy: await db.selectFrom("track_file_mappings").selectAll().execute(),
      intents: await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .orderBy("plan_id")
        .execute(),
      anchors: await db
        .selectFrom("music_rendition_imports")
        .selectAll()
        .orderBy("plan_id")
        .execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      steps: await db
        .selectFrom("file_operations")
        .selectAll()
        .orderBy("plan_id")
        .orderBy("step_index")
        .execute(),
      owners: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
    };
  }
  const receiptOptions = (index: number, excludePlanId?: string) => ({
    ...(excludePlanId === undefined ? {} : { excludePlanId }),
    scope: {
      version: 2 as const,
      albumId,
      editionId,
      representationId: bindings[index]!.representationId,
      trackId: bindings[index]!.tracks[0]!.id,
    },
  });
  async function slotFile(index: number) {
    const mapping = await db
      .selectFrom("music_representation_files")
      .selectAll()
      .where("representation_id", "=", bindings[index]!.representationId)
      .executeTakeFirstOrThrow();
    return db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", mapping.file_asset_id)
      .executeTakeFirstOrThrow();
  }
  async function continuityInventory() {
    return {
      ...(await inventory()),
      physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      renames: await db.selectFrom("rename_operations").selectAll().orderBy("plan_id").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
      slots: await db.selectFrom("music_representations").selectAll().orderBy("id").execute(),
    };
  }
  async function continuityFixture() {
    const originalBytes = Buffer.from("retained continuity original, not native codec evidence");
    const originalPath = path.join(temp, "retained-original.flac");
    await writeFile(originalPath, originalBytes);
    const original = await new FileAssetRepository(db).upsertByPath({
      path: originalPath,
      ...(await statIdentity(originalPath)),
    });
    await db
      .insertInto("track_file_mappings")
      .values({
        file_asset_id: original.id,
        track_id: bindings[0]!.tracks[0]!.id,
      })
      .execute();
    await new OwnershipGraph(db).ingestLibraryFile(original.id, originalPath);
    bindings = await Promise.all(
      bindings.map((binding) =>
        captureMusicRenditionBinding(db, {
          albumIdentityId: albumId,
          editionId,
          representationId: binding.representationId,
        })
      )
    );
    const requests = [input(0), input(1)];
    for (const [index, codec] of ["flac", "mp3"].entries())
      expect((await importer(codec).importRenditionTransfer(requests[index]!)).status).toBe(
        "imported"
      );
    const before = await continuityInventory();
    expect(before.legacy).toEqual([
      { track_id: bindings[0]!.tracks[0]!.id, file_asset_id: original.id },
    ]);
    expect(before.mappings).toHaveLength(2);
    return { requests, original, originalPath, originalBytes, before };
  }
  async function readSlotChain(index: number, connection = db, excludePlanId?: string) {
    return readMusicReceiptChain(
      connection,
      (await slotFile(index)).id,
      receiptOptions(index, excludePlanId)
    );
  }
  async function confirmContinuity(
    request: ReturnType<typeof input>,
    index: number,
    currentPath: string
  ) {
    const before = await continuityInventory();
    let effects = 0;
    const readonly = db.withPlugin({
      transformQuery({ node }) {
        if (["InsertQueryNode", "UpdateQueryNode", "DeleteQueryNode"].includes(node.kind)) {
          effects++;
          throw new Error("Terminal continuity proof must not write");
        }
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    });
    const denied = async () => {
      effects++;
      return null;
    };
    const service = importer(
      index === 0 ? "flac" : "mp3",
      {
        authorizeWrite: denied,
        authorizeMutate: denied,
        pathMapper: { toContainedRelative: denied },
        ffprobeRunner: async () => {
          effects++;
          throw new Error("No probe during continuity proof");
        },
      },
      readonly
    );
    for (let repeat = 0; repeat < 2; repeat++) {
      const result = await service.reconcileRenditionTransfer(request);
      expect(result.status).toBe("imported");
      expect(result.fulfilled).toHaveLength(1);
      expect(result.fulfilled[0]!.file).toBe(currentPath);
    }
    expect(effects).toBe(0);
    expect(await continuityInventory()).toEqual(before);
  }
  // Historical proof fixture only: this does not authorize a public slot rename or bypass its writer.
  async function renditionEdge(
    index: number,
    label: string,
    mode: "committed" | "metadata_pending" | "physical_only" | "active" = "committed"
  ) {
    const seed = await readSlotChain(index);
    expect(seed).toMatchObject({ version: 2, representationId: bindings[index]!.representationId });
    if (!seed) throw new Error("Expected an anchored rendition receipt");
    const file = await slotFile(index);
    const target = path.join(
      path.dirname(seed.currentPath),
      `${label}.${index === 0 ? "flac" : "mp3"}`
    );
    const snapshot = await sourceContentSnapshot(seed.currentPath);
    const token = randomBytes(32).toString("hex");
    const plan = await planImport({
      files: [
        {
          sourcePath: seed.currentPath,
          targetPath: target,
          sourceContentSha256: snapshot.sha256,
          role: "media",
        },
      ],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    });
    expect(plan.collisions).toEqual([]);
    plan.files[0]!.sourceLinkCount = (await lstat(seed.currentPath)).nlink;
    expect(plan.files[0]!).toMatchObject({
      strategy: "move",
      crossDevice: false,
      sourceLinkCount: 1,
    });
    plan.id = `rename-${token}`;
    plan.correlationId = plan.id;
    plan.captureTargetIdentity = true;
    const artist = await db
      .selectFrom("album_groups")
      .select("artist_identity_id")
      .where("identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    const claims = await db
      .selectFrom("ownership_claims")
      .select(["id", "physical_file_id"])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", file.id)
      .where("active", "=", 1)
      .execute();
    const proof = {
      version: 1,
      token,
      resourceRef: `album:${albumId}`,
      fileAsset: { ...file, media_info: null, quick_hash: null, import_revision: null },
      bindings: JSON.stringify({
        kind: "music-rendition",
        version: 2,
        ownership: {
          fileAssetId: file.id,
          albumId,
          artistId: artist.artist_identity_id,
          editionId,
          representationId: bindings[index]!.representationId,
          trackId: bindings[index]!.tracks[0]!.id,
          anchor: null,
        },
        album: { title: bindings[index]!.title, year: bindings[index]!.releaseYear },
        artist: { name: bindings[index]!.artist },
        edition: { name: null },
        track: { title: "First track", disc: 1, track: 1 },
        root: {
          id: bindings[index]!.root.id,
          kind: "library",
          path: bindings[index]!.root.path,
          writable: true,
          domain: "music",
        },
        naming: { trackFile: "{Title}" },
        receiptChain: {
          version: 2,
          importPlanId: seed.importPlanId,
          importDigest: seed.importDigest,
          predecessorPlanId: seed.predecessorPlanId,
          predecessorDigest: seed.predecessorDigest,
          chainDigest: seed.chainDigest,
        },
        fileOwnership: {
          deviceId: file.device_id,
          inode: file.inode,
          sizeBytes: file.size_bytes,
          linkCount: 1,
          claims: claims.map((claim) => ({ id: claim.id, physicalFileId: claim.physical_file_id })),
        },
      }),
      row: {
        fileAssetId: file.id,
        currentPath: seed.currentPath,
        proposedPath: target,
        status: "ready",
        representation: bindings[index]!.slotKey,
        quality: null,
        releaseGroup: null,
        warnings: [],
        companions: [],
        companionsTruncated: false,
      },
      files: [
        {
          sourcePath: seed.currentPath,
          targetPath: target,
          deviceId: file.device_id,
          inode: file.inode,
          sizeBytes: file.size_bytes,
          sha256: snapshot.sha256,
          sourceContainment: await captureTargetContainment(
            bindings[index]!.root.path,
            seed.currentPath
          ),
          targetContainment: await captureTargetContainment(bindings[index]!.root.path, target),
          artifactIds: [],
        },
      ],
      plan,
    };
    expect(file.import_quality === null || file.import_quality.length <= 1000).toBe(true);
    // Check the unchanged common envelope, not rendition authority; this v1-shaped copy is never stored.
    const slotBinding = JSON.parse(proof.bindings);
    const { representationId: slotId, ...legacyOwnership } = slotBinding.ownership;
    expect(slotId).toBe(bindings[index]!.representationId);
    const commonEnvelope = parseMusicRenameEvidence(
      JSON.stringify({
        ...proof,
        bindings: JSON.stringify({
          ...slotBinding,
          kind: "music",
          version: 1,
          ownership: legacyOwnership,
          root: { ...slotBinding.root, id: "library:music" },
          receiptChain: { ...slotBinding.receiptChain, version: 1 },
        }),
      })
    );
    expect(commonEnvelope.plan).toEqual(plan);
    expect(commonEnvelope.fileAsset).toEqual(proof.fileAsset);
    const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);
    const now = new Date().toISOString();
    if (mode !== "active") {
      await rename(seed.currentPath, target);
      const identity = await statIdentity(target);
      const receipt = {
        type: "file",
        deviceId: identity.deviceId,
        inode: identity.inode,
        sizeBytes: identity.sizeBytes,
        sha256: snapshot.sha256,
      };
      for (const step of await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", plan.id)
        .execute())
        await db
          .updateTable("file_operations")
          .set({
            state: "done",
            attempt: 1,
            started_at: now,
            finished_at: now,
            error: null,
            expected:
              step.kind === "place"
                ? JSON.stringify({ ...JSON.parse(step.expected), targetReceipt: receipt })
                : step.expected,
          })
          .where("id", "=", step.id)
          .execute();
      await db
        .updateTable("import_plans")
        .set({ status: "completed", completed_at: now, updated_at: now })
        .where("id", "=", plan.id)
        .execute();
    }
    if (mode !== "physical_only")
      await db
        .insertInto("rename_operations")
        .values({
          plan_id: plan.id,
          resource_ref: proof.resourceRef,
          file_asset_id: file.id,
          active_file_asset_id: mode === "committed" ? null : file.id,
          status:
            mode === "committed" ? "completed" : mode === "active" ? "planned" : "metadata_pending",
          actor_id: null,
          payload: JSON.stringify(proof),
          error: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    if (mode === "committed")
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("file_assets")
          .set({ path: target, mtime: file.mtime, updated_at: now })
          .where("id", "=", file.id)
          .where("path", "=", seed.currentPath)
          .execute();
        await new OwnershipGraph(trx).ingestLibraryFile(file.id, target);
      });
    return { proof, fileId: file.id, target, originalPath: seed.originalPath };
  }
  describe("rendition receipt continuity", () => {
    it("refuses a journal origin whose library root differs from the bound slot root", async () => {
      const f = await continuityFixture();
      const file = await slotFile(0);
      const intent = f.before.intents.find((row) => row.file_asset_id === file.id)!;
      const payload = JSON.parse(intent.payload);
      payload.libraryRoot = temp;
      payload.containment = await captureTargetContainment(temp, file.path);
      await db
        .updateTable("music_import_fulfillments")
        .set({ payload: JSON.stringify(payload) })
        .where("plan_id", "=", intent.plan_id)
        .execute();
      const before = await continuityInventory();
      await expect(readSlotChain(0)).rejects.toBeInstanceOf(MusicRenameProofConflict);
      expect(await continuityInventory()).toEqual(before);
    });
    it.each([0, 1])(
      "reads a real completed slot %s import through the explicit v2 scope without rewriting saved evidence",
      async (index) => {
        const f = await continuityFixture();
        const file = await slotFile(index);
        const intent = f.before.intents.find((row) => row.file_asset_id === file.id)!;
        const payload = JSON.parse(intent.payload);
        const chain = await readSlotChain(index);
        expect(chain).toMatchObject({
          version: 2,
          importPlanId: intent.plan_id,
          albumId,
          editionId,
          representationId: bindings[index]!.representationId,
          trackId: bindings[index]!.tracks[0]!.id,
          originalBinding: payload.binding,
          originalPath: file.path,
          currentPath: file.path,
          renameCount: 0,
          predecessorPlanId: null,
          predecessorDigest: null,
        });
        expect(chain?.originalBinding).toEqual(f.requests[index]!.binding);
        await confirmContinuity(f.requests[index]!, index, file.path);
        expect(await continuityInventory()).toEqual(f.before);
        expect(await readFile(f.originalPath)).toEqual(f.originalBytes);
      }
    );
    it("retains zero-link shared-object replay without granting a rename edge", async () => {
      const f = await continuityFixture();
      const file = await slotFile(0);
      const alias = path.join(temp, "held-source.flac");
      await link(file.path, alias);
      await db
        .updateTable("file_assets")
        .set({ link_count: 2 })
        .where("id", "=", file.id)
        .execute();
      await new OwnershipGraph(db).observeFile(alias, {
        ownerKind: "torrent",
        ownerRef: "continuity-fixture",
      });
      const before = await continuityInventory();
      expect(await readSlotChain(0)).toMatchObject({
        version: 2,
        renameCount: 0,
        currentPath: file.path,
      });
      await confirmContinuity(f.requests[0]!, 0, file.path);
      expect(await continuityInventory()).toEqual(before);
    });
    it.each([1, 2, 8])(
      "confirms %s committed slot-owned journal links while preserving the retained original and sibling",
      async (count) => {
        const f = await continuityFixture();
        let target = (await slotFile(0)).path;
        const savedIntent = f.before.intents.find(
          (row) => row.transfer_id === f.requests[0]!.transferId
        )!;
        const originalPath = JSON.parse(savedIntent.payload).fulfillment.file as string;
        for (let index = 0; index < count; index++)
          target = (await renditionEdge(0, `renamed-${index}`)).target;
        const before = await continuityInventory();
        const chain = await readSlotChain(0);
        expect(chain).toMatchObject({
          version: 2,
          renameCount: count,
          originalPath,
          currentPath: target,
        });
        await confirmContinuity(f.requests[0]!, 0, target);
        expect(await continuityInventory()).toEqual(before);
        const originalIds = new Set([f.original.id, (await slotFile(1)).id]);
        expect(before.files.filter((row) => originalIds.has(row.id))).toEqual(
          f.before.files.filter((row) => originalIds.has(row.id))
        );
        expect(before.owners.filter((row) => originalIds.has(row.owner_ref))).toEqual(
          f.before.owners.filter((row) => originalIds.has(row.owner_ref))
        );
        expect(before.intents).toEqual(f.before.intents);
        expect(before.anchors).toEqual(f.before.anchors);
        expect(before.mappings).toEqual(f.before.mappings);
        const importIds = new Set(f.before.plans.map((row) => row.id));
        expect(before.plans.filter((row) => importIds.has(row.id))).toEqual(f.before.plans);
        expect(before.steps.filter((row) => importIds.has(row.plan_id))).toEqual(f.before.steps);
        expect(before.slots).toEqual(f.before.slots);
        expect(await readFile(f.originalPath)).toEqual(f.originalBytes);
        expect(await readFile((await slotFile(1)).path)).toEqual(bytes);
        expect(await readFile(target)).toEqual(bytes);
        if (count === 8) {
          const active = await renditionEdge(0, "ninth", "active");
          await expect(readSlotChain(0, db, active.proof.plan.id)).rejects.toBeInstanceOf(
            MusicRenameProofConflict
          );
        }
      }
    );
    it.each(["metadata_pending", "physical_only"] as const)(
      "does not admit a %s journal as a committed continuity edge",
      async (mode) => {
        const f = await continuityFixture();
        await renditionEdge(0, "uncommitted", mode);
        const before = await continuityInventory();
        if (mode === "metadata_pending")
          await expect(readSlotChain(0)).rejects.toBeInstanceOf(MusicRenameProofConflict);
        else
          expect(await readSlotChain(0)).toMatchObject({
            version: 2,
            renameCount: 0,
            currentPath: JSON.parse(
              f.before.intents.find((row) => row.transfer_id === f.requests[0]!.transferId)!.payload
            ).fulfillment.file,
          });
        expect((await importer("flac").reconcileRenditionTransfer(f.requests[0]!)).status).toBe(
          "needs_review"
        );
        expect(await continuityInventory()).toEqual(before);
      }
    );
    it("excludes only its exact active own plan while terminal replay holds", async () => {
      const f = await continuityFixture();
      const first = await renditionEdge(0, "first");
      const active = await renditionEdge(0, "next", "active");
      const before = await continuityInventory();
      expect(await readSlotChain(0, db, active.proof.plan.id)).toMatchObject({
        version: 2,
        renameCount: 1,
        currentPath: first.target,
      });
      await expect(readSlotChain(0)).rejects.toBeInstanceOf(MusicRenameProofConflict);
      await expect(readSlotChain(0, db, `rename-${"f".repeat(64)}`)).rejects.toBeInstanceOf(
        MusicRenameProofConflict
      );
      expect((await importer("flac").reconcileRenditionTransfer(f.requests[0]!)).status).toBe(
        "needs_review"
      );
      expect(await continuityInventory()).toEqual(before);
    });
    it.each([
      "raw-path",
      "sibling-owner",
      "canonical-owner",
      "root",
      "anchor",
      "predecessor",
      "receipt",
      "retirement",
      "shared-owner",
    ] as const)(
      "refuses %s drift without restoring links or rewriting an original receipt",
      async (kind) => {
        const f = await continuityFixture();
        const edge = await renditionEdge(0, "current");
        if (kind === "raw-path") {
          const next = path.join(path.dirname(edge.target), "raw-drift.flac");
          await rename(edge.target, next);
          await db
            .updateTable("file_assets")
            .set({ path: next })
            .where("id", "=", edge.fileId)
            .execute();
          await new OwnershipGraph(db).ingestLibraryFile(edge.fileId, next);
        } else if (kind === "sibling-owner") {
          await db
            .updateTable("music_representation_files")
            .set({ file_asset_id: edge.fileId })
            .where("representation_id", "=", bindings[1]!.representationId)
            .execute();
        } else if (kind === "canonical-owner") {
          await db
            .insertInto("track_file_mappings")
            .values({ file_asset_id: edge.fileId, track_id: bindings[0]!.tracks[0]!.id })
            .execute();
        } else if (kind === "shared-owner") {
          const claim = await db
            .selectFrom("ownership_claims")
            .select("physical_file_id")
            .where("owner_kind", "=", "library")
            .where("owner_ref", "=", edge.fileId)
            .where("active", "=", 1)
            .executeTakeFirstOrThrow();
          await db
            .insertInto("ownership_claims")
            .values({
              id: randomUUID(),
              physical_file_id: claim.physical_file_id,
              owner_kind: "torrent",
              owner_ref: "foreign-continuity-owner",
              path: edge.target,
              active: 1,
              created_at: new Date().toISOString(),
              removed_at: null,
            })
            .execute();
        } else if (kind === "root") {
          const changedRoot = path.join(temp, "changed-root");
          await mkdir(changedRoot);
          await db
            .updateTable("root_folders")
            .set({ path: changedRoot })
            .where("id", "=", bindings[0]!.root.id)
            .execute();
        } else if (kind === "anchor") {
          await db
            .updateTable("music_rendition_imports")
            .set({ representation_id: bindings[1]!.representationId })
            .where("representation_id", "=", bindings[0]!.representationId)
            .execute();
        } else if (kind === "predecessor") {
          const binding = JSON.parse(edge.proof.bindings);
          binding.receiptChain.predecessorPlanId = `rename-${"f".repeat(64)}`;
          binding.receiptChain.predecessorDigest = "e".repeat(64);
          edge.proof.bindings = JSON.stringify(binding);
          await db
            .updateTable("rename_operations")
            .set({ payload: JSON.stringify(edge.proof) })
            .where("plan_id", "=", edge.proof.plan.id)
            .execute();
        } else if (kind === "receipt") {
          await db
            .updateTable("file_operations")
            .set({ expected: "{}" })
            .where("plan_id", "=", edge.proof.plan.id)
            .where("kind", "=", "place")
            .execute();
        } else {
          await db
            .updateTable("rename_operations")
            .set({ active_file_asset_id: edge.fileId })
            .where("plan_id", "=", edge.proof.plan.id)
            .execute();
        }
        const before = await continuityInventory();
        await expect(readSlotChain(0)).rejects.toBeInstanceOf(MusicRenameProofConflict);
        expect((await importer("flac").reconcileRenditionTransfer(f.requests[0]!)).status).toBe(
          "needs_review"
        );
        expect(await continuityInventory()).toEqual(before);
        expect(before.intents).toEqual(f.before.intents);
        expect(await readFile(f.originalPath)).toEqual(f.originalBytes);
      }
    );
    it.each(["albumId", "editionId", "representationId", "trackId"] as const)(
      "refuses a mismatched explicit %s scope",
      async (field) => {
        await continuityFixture();
        const file = await slotFile(0);
        const options = receiptOptions(0);
        options.scope[field] =
          field === "representationId" ? bindings[1]!.representationId : randomUUID();
        const before = await continuityInventory();
        await expect(readMusicReceiptChain(db, file.id, options)).rejects.toBeInstanceOf(
          MusicRenameProofConflict
        );
        expect(await continuityInventory()).toEqual(before);
      }
    );
  });
  it("materializes both renditions independently in their bound roots, never in canonical track mappings", async () => {
    expect(await importer("flac").importRenditionTransfer(input(0))).toMatchObject({
      status: "imported",
    });
    expect((await importer("mp3").importRenditionTransfer(input(1))).status).toBe("imported");
    const after = await inventory();
    await expect(down(db as unknown as Parameters<typeof down>[0])).rejects.toThrow(
      /resolved before rollback/
    );
    expect(await inventory()).toEqual(after);
    expect(after.files).toHaveLength(2);
    expect(after.mappings).toHaveLength(2);
    expect(after.legacy).toEqual([]);
    expect(new Set(after.mappings.map((row) => row.track_id)).size).toBe(1);
    for (const binding of bindings) {
      const mapping = after.mappings.find(
        (row) => row.representation_id === binding.representationId
      )!;
      const file = after.files.find((row) => row.id === mapping.file_asset_id)!;
      const relative = path.relative(binding.root.path, file.path);
      expect(relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)).toBe(
        true
      );
      expect(await readFile(file.path)).toEqual(bytes);
      expect(after.owners.some((row) => row.owner_ref === file.id && row.active === 1)).toBe(true);
    }
  });
  it("preserves a retained canonical original and the MP3 slot through FLAC receipt recovery and repeat", async () => {
    const originalBytes = Buffer.from("retained canonical original, not native codec evidence");
    const originalPath = path.join(temp, "retained-original", "01 First track.flac");
    await mkdir(path.dirname(originalPath), { recursive: true });
    await writeFile(originalPath, originalBytes);
    const original = await new FileAssetRepository(db).upsertByPath({
      path: originalPath,
      ...(await statIdentity(originalPath)),
    });
    // Seed the already-retained canonical mapping; fresh imports below use the real slot pipeline.
    await db
      .insertInto("track_file_mappings")
      .values({ track_id: bindings[0]!.tracks[0]!.id, file_asset_id: original.id })
      .execute();
    await new OwnershipGraph(db).ingestLibraryFile(original.id, originalPath);
    bindings = await Promise.all(
      bindings.map((binding) =>
        captureMusicRenditionBinding(db, {
          albumIdentityId: albumId,
          editionId,
          representationId: binding.representationId,
        })
      )
    );
    const retained = (snapshot: Awaited<ReturnType<typeof inventory>>) => ({
      file: snapshot.files.find((file) => file.id === original.id),
      legacy: snapshot.legacy,
      owners: snapshot.owners.filter((owner) => owner.owner_ref === original.id),
    });
    const initial = await inventory();
    expect(originalBytes.length).toBeGreaterThan(0);
    expect(initial.legacy).toEqual([
      { track_id: bindings[0]!.tracks[0]!.id, file_asset_id: original.id },
    ]);
    expect(retained(initial).owners).toHaveLength(1);
    expect(retained(initial).owners[0]!.active).toBe(1);

    const flacRequest = input(0),
      mp3Request = input(1);
    const held = importer("flac", {
      authorizeMutate: async (trx?: Db) =>
        trx?.isTransaction &&
        (await trx
          .selectFrom("import_plans as plan")
          .innerJoin("music_import_fulfillments as intent", "intent.plan_id", "plan.id")
          .select("plan.id")
          .where("intent.transfer_id", "=", flacRequest.transferId)
          .where("plan.status", "=", "completed")
          .executeTakeFirst())
          ? null
          : mutate(),
    });
    expect((await held.importRenditionTransfer(flacRequest)).status).toBe("needs_review");
    const pending = await inventory();
    expect(retained(pending)).toEqual(retained(initial));
    expect(pending.mappings).toEqual([]);
    expect(pending.intents).toHaveLength(1);
    expect(pending.intents[0]!).toMatchObject({
      status: "pending",
      transfer_id: flacRequest.transferId,
    });
    expect(pending.plans[0]!.status).toBe("completed");
    const flacPath = JSON.parse(pending.plans[0]!.plan).files[0].targetPath as string;
    expect(await readFile(flacPath)).toEqual(bytes);
    await expect(
      readFile(path.join(temp, "downloads", "flac", "01 First track.flac"))
    ).rejects.toThrow(/ENOENT/);

    expect((await importer("mp3").importRenditionTransfer(mp3Request)).status).toBe("imported");
    const beforeRecovery = await inventory();
    expect(beforeRecovery.files).toHaveLength(2);
    expect(retained(beforeRecovery)).toEqual(retained(initial));
    const sibling = (snapshot: Awaited<ReturnType<typeof inventory>>) => {
      const mappings = snapshot.mappings.filter(
        (row) => row.representation_id === bindings[1]!.representationId
      );
      const assetIds = new Set(mappings.map((row) => row.file_asset_id));
      const anchors = snapshot.anchors.filter(
        (row) => row.representation_id === bindings[1]!.representationId
      );
      const planIds = new Set(anchors.map((row) => row.plan_id));
      return {
        mappings,
        files: snapshot.files.filter((row) => assetIds.has(row.id)),
        owners: snapshot.owners.filter((row) => assetIds.has(row.owner_ref)),
        anchors,
        intents: snapshot.intents.filter((row) => planIds.has(row.plan_id)),
        plans: snapshot.plans.filter((row) => planIds.has(row.id)),
        steps: snapshot.steps.filter((row) => planIds.has(row.plan_id)),
      };
    };
    expect(sibling(beforeRecovery).mappings).toHaveLength(1);
    expect(sibling(beforeRecovery).anchors).toHaveLength(1);
    let physical = 0;
    const replay = importer("flac", {
      ffprobeRunner: async () => {
        physical++;
        throw new Error("Receipt recovery must not re-probe");
      },
      authorizeWrite: async () => {
        physical++;
        return null;
      },
      pathMapper: {
        toContainedRelative: async () => {
          physical++;
          return null;
        },
      },
    });
    expect((await replay.reconcileRenditionTransfer(flacRequest)).status).toBe("needs_review");
    expect(await inventory()).toEqual(beforeRecovery);
    expect((await replay.importRenditionTransfer(flacRequest)).status).toBe("imported");
    const recovered = await inventory();
    expect(recovered.files).toHaveLength(3);
    expect(recovered.mappings).toHaveLength(2);
    expect(retained(recovered)).toEqual(retained(initial));
    expect(sibling(recovered)).toEqual(sibling(beforeRecovery));
    expect(recovered.plans).toEqual(beforeRecovery.plans);
    expect(recovered.steps).toEqual(beforeRecovery.steps);
    expect(recovered.anchors).toEqual(beforeRecovery.anchors);
    expect(recovered.intents.every((intent) => intent.status === "completed")).toBe(true);
    for (const binding of bindings) {
      expect(binding.editionId).toBe(editionId);
      const mapping = recovered.mappings.find(
        (row) => row.representation_id === binding.representationId
      )!;
      expect(mapping.track_id).toBe(initial.legacy[0]!.track_id);
      expect(mapping.file_asset_id).not.toBe(original.id);
      const file = recovered.files.find((row) => row.id === mapping.file_asset_id)!;
      const relative = path.relative(binding.root.path, file.path);
      expect(relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)).toBe(
        true
      );
      if (binding.representationId === flacRequest.binding.representationId)
        expect(file.path).toBe(flacPath);
      expect(await readFile(file.path)).toEqual(bytes);
    }
    expect((await replay.reconcileRenditionTransfer(flacRequest)).status).toBe("imported");
    expect((await replay.importRenditionTransfer(flacRequest)).status).toBe("imported");
    expect(await inventory()).toEqual(recovered);
    expect(await readFile(originalPath)).toEqual(originalBytes);
    expect(physical).toBe(0);
  });
  it.each([0, 1])("plans named editions inside the exact rendition root (%s)", async (index) => {
    await db
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "Managed {Album} - {Edition}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    await db
      .updateTable("album_editions")
      .set({ name: "Deluxe" })
      .where("id", "=", editionId)
      .execute();
    bindings = await Promise.all(
      bindings.map((binding) =>
        captureMusicRenditionBinding(db, {
          albumIdentityId: albumId,
          editionId,
          representationId: binding.representationId,
        })
      )
    );
    await importer(index === 0 ? "flac" : "mp3", {
      authorizeWrite: async () => null,
    }).importRenditionTransfer(input(index));
    const plans = (await inventory()).plans;
    expect(plans).toHaveLength(1);
    const targetPath = JSON.parse(plans[0]!.plan).files[0].targetPath as string;
    expect(path.relative(bindings[index]!.root.path, targetPath).split(path.sep)).toContain(
      "Managed Same edition - Deluxe"
    );
    expect(targetPath).not.toContain("must-not-use-legacy-root");
    expect(
      await readFile(
        path.join(
          temp,
          "downloads",
          bindings[index]!.slotKey,
          `01 First track.${index === 0 ? "flac" : "mp3"}`
        )
      )
    ).toEqual(bytes);
  });
  it("preserves prepared configuration and pending v1 intent bytes through an empty extension down/up", async () => {
    const planId = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id: planId,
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
    await db
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: planId,
        transfer_id: randomUUID(),
        edition_id: editionId,
        track_id: bindings[0]!.tracks[0]!.id,
        payload: JSON.stringify({
          version: 1,
          binding: await captureMusicImportBinding(db, albumId),
        }),
        status: "pending",
        file_asset_id: null,
        created_at: now,
        completed_at: null,
      })
      .execute();
    const before = {
      slots: await db.selectFrom("music_representations").selectAll().orderBy("id").execute(),
      tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
      intents: await db.selectFrom("music_import_fulfillments").selectAll().execute(),
    };
    await down(db as unknown as Parameters<typeof down>[0]);
    await up(db as unknown as Parameters<typeof up>[0]);
    expect({
      slots: await db.selectFrom("music_representations").selectAll().orderBy("id").execute(),
      tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
      intents: await db.selectFrom("music_import_fulfillments").selectAll().execute(),
    }).toEqual(before);
    expect(await db.selectFrom("music_rendition_imports").selectAll().execute()).toEqual([]);
  });
  it("recovers a completed physical journal without discovering or probing the consumed source and confirms once", async () => {
    await db
      .updateTable("album_editions")
      .set({ name: "Deluxe" })
      .where("id", "=", editionId)
      .execute();
    bindings = await Promise.all(
      bindings.map((binding) =>
        captureMusicRenditionBinding(db, {
          albumIdentityId: albumId,
          editionId,
          representationId: binding.representationId,
        })
      )
    );
    const request = input(0);
    const held = importer("flac", {
      namingEngine: new NamingEngine({ templates: { albumFolder: "{Album} ({Year})" } }),
      authorizeMutate: async (trx?: Db) =>
        trx?.isTransaction &&
        (await trx
          .selectFrom("import_plans")
          .select("id")
          .where("status", "=", "completed")
          .executeTakeFirst())
          ? null
          : mutate(),
    });
    expect((await held.importRenditionTransfer(request)).status).toBe("needs_review");
    const before = await inventory();
    expect(before.files).toEqual([]);
    expect(before.intents[0]!.status).toBe("pending");
    expect(before.plans[0]!.status).toBe("completed");
    const historicalPath = JSON.parse(before.plans[0]!.plan).files[0].targetPath as string;
    expect(historicalPath).not.toContain("Deluxe");
    await db
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "Changed {Album} - {Edition}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    let physical = 0;
    const noPlanning = new NamingEngine();
    const naming = vi.spyOn(noPlanning, "track").mockImplementation(() => {
      physical++;
      throw new Error("Old journals may not be replanned");
    });
    const replay = importer("flac", {
      namingEngine: noPlanning,
      ffprobeRunner: async () => {
        physical++;
        throw new Error("No re-probe");
      },
      authorizeWrite: async () => {
        physical++;
        return null;
      },
      pathMapper: {
        toContainedRelative: async () => {
          physical++;
          return null;
        },
      },
    });
    expect((await replay.reconcileRenditionTransfer(request)).status).toBe("needs_review");
    expect(await inventory()).toEqual(before);
    expect((await replay.importRenditionTransfer(request)).status).toBe("imported");
    const after = await inventory();
    expect(after.files).toHaveLength(1);
    expect(after.files[0]!.path).toBe(historicalPath);
    expect(after.mappings).toHaveLength(1);
    expect(after.legacy).toEqual([]);
    expect((await replay.importRenditionTransfer(request)).status).toBe("imported");
    expect(await inventory()).toEqual(after);
    expect(physical).toBe(0);
    expect(naming).not.toHaveBeenCalled();
  });
  it("keeps a pending old-layout journal instead of planning a new edition folder", async () => {
    await db
      .updateTable("album_editions")
      .set({ name: "Deluxe" })
      .where("id", "=", editionId)
      .execute();
    bindings = await Promise.all(
      bindings.map((binding) =>
        captureMusicRenditionBinding(db, {
          albumIdentityId: albumId,
          editionId,
          representationId: binding.representationId,
        })
      )
    );
    const request = input(0);
    const legacy = importer("flac", {
      authorizeWrite: async () => null,
      namingEngine: new NamingEngine({ templates: { albumFolder: "{Album} ({Year})" } }),
    });
    expect((await legacy.importRenditionTransfer(request)).status).toBe("needs_review");
    const before = await inventory();
    expect(before.plans).toHaveLength(1);
    expect(JSON.parse(before.plans[0]!.plan).files[0].targetPath).not.toContain("Deluxe");
    await db
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "Changed {Album} - {Edition}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    let replanning = 0;
    const noPlanning = new NamingEngine();
    vi.spyOn(noPlanning, "track").mockImplementation(() => {
      replanning++;
      throw new Error("No replan");
    });
    const replay = importer("flac", {
      authorizeWrite: async () => null,
      namingEngine: noPlanning,
      ffprobeRunner: async () => {
        replanning++;
        throw new Error("No probe");
      },
    });
    expect((await replay.importRenditionTransfer(request)).status).toBe("needs_review");
    const after = await inventory();
    expect(after.plans.map((plan) => ({ id: plan.id, plan: plan.plan }))).toEqual(
      before.plans.map((plan) => ({ id: plan.id, plan: plan.plan }))
    );
    expect(after.files).toEqual([]);
    expect(after.mappings).toEqual([]);
    expect(replanning).toBe(0);
  });
  it.each([0, 1])(
    "confirms exact terminal receipts in slot %s after policy/display edits with no grants, SQL writes or source discovery",
    async (index) => {
      const request = input(index);
      const codec = index === 0 ? "flac" : "mp3";
      expect((await importer(codec).importRenditionTransfer(request)).status).toBe("imported");
      await new PolicyRepository(db).setFields(
        { scopeType: "representation", scopeId: bindings[index]!.representationId },
        { requireComplete: false }
      );
      await db
        .updateTable("album_groups")
        .set({ title: "Reviewed display", release_year: 2001 })
        .where("identity_id", "=", albumId)
        .execute();
      const album = await db
        .selectFrom("album_groups")
        .select("artist_identity_id")
        .where("identity_id", "=", albumId)
        .executeTakeFirstOrThrow();
      await db
        .updateTable("artists")
        .set({ name: "Reviewed artist display" })
        .where("identity_id", "=", album.artist_identity_id)
        .execute();
      const before = await inventory();
      let effects = 0;
      const readonly = db.withPlugin({
        transformQuery({ node }) {
          if (["InsertQueryNode", "UpdateQueryNode", "DeleteQueryNode"].includes(node.kind)) {
            effects++;
            throw new Error("Receipt read may not write");
          }
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      });
      const service = importer(
        codec,
        {
          authorizeMutate: async () => {
            effects++;
            return null;
          },
          authorizeWrite: async () => {
            effects++;
            return null;
          },
          pathMapper: {
            toContainedRelative: async () => {
              effects++;
              return null;
            },
          },
          ffprobeRunner: async () => {
            effects++;
            return "{}";
          },
        },
        readonly
      );
      expect((await service.reconcileRenditionTransfer(request)).status).toBe("imported");
      expect(effects).toBe(0);
      expect(await inventory()).toEqual(before);
    }
  );
  it.each(["mapping", "owner", "bytes", "root", "other-slot"])(
    "refuses %s drift on terminal proof without restoring or rewriting anything",
    async (field) => {
      const request = input(0);
      expect((await importer("flac").importRenditionTransfer(request)).status).toBe("imported");
      const original = await inventory();
      if (field === "mapping")
        await db
          .deleteFrom("music_representation_files")
          .where("representation_id", "=", request.binding.representationId)
          .execute();
      if (field === "owner")
        await db
          .updateTable("ownership_claims")
          .set({ active: 0 })
          .where("owner_ref", "=", original.files[0]!.id)
          .execute();
      if (field === "bytes")
        await writeFile(original.files[0]!.path, Buffer.alloc(bytes.length, 65));
      if (field === "root")
        await db
          .updateTable("root_folders")
          .set({ path: path.join(temp, "changed") })
          .where("id", "=", request.binding.root.id)
          .execute();
      const before = await inventory();
      const service = importer("flac", {
        authorizeMutate: async () => null,
        authorizeWrite: async () => null,
      });
      expect(
        (
          await service.reconcileRenditionTransfer(
            field === "other-slot" ? { ...input(1), transferId: request.transferId } : request
          )
        ).status
      ).toBe("needs_review");
      expect(await inventory()).toEqual(before);
    }
  );
  it.each(
    (["pending", "completed"] as const).flatMap((status) =>
      ["attempt", "verify-hash", "completion-time"].map((field) => ({ status, field }))
    )
  )(
    "rejects incomplete $status/$field journal evidence without recording or restoring ownership",
    async ({ status, field }) => {
      const request = input(0);
      const service = importer(
        "flac",
        status === "pending"
          ? {
              authorizeMutate: async (trx?: Db) =>
                trx?.isTransaction &&
                (await trx
                  .selectFrom("import_plans")
                  .select("id")
                  .where("status", "=", "completed")
                  .executeTakeFirst())
                  ? null
                  : mutate(),
            }
          : {}
      );
      expect((await service.importRenditionTransfer(request)).status).toBe(
        status === "pending" ? "needs_review" : "imported"
      );
      const plan = (await inventory()).plans[0]!;
      if (field === "completion-time")
        await db
          .updateTable("import_plans")
          .set({ completed_at: null })
          .where("id", "=", plan.id)
          .execute();
      else {
        const step = await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", plan.id)
          .where("kind", "=", "verify")
          .executeTakeFirstOrThrow();
        await db
          .updateTable("file_operations")
          .set(
            field === "attempt"
              ? { attempt: 0 }
              : {
                  expected: JSON.stringify({
                    ...JSON.parse(step.expected),
                    sourceContentSha256: "b".repeat(64),
                  }),
                }
          )
          .where("id", "=", step.id)
          .execute();
      }
      const before = await inventory();
      const result =
        status === "pending"
          ? await importer("flac").importRenditionTransfer(request)
          : await importer("flac").reconcileRenditionTransfer(request);
      expect(result.status, field).toBe("needs_review");
      expect(await inventory()).toEqual(before);
    }
  );
  it("rejects same-inode same-size target mutation during final SQL receipt confirmation", async () => {
    const request = input(0);
    expect((await importer("flac").importRenditionTransfer(request)).status).toBe("imported");
    const before = await inventory(),
      file = before.files[0]!;
    let changed = false;
    const raced = db.withPlugin({
      transformQuery({ node }) {
        return node;
      },
      async transformResult({ result }) {
        if (
          !changed &&
          result.rows.some(
            (row) =>
              row &&
              typeof row === "object" &&
              "path" in row &&
              row.path === file.path &&
              "id" in row &&
              row.id === file.id
          )
        ) {
          changed = true;
          await writeFile(file.path, Buffer.alloc(bytes.length, 66));
        }
        return result;
      },
    });
    expect((await importer("flac", {}, raced).reconcileRenditionTransfer(request)).status).toBe(
      "needs_review"
    );
    expect(changed).toBe(true);
    expect(await inventory()).toEqual(before);
  });
  it("refuses prepared evidence without current mutation authority before discovery, probing or planning", async () => {
    let effects = 0;
    const service = importer("flac", {
      authorizeMutate: async () => null,
      ffprobeRunner: async () => {
        effects++;
        return "{}";
      },
      pathMapper: {
        toContainedRelative: async () => {
          effects++;
          return null;
        },
      },
    });
    expect((await service.importRenditionTransfer(input(0))).status).not.toBe("imported");
    expect(effects).toBe(0);
    expect((await inventory()).plans).toEqual([]);
  });
  it.each(["root", "policy"])(
    "holds a %s edit made during probing before journal admission or source movement",
    async (field) => {
      const source = path.join(temp, "downloads", "flac", "01 First track.flac");
      const service = importer("flac", {
        ffprobeRunner: async () => {
          if (field === "root")
            await db
              .updateTable("root_folders")
              .set({ path: path.join(temp, "changed-root") })
              .where("id", "=", bindings[0]!.root.id)
              .execute();
          else
            await new PolicyRepository(db).setFields(
              { scopeType: "representation", scopeId: bindings[0]!.representationId },
              { requireComplete: false }
            );
          return JSON.stringify({
            format: { format_name: "flac", duration: "60" },
            streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
          });
        },
      });
      expect((await service.importRenditionTransfer(input(0))).status).toBe("needs_review");
      expect(await readFile(source)).toEqual(bytes);
      expect((await inventory()).plans).toEqual([]);
    }
  );
  it("rejects wrong actual codec even when filename and tier appear compatible", async () => {
    const result = await importer("alac").importRenditionTransfer(input(0));
    expect(result.status).toBe("failed");
    expect(result.rejected[0]!.reason).toMatch(/rendition target/);
    expect((await inventory()).plans).toEqual([]);
  });
});
