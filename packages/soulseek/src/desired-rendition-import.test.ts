import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { RemotePathMapper } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { captureMusicRenditionBinding } from "./rendition-binding.js";
import { captureMusicDesiredRenditionBinding } from "./desired-rendition-binding.js";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./rendition-desired-assignment.js";
import {
  parseDesiredRenditionTransferEnvelope,
  serializeDesiredRenditionTransferEnvelope,
  type DesiredRenditionTransferEnvelope,
} from "./desired-rendition-transfer-envelope.js";
import { SoulseekMusicImport } from "./import.js";

describe.each(await testDialects())("desired v4 import [$name]", ({ create }) => {
  let ctx: TestDbContext, db: Db, temp: string, transferId: string;
  let envelope: DesiredRenditionTransferEnvelope;
  let source: string;
  const bytes = Buffer.from("synthetic desired import bytes; codec probe is injected");
  const mutate = () => mintTestCapability("DB_MUTATE", "test.desired-import");
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "mediarr-desired-import-"));
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Desired artist" });
    const { albumId, editionId } = await music.addAlbum(artist, {
      title: "Desired album",
      tracks: [
        { disc: 1, track: 1, title: "First track", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Second track", durationSeconds: 90 },
      ],
    });
    const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
    const roots = new RootFolderRepository(db);
    const preparedRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "prepared"),
      label: "Prepared",
    });
    const desiredRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "desired"),
      label: "Desired",
    });
    const slot = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        qualityProfileId: null,
        rootFolderId,
        clientTag: "music",
        required: true,
        audioTarget,
      },
    ];
    const profiles = new RepresentationProfileRepository(db);
    const profileId = await profiles.create({
      domain: "music",
      name: "Prepared",
      slots: slot(preparedRoot, flac),
    });
    const desiredProfile = await profiles.create({
      domain: "music",
      name: "Desired",
      slots: slot(desiredRoot, mp3),
    });
    const representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        profile_id: profileId,
        root_folder_id: preparedRoot,
        slot_key: "primary",
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: desiredRoot },
      { minFormatTier: "lossy" }
    );
    const target = { albumIdentityId: albumId, editionId, representationId };
    const assignment = await readMusicRenditionDesiredAssignment(db, target);
    await saveMusicRenditionDesiredAssignment(
      db,
      target,
      {
        expectedRevision: assignment.revision,
        assignment: { profileId: desiredProfile, rootFolderId: desiredRoot, audioTarget: mp3 },
      },
      async () => {}
    );
    const binding = await captureMusicRenditionBinding(db, target);
    const desired = await captureMusicDesiredRenditionBinding(db, {
      target,
      preparedBinding: binding,
      track: binding.tracks.find((track) => track.trackNumber === 1)!,
    });
    const raw = serializeDesiredRenditionTransferEnvelope(desired, {
      id: "peer-folder",
      username: "synthetic-peer",
      online: true,
      hasFreeUploadSlot: true,
      uploadSpeed: 5_000_000,
      queueLength: 0,
      folder: "@@/Album",
      files: [
        { filename: "@@/Album/01 First track.mp3", sizeBytes: bytes.length, extension: "mp3" },
      ],
      totalSizeBytes: bytes.length,
      audioFileCount: 1,
      observedAt: new Date().toISOString(),
    });
    envelope = parseDesiredRenditionTransferEnvelope(raw);
    transferId = randomUUID();
    await db
      .insertInto("soulseek_transfers")
      .values({
        id: transferId,
        resource_ref: `music-rendition-desired:${representationId}`,
        album_identity_id: albumId,
        snapshot_id: null,
        username: envelope.candidate.username,
        candidate: raw,
        state: "completed",
        completed_path: envelope.destination,
        error: null,
        correlation_id: `music-rendition-desired-job:${randomUUID()}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .execute();
    source = path.join(temp, "downloads", envelope.destination, "01 First track.mp3");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, bytes);
  });
  afterEach(async () => {
    await ctx?.cleanup();
    if (temp) await rm(temp, { recursive: true, force: true });
  });
  const input = () => ({
    resourceRef: `music-rendition-desired:${envelope.binding.representationId}`,
    albumIdentityId: envelope.binding.albumIdentityId,
    completedPath: envelope.destination,
    transferId,
    policy: envelope.policy,
    binding: envelope.binding,
    desiredBinding: envelope.desiredBinding,
  });
  const importer = (
    overrides: Partial<ConstructorParameters<typeof SoulseekMusicImport>[1]> = {},
    connection = db
  ) =>
    new SoulseekMusicImport(connection, {
      musicLibraryRoot: path.join(temp, "wrong-legacy-root"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([
        { remotePrefix: path.join(temp, "downloads"), localPrefix: path.join(temp, "downloads") },
      ]),
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2 }],
        }),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: mutate,
      ...overrides,
    });
  const inventory = async () => ({
    files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("music_representation_files").selectAll().execute(),
    legacy: await db.selectFrom("track_file_mappings").selectAll().execute(),
    intents: await db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .orderBy("plan_id")
      .execute(),
    plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    steps: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
    owners: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
  });

  it("imports exactly the desired track to its desired root and codec while retaining prepared evidence and source", async () => {
    const before = await db.selectFrom("music_representations").selectAll().execute();
    const result = await importer().importDesiredRenditionTransfer(input());
    expect(result, JSON.stringify(result)).toMatchObject({ status: "imported", rejected: [] });
    expect(result.fulfilled).toHaveLength(1);
    expect(result.fulfilled[0]!.trackId).toBe(envelope.trackId);
    expect(path.relative(envelope.desiredBinding.root.path, result.fulfilled[0]!.file)).not.toMatch(
      /^\.\./
    );
    expect(await readFile(result.fulfilled[0]!.file)).toEqual(bytes);
    expect(await readFile(source)).toEqual(bytes);
    const state = await inventory();
    expect(state.mappings).toHaveLength(1);
    expect(state.legacy).toEqual([]);
    expect(JSON.parse(state.intents[0]!.payload)).toMatchObject({
      version: 3,
      binding: envelope.binding,
      desiredBinding: envelope.desiredBinding,
    });
    expect(await db.selectFrom("music_representations").selectAll().execute()).toEqual(before);
  });

  it("recovers physical completion once without source discovery, probing or another filesystem effect", async () => {
    const held = importer({
      authorizeMutate: async (trx) =>
        trx?.isTransaction &&
        (await trx
          .selectFrom("import_plans")
          .select("id")
          .where("status", "=", "completed")
          .executeTakeFirst())
          ? null
          : mutate(),
    });
    expect((await held.importDesiredRenditionTransfer(input())).status).toBe("needs_review");
    const before = await inventory();
    expect(before.plans).toHaveLength(1);
    expect(before.plans[0]!.status).toBe("completed");
    expect(before.files).toEqual([]);
    let physical = 0;
    const replay = importer({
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
      ffprobeRunner: async () => {
        physical++;
        throw new Error("No reprobe");
      },
    });
    expect((await replay.reconcileDesiredRenditionTransfer(input())).status).toBe("needs_review");
    expect(await inventory()).toEqual(before);
    expect((await replay.importDesiredRenditionTransfer(input())).status).toBe("imported");
    const after = await inventory();
    expect(after.files).toHaveLength(1);
    expect(after.plans).toEqual(before.plans);
    expect(after.steps).toEqual(before.steps);
    expect((await replay.importDesiredRenditionTransfer(input())).status).toBe("imported");
    expect(await inventory()).toEqual(after);
    expect(physical).toBe(0);
  });

  it("confirms a completed desired import without requesting mutation or write authority", async () => {
    expect((await importer().importDesiredRenditionTransfer(input())).status).toBe("imported");
    const before = await inventory();
    let effects = 0;
    const replay = importer({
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
        throw new Error("No reprobe");
      },
    });
    expect((await replay.reconcileDesiredRenditionTransfer(input())).status).toBe("imported");
    expect(await inventory()).toEqual(before);
    expect(effects).toBe(0);
  });

  it("rejects a changed desired policy before creating an import plan", async () => {
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: envelope.desiredBinding.root.id },
      { minFormatTier: "lossless" }
    );
    const before = await inventory();
    expect((await importer().importDesiredRenditionTransfer(input())).status).not.toBe("imported");
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });

  it("rejects actual audio that disagrees with the desired codec", async () => {
    const before = await inventory();
    const wrong = importer({
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "flac", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
        }),
    });
    expect((await wrong.importDesiredRenditionTransfer(input())).status).not.toBe("imported");
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });

  it("refuses a second audio file instead of partially importing the batch", async () => {
    await writeFile(path.join(path.dirname(source), "02 Second track.mp3"), bytes);
    const before = await inventory();
    expect((await importer().importDesiredRenditionTransfer(input())).status).toBe("needs_review");
    expect(await inventory()).toEqual(before);
  });

  it("holds changed completed bytes without repairing or rewriting them", async () => {
    const first = await importer().importDesiredRenditionTransfer(input());
    expect(first.status).toBe("imported");
    await writeFile(first.fulfilled[0]!.file, Buffer.alloc(bytes.length, 120));
    const before = await inventory();
    expect((await importer().reconcileDesiredRenditionTransfer(input())).status).toBe(
      "needs_review"
    );
    expect(await inventory()).toEqual(before);
    expect(await readFile(first.fulfilled[0]!.file)).toEqual(Buffer.alloc(bytes.length, 120));
  });

  it("rejects a forged durable destination without source discovery or writes", async () => {
    await db
      .updateTable("soulseek_transfers")
      .set({ completed_path: "../outside" })
      .where("id", "=", transferId)
      .execute();
    let effects = 0;
    const denied = importer({
      pathMapper: {
        toContainedRelative: async () => {
          effects++;
          return null;
        },
      },
    });
    const before = await inventory();
    expect((await denied.importDesiredRenditionTransfer(input())).status).toBe("needs_review");
    expect(await inventory()).toEqual(before);
    expect(effects).toBe(0);
  });

  it("requires current metadata authority before creating intents", async () => {
    const before = await inventory();
    const denied = importer({ authorizeMutate: async () => null });
    expect((await denied.importDesiredRenditionTransfer(input())).status).not.toBe("imported");
    expect(await inventory()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
  });

  it("does not place bytes or register a mapping without filesystem authority", async () => {
    const denied = importer({ authorizeWrite: async () => null });
    expect((await denied.importDesiredRenditionTransfer(input())).status).not.toBe("imported");
    const state = await inventory();
    expect(state.files).toEqual([]);
    expect(state.mappings).toEqual([]);
    expect(await readFile(source)).toEqual(bytes);
  });

  it("never acquires a second copy for an occupied track, including a missing asset", async () => {
    expect((await importer().importDesiredRenditionTransfer(input())).status).toBe("imported");
    const old = await db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", transferId)
      .executeTakeFirstOrThrow();
    const asset = await db.selectFrom("file_assets").select("id").executeTakeFirstOrThrow();
    await db
      .updateTable("file_assets")
      .set({ missing_since: new Date().toISOString() })
      .where("id", "=", asset.id)
      .execute();
    transferId = randomUUID();
    await db
      .insertInto("soulseek_transfers")
      .values({ ...old, id: transferId })
      .execute();
    const before = await inventory();
    let discovery = 0;
    const duplicate = importer({
      pathMapper: {
        toContainedRelative: async () => {
          discovery++;
          return null;
        },
      },
    });
    expect((await duplicate.importDesiredRenditionTransfer(input())).status).not.toBe("imported");
    expect(await inventory()).toEqual(before);
    expect(discovery).toBe(0);
  });

  it.each(["intent", "journal", "anchor"] as const)(
    "rolls back %s drift from the final metadata authority callback",
    async (fault) => {
      const held = importer({
        authorizeMutate: async (trx) =>
          trx?.isTransaction &&
          (await trx
            .selectFrom("import_plans")
            .select("id")
            .where("status", "=", "completed")
            .executeTakeFirst())
            ? null
            : mutate(),
      });
      expect((await held.importDesiredRenditionTransfer(input())).status).toBe("needs_review");
      const before = await inventory();
      expect(before.plans[0]!.status).toBe("completed");
      expect(before.files).toEqual([]);
      let callbacks = 0;
      const resumed = importer({
        authorizeMutate: async (trx) => {
          if (trx?.isTransaction && ++callbacks === 2) {
            if (fault === "intent")
              await trx
                .updateTable("music_import_fulfillments")
                .set({ status: "completed" })
                .where("plan_id", "=", before.plans[0]!.id)
                .execute();
            if (fault === "journal")
              await trx
                .updateTable("import_plans")
                .set({ status: "failed" })
                .where("id", "=", before.plans[0]!.id)
                .execute();
            if (fault === "anchor")
              await trx
                .updateTable("music_rendition_imports")
                .set({
                  track_id: envelope.binding.tracks.find((track) => track.id !== envelope.trackId)!
                    .id,
                })
                .where("plan_id", "=", before.plans[0]!.id)
                .execute();
          }
          return mutate();
        },
      });
      expect((await resumed.importDesiredRenditionTransfer(input())).status).toBe("needs_review");
      expect(callbacks).toBe(2);
      expect(await inventory()).toEqual(before);
    }
  );
});
