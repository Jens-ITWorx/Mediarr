import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicRepresentationWrite,
} from "@mediarr/domain";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./rendition-desired-assignment.js";
import {
  assertFreshMusicDesiredRenditionBinding,
  captureMusicDesiredRenditionBinding,
  validateSavedMusicDesiredRenditionBinding,
} from "./desired-rendition-binding.js";
import {
  captureMusicRenditionBinding,
  validateSavedMusicRenditionBinding,
  validateSavedMusicRenditionQuality,
} from "./rendition-binding.js";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };

describe.each(await testDialects())("desired rendition binding [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let db: Db;
  let albumId: string;
  let editionId: string;
  let representationId: string;
  let preparedRootId: string;
  let desiredRootId: string;
  let preparedProfileId: string;
  let desiredProfileId: string;
  let trackIds: string[];

  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artistId = await music.createArtist({ name: "Desired binding artist" });
    const album = await music.addAlbum(artistId, {
      title: "Desired binding album",
      releaseYear: 2024,
      tracks: [
        { disc: 1, track: 1, title: "One", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Two", durationSeconds: 90 },
      ],
    });
    albumId = album.albumId;
    editionId = album.editionId;
    trackIds = (
      await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .orderBy("track_number")
        .execute()
    ).map((row) => row.id);

    const roots = new RootFolderRepository(db);
    preparedRootId = await roots.create({
      domain: "music",
      path: "/synthetic/prepared",
      label: "Prepared",
    });
    desiredRootId = await roots.create({
      domain: "music",
      path: "/synthetic/desired",
      label: "Desired",
    });
    const profiles = new RepresentationProfileRepository(db);
    const slots = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        qualityProfileId: null,
        rootFolderId,
        clientTag: "music-primary",
        required: true,
        audioTarget,
      },
    ];
    preparedProfileId = await profiles.create({
      domain: "music",
      name: "Prepared profile",
      slots: slots(preparedRootId, flac),
    });
    desiredProfileId = await profiles.create({
      domain: "music",
      name: "Desired profile",
      slots: slots(desiredRootId, mp3),
    });
    representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        slot_key: "primary",
        profile_id: preparedProfileId,
        root_folder_id: preparedRootId,
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    const before = await readMusicRenditionDesiredAssignment(db, target());
    await saveMusicRenditionDesiredAssignment(
      db,
      target(),
      {
        expectedRevision: before.revision,
        assignment: { profileId: desiredProfileId, rootFolderId: desiredRootId, audioTarget: mp3 },
      },
      async () => {}
    );
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: desiredRootId },
      { minFormatTier: "lossy" }
    );
  });

  afterEach(async () => {
    if (ctx) await ctx.cleanup();
  });

  const target = () => ({ albumIdentityId: albumId, editionId, representationId });
  const capture = async (trackId = trackIds[0]!) => {
    const preparedBinding = await captureMusicRenditionBinding(db, target());
    const track = preparedBinding.tracks.find((candidate) => candidate.id === trackId)!;
    return captureMusicDesiredRenditionBinding(db, { target: target(), preparedBinding, track });
  };
  const state = async () => ({
    prepared: await db
      .selectFrom("music_representations")
      .selectAll()
      .where("id", "=", representationId)
      .execute(),
    assignments: await db.selectFrom("music_rendition_desired_assignments").selectAll().execute(),
    mappings: await db.selectFrom("music_representation_files").selectAll().execute(),
    receipts: await db.selectFrom("music_rendition_imports").selectAll().execute(),
    jobs: await db.selectFrom("jobs").selectAll().execute(),
    events: await db.selectFrom("events").selectAll().execute(),
  });

  it("captures one desired unmapped track without rewriting prepared bindings or stored state", async () => {
    const before = await state();
    const prepared = await captureMusicRenditionBinding(db, target());
    const saved = await capture();
    expect(saved).toMatchObject({
      kind: "music-desired-rendition",
      version: 1,
      target: target(),
      track: prepared.tracks.find((track) => track.id === trackIds[0]),
      preparedBinding: prepared,
      desiredAssignment: {
        source: "desired",
        sequence: 1,
        assignment: { profileId: desiredProfileId, rootFolderId: desiredRootId, audioTarget: mp3 },
      },
      profile: { id: desiredProfileId },
      profileSlotKey: "primary",
      slot: { key: "primary" },
      root: { id: desiredRootId, path: "/synthetic/desired" },
      audioGoal: mp3,
      canAcquire: false,
    });
    expect(saved.desiredAssignment.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.quality.descriptor.libraryId).toBe(desiredRootId);
    expect(saved.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(validateSavedMusicDesiredRenditionBinding(saved)).toEqual(saved);
    expect(validateSavedMusicRenditionBinding(saved.preparedBinding)).toEqual(prepared);
    await assertFreshMusicDesiredRenditionBinding(db, saved);
    expect(await state()).toEqual(before);
  });

  it("validates standalone quality without inventing a prepared binding or accepting undefined", async () => {
    const saved = await capture();
    expect(validateSavedMusicRenditionQuality(saved.quality)).toBe(saved.quality);
    expect(() =>
      validateSavedMusicRenditionQuality({
        ...saved.quality,
        policy: { ...saved.quality.policy, renditionTarget: undefined },
      })
    ).toThrow();
    expect(() =>
      validateSavedMusicDesiredRenditionBinding({
        ...saved,
        quality: {
          ...saved.quality,
          descriptor: { ...saved.quality.descriptor, libraryId: preparedRootId },
        },
      })
    ).toThrow();
  });

  it.each(["root", "audio goal"])(
    "honors an explicit desired %s without rewriting the selected profile defaults",
    async (change) => {
      const original = await capture();
      const overrideRoot = await new RootFolderRepository(db).create({
        domain: "music",
        path: "/synthetic/desired-override",
        label: "Desired override",
      });
      await new PolicyRepository(db).setFields(
        { scopeType: "library", scopeId: overrideRoot },
        { minFormatTier: "lossy" }
      );
      const snapshot = await readMusicRenditionDesiredAssignment(db, target());
      await saveMusicRenditionDesiredAssignment(
        db,
        target(),
        {
          expectedRevision: snapshot.revision,
          assignment: {
            profileId: desiredProfileId,
            rootFolderId: change === "root" ? overrideRoot : desiredRootId,
            audioTarget: change === "audio goal" ? flac : mp3,
          },
        },
        async () => {}
      );
      const before = await state();
      const saved = await capture();
      expect(saved.root.id).toBe(change === "root" ? overrideRoot : desiredRootId);
      expect(saved.audioGoal).toEqual(change === "audio goal" ? flac : mp3);
      expect(saved.slot).toEqual(original.slot);
      expect(saved.profile).toEqual(original.profile);
      expect(saved.preparedBinding).toEqual(original.preparedBinding);
      expect(validateSavedMusicDesiredRenditionBinding(saved)).toEqual(saved);
      await assertFreshMusicDesiredRenditionBinding(db, saved);
      expect(await state()).toEqual(before);
    }
  );

  it.each(["assignment", "profile slot", "root", "content", "policy"])(
    "rejects freshness after %s changes",
    async (change) => {
      const saved = await capture();
      if (change === "assignment") {
        await db
          .updateTable("music_rendition_desired_assignments")
          .set({
            audio_target: JSON.stringify(flac),
            revision: 2,
            updated_at: new Date().toISOString(),
          })
          .where("representation_id", "=", representationId)
          .execute();
      } else if (change === "profile slot") {
        await db
          .updateTable("representation_profiles")
          .set({ slots: JSON.stringify([{ ...saved.slot, audioTarget: flac }]) })
          .where("id", "=", desiredProfileId)
          .execute();
      } else if (change === "root") {
        await db
          .updateTable("root_folders")
          .set({ path: "/synthetic/desired-changed" })
          .where("id", "=", desiredRootId)
          .execute();
      } else if (change === "content") {
        await db
          .updateTable("tracks")
          .set({ title: "Changed title" })
          .where("id", "=", trackIds[0]!)
          .execute();
      } else {
        await new PolicyRepository(db).setFields(
          { scopeType: "library", scopeId: desiredRootId },
          { ignoredPeers: ["changed-peer"] }
        );
      }
      await expect(assertFreshMusicDesiredRenditionBinding(db, saved)).rejects.toThrow();
    }
  );

  it("treats a mapping to a missing asset as occupied and refuses replacement", async () => {
    const asset = await new FileAssetRepository(db).upsertByPath({
      path: "/synthetic/missing-track.flac",
      sizeBytes: 100,
    });
    await new FileAssetRepository(db).markMissing(asset.id);
    await db
      .insertInto("music_representation_files")
      .values({
        representation_id: representationId,
        edition_id: editionId,
        track_id: trackIds[0]!,
        file_asset_id: asset.id,
      })
      .execute();
    await expect(capture()).rejects.toThrow();
  });

  it("rejects malformed or oversized selected-profile JSON before hydration", async () => {
    for (const slots of ['[{"key":"primary","key":"other"}]', "x".repeat(65_537)]) {
      await db
        .updateTable("representation_profiles")
        .set({ slots })
        .where("id", "=", desiredProfileId)
        .execute();
      await expect(capture()).rejects.toThrow();
    }
  });

  it("snapshots caller input before its first await", async () => {
    const preparedBinding = await captureMusicRenditionBinding(db, target());
    const track = preparedBinding.tracks.find((candidate) => candidate.id === trackIds[0])!;
    const request = { target: target(), preparedBinding, track };
    const pending = captureMusicDesiredRenditionBinding(db, request);
    request.target.representationId = randomUUID();
    request.track.id = randomUUID();
    const saved = await pending;
    expect(saved.target).toEqual(target());
    expect(saved.track.id).toBe(trackIds[0]);
  });

  it.skipIf(name !== "postgres")(
    "accepts READ COMMITTED only under exact representation admission",
    async () => {
      const preparedBinding = await captureMusicRenditionBinding(db, target());
      const track = preparedBinding.tracks[0]!;
      const scope = { albumId, editionId, representationId };
      await expect(
        db
          .transaction()
          .setIsolationLevel("read committed")
          .execute((trx) =>
            captureMusicDesiredRenditionBinding(trx, { target: target(), preparedBinding, track })
          )
      ).rejects.toThrow();

      const admitted = await withMusicRepresentationWrite(db, scope, (trx) =>
        captureMusicDesiredRenditionBinding(trx, { target: target(), preparedBinding, track })
      );
      expect(admitted.track.id).toBe(track.id);

      const otherRepresentationId = randomUUID();
      const artistId = await new MusicRepository(db).createArtist({ name: "Other admission" });
      const otherAlbum = await new MusicRepository(db).addAlbum(artistId, {
        title: "Other admission album",
        tracks: [{ disc: 1, track: 1, title: "Other", durationSeconds: 60 }],
      });
      await db
        .insertInto("music_representations")
        .values({
          id: otherRepresentationId,
          edition_id: otherAlbum.editionId,
          slot_key: "primary",
          profile_id: preparedProfileId,
          root_folder_id: preparedRootId,
          audio_target: JSON.stringify(flac),
          configuration_revision: "b".repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
      await expect(
        withMusicRepresentationWrite(
          db,
          {
            albumId: otherAlbum.albumId,
            editionId: otherAlbum.editionId,
            representationId: otherRepresentationId,
          },
          (trx) =>
            captureMusicDesiredRenditionBinding(trx, {
              target: target(),
              preparedBinding,
              track,
            })
        )
      ).rejects.toThrow();
    }
  );

  for (const writerKind of ["policy", "profile", "desired assignment"] as const) {
    it.skipIf(name !== "postgres")(
      `fences a supported ${writerKind} writer until capture ends`,
      async () => {
        const saved = await capture();
        let entered!: () => void, release!: () => void, started!: () => void;
        const ready = new Promise<void>((resolve) => (entered = resolve));
        const hold = new Promise<void>((resolve) => (release = resolve));
        const competing = new Promise<void>((resolve) => (started = resolve));
        let firstPid = 0,
          secondPid = 0;
        const holder = withMusicRepresentationWrite(
          db,
          { albumId, editionId, representationId },
          async (trx) => {
            firstPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
              .rows[0]!.pid;
            await assertFreshMusicDesiredRenditionBinding(trx, saved);
            entered();
            await hold;
            await assertFreshMusicDesiredRenditionBinding(trx, saved);
          }
        ).then(
          () => null,
          (error: unknown) => {
            entered();
            return error;
          }
        );
        await ready;
        const writer = db
          .transaction()
          .setIsolationLevel("read committed")
          .execute(async (trx) => {
            await sql`set local statement_timeout = '15s'`.execute(trx);
            secondPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
              .rows[0]!.pid;
            started();
            if (writerKind === "policy")
              await new PolicyRepository(trx).setFields(
                { scopeType: "global", scopeId: null },
                { preferredPeers: ["barrier-writer"] }
              );
            else if (writerKind === "profile")
              await new RepresentationProfileRepository(trx).update(desiredProfileId, {
                name: "Changed behind admission",
              });
            else
              await saveMusicRenditionDesiredAssignment(
                trx,
                target(),
                {
                  expectedRevision: saved.desiredAssignment.revision,
                  assignment: {
                    ...saved.desiredAssignment.assignment,
                    audioTarget: { ...mp3, codec: "aac" },
                  },
                },
                async () => {}
              );
          })
          .then(
            () => null,
            (error: unknown) => {
              started();
              return error;
            }
          );
        await competing;
        let blocked = false;
        try {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            blocked =
              (
                await sql<{
                  blocked: boolean;
                }>`select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked`.execute(db)
              ).rows[0]?.blocked === true;
            if (blocked) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        } finally {
          release();
        }
        const outcomes = await Promise.all([holder, writer]);
        expect(outcomes).toEqual([null, null]);
        expect(blocked).toBe(true);
        await expect(assertFreshMusicDesiredRenditionBinding(db, saved)).rejects.toThrow();
      }
    );
  }

  it("rejects legacy assignment source and invalid track scope", async () => {
    const preparedBinding = await captureMusicRenditionBinding(db, target());
    const track = preparedBinding.tracks[0]!;
    await db.deleteFrom("music_rendition_desired_assignments").execute();
    await expect(capture()).rejects.toThrow();
    expect(() =>
      captureMusicDesiredRenditionBinding(db, {
        target: target(),
        preparedBinding,
        track: { ...track, title: "Forged snapshot" },
      })
    ).toThrow();
    expect(() =>
      captureMusicDesiredRenditionBinding(db, {
        target: { ...target(), extra: "no" } as never,
        preparedBinding,
        track,
      })
    ).toThrow();
  });

  it("rejects root/profile audio-goal or policy incompatibility", async () => {
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: desiredRootId },
      { minFormatTier: "lossless" }
    );
    await expect(capture()).rejects.toThrow();
  });
});
