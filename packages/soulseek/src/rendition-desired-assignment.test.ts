import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import {
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicRepresentationWrite,
} from "@mediarr/domain";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./index.js";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };

describe.each(await testDialects())("Music rendition wishes [$name]", ({ create, name }) => {
  let ctx: TestDbContext, db: Db;
  let albumIdentityId: string, editionId: string, representationId: string;
  let profileId: string, rootFolderId: string, nextProfile: string, nextRoot: string;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Desired Music artist" });
    const album = await music.addAlbum(artist, {
      title: "Retained Music album",
      tracks: [
        { disc: 1, track: 1, title: "One" },
        { disc: 1, track: 2, title: "Two" },
      ],
    });
    albumIdentityId = album.albumId;
    editionId = album.editionId;
    rootFolderId = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/synthetic/retained",
      label: "Retained",
    });
    nextRoot = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/synthetic/future",
      label: "Future",
    });
    const slot = (root: string, target: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        rootFolderId: root,
        qualityProfileId: null,
        clientTag: "music-primary",
        required: true,
        audioTarget: target,
      },
    ];
    profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Current Music profile",
      slots: slot(rootFolderId, flac),
    });
    nextProfile = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Future Music profile",
      slots: slot(nextRoot, mp3),
    });
    representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        slot_key: "primary",
        profile_id: profileId,
        root_folder_id: rootFolderId,
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
  });
  afterEach(async () => ctx.cleanup());
  const target = () => ({ albumIdentityId, editionId, representationId });
  const assignment = () => ({ profileId: nextProfile, rootFolderId: nextRoot, audioTarget: mp3 });
  const read = () => readMusicRenditionDesiredAssignment(db, target());
  const material = async () => ({
    representations: await db
      .selectFrom("music_representations")
      .selectAll()
      .orderBy("id")
      .execute(),
    editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
    tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("music_representation_files").selectAll().execute(),
    receipts: await db.selectFrom("music_rendition_imports").selectAll().execute(),
    jobs: await db.selectFrom("jobs").selectAll().execute(),
    events: await db.selectFrom("events").selectAll().execute(),
  });

  it("reads legacy wishes, saves separately and preserves exact no-op timestamps and material", async () => {
    const retained = await material();
    const before = await read();
    expect(before).toMatchObject({
      version: 1,
      source: "legacy",
      sequence: 0,
      createdAt: null,
      updatedAt: null,
      target: target(),
      assignment: { profileId, rootFolderId, audioTarget: flac },
    });
    expect(await read()).toEqual(before);
    const authorize = vi.fn(async (_trx: Db) => {});
    const saved = await saveMusicRenditionDesiredAssignment(
      db,
      target(),
      { expectedRevision: before.revision, assignment: assignment() },
      authorize
    );
    expect(saved).toMatchObject({ source: "desired", sequence: 1, assignment: assignment() });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(await read()).toEqual(saved);
    authorize.mockClear();
    expect(
      await saveMusicRenditionDesiredAssignment(
        db,
        target(),
        { expectedRevision: saved.revision, assignment: assignment() },
        authorize
      )
    ).toEqual(saved);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(await material()).toEqual(retained);
  });

  it("rejects stale revisions and wrong scope without rewriting prepared rows", async () => {
    const before = await read();
    await db
      .updateTable("music_representations")
      .set({ configuration_revision: "b".repeat(64) })
      .where("id", "=", representationId)
      .execute();
    const retained = await material();
    await expect(
      saveMusicRenditionDesiredAssignment(
        db,
        target(),
        { expectedRevision: before.revision, assignment: assignment() },
        async () => {}
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      readMusicRenditionDesiredAssignment(db, { ...target(), albumIdentityId: randomUUID() })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(await material()).toEqual(retained);
    expect(
      await db.selectFrom("music_rendition_desired_assignments").selectAll().execute()
    ).toEqual([]);
  });

  it.each(["denied", "desired", "material"])(
    "rolls back %s after current authority checks",
    async (drift) => {
      const before = await read();
      const retained = await material();
      let grants = 0;
      await expect(
        saveMusicRenditionDesiredAssignment(
          db,
          target(),
          { expectedRevision: before.revision, assignment: assignment() },
          async (trx: Db) => {
            if (++grants !== 2) return;
            if (drift === "denied") throw new Error("Synthetic authority refused");
            if (drift === "desired")
              await trx
                .updateTable("music_rendition_desired_assignments")
                .set({ audio_target: JSON.stringify(flac) })
                .where("representation_id", "=", representationId)
                .execute();
            if (drift === "material")
              await trx
                .updateTable("music_representations")
                .set({ root_folder_id: nextRoot })
                .where("id", "=", representationId)
                .execute();
          }
        )
      ).rejects.toThrow();
      expect(await read()).toEqual(before);
      expect(await material()).toEqual(retained);
    }
  );

  it("preserves a saturated no-op and refuses another sequence", async () => {
    const now = new Date().toISOString();
    await db
      .insertInto("music_rendition_desired_assignments")
      .values({
        representation_id: representationId,
        profile_id: nextProfile,
        root_folder_id: nextRoot,
        audio_target: JSON.stringify(mp3),
        revision: 2_147_483_647,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const before = await read();
    expect(
      await saveMusicRenditionDesiredAssignment(
        db,
        target(),
        { expectedRevision: before.revision, assignment: assignment() },
        async () => {}
      )
    ).toEqual(before);
    await expect(
      saveMusicRenditionDesiredAssignment(
        db,
        target(),
        {
          expectedRevision: before.revision,
          assignment: { profileId, rootFolderId, audioTarget: flac },
        },
        async () => {}
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await read()).toEqual(before);
  });

  it.each(["legacy", "desired"])(
    "refuses corrupt material targets even with %s wishes",
    async (source) => {
      if (source === "desired") {
        const now = new Date().toISOString();
        await db
          .insertInto("music_rendition_desired_assignments")
          .values({
            representation_id: representationId,
            profile_id: nextProfile,
            root_folder_id: nextRoot,
            audio_target: JSON.stringify(mp3),
            revision: 1,
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
      await db
        .updateTable("music_representations")
        .set({ audio_target: "{}" })
        .where("id", "=", representationId)
        .execute();
      await expect(read()).rejects.toMatchObject({ statusCode: 409 });
    }
  );

  it("refuses foreign-domain references before saving", async () => {
    const before = await read();
    const foreignRoot = await new RootFolderRepository(db).create({
      domain: "movie",
      path: "/synthetic/movie",
      label: "Movie",
    });
    await expect(
      saveMusicRenditionDesiredAssignment(
        db,
        target(),
        {
          expectedRevision: before.revision,
          assignment: { ...assignment(), rootFolderId: foreignRoot },
        },
        async () => {}
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await read()).toEqual(before);
  });

  it("reuses the exact existing representation write admission", async () => {
    const before = await read();
    const saved = await withMusicRepresentationWrite(
      db,
      { albumId: albumIdentityId, editionId, representationId },
      (trx) =>
        saveMusicRenditionDesiredAssignment(
          trx,
          target(),
          { expectedRevision: before.revision, assignment: assignment() },
          async () => {}
        )
    );
    expect(saved.source).toBe("desired");
  });

  it("protects desired-only profile references through the normal repository", async () => {
    const before = await read();
    const saved = await saveMusicRenditionDesiredAssignment(
      db,
      target(),
      { expectedRevision: before.revision, assignment: assignment() },
      async () => {}
    );
    await expect(new RepresentationProfileRepository(db).remove(nextProfile)).rejects.toMatchObject(
      { statusCode: 409 }
    );
    expect(await read()).toEqual(saved);
  });

  it("protects a root referenced only by desired settings", async () => {
    const root = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/synthetic/desired-only",
      label: "Desired only",
    });
    const before = await read();
    const saved = await saveMusicRenditionDesiredAssignment(
      db,
      target(),
      { expectedRevision: before.revision, assignment: { ...assignment(), rootFolderId: root } },
      async () => {}
    );
    await expect(new RootFolderRepository(db).remove(root)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await read()).toEqual(saved);
    expect(
      await db.selectFrom("root_folders").select("id").where("id", "=", root).executeTakeFirst()
    ).toEqual({ id: root });
  });

  if (name === "postgres")
    it("serializes different updates of an existing wish on independent connections", async () => {
      const initial = await read();
      const before = await saveMusicRenditionDesiredAssignment(
        db,
        target(),
        { expectedRevision: initial.revision, assignment: assignment() },
        async () => {}
      );
      const retained = await material();
      await db.connection().execute(async (first) =>
        db.connection().execute(async (second) => {
          const firstPid = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
            first
          );
          const secondPid = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
            second
          );
          expect(firstPid.rows[0]!.pid).not.toBe(secondPid.rows[0]!.pid);
          const values = [
            { ...assignment(), audioTarget: flac },
            { ...assignment(), rootFolderId },
          ];
          const outcomes = await Promise.allSettled(
            [first, second].map((connection, index) =>
              saveMusicRenditionDesiredAssignment(
                connection,
                target(),
                { expectedRevision: before.revision, assignment: values[index]! },
                async () => {}
              )
            )
          );
          const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
          expect(winners).toHaveLength(1);
          expect(outcomes.filter((outcome) => outcome.status === "rejected")).toMatchObject([
            { reason: { statusCode: 409 } },
          ]);
          const saved = await read();
          expect(saved).toEqual(winners[0]!.value);
          expect(saved.sequence).toBe(2);
          expect(values).toContainEqual(saved.assignment);
        })
      );
      expect(await material()).toEqual(retained);
    });

  it("admits only one competing current desired write", async () => {
    const before = await read();
    const retained = await material();
    const outcomes = await Promise.allSettled(
      [0, 1].map(() =>
        saveMusicRenditionDesiredAssignment(
          db,
          target(),
          { expectedRevision: before.revision, assignment: assignment() },
          async () => {}
        )
      )
    );
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect((await read()).sequence).toBe(1);
    expect(await material()).toEqual(retained);
  });

  if (name === "sqlite")
    it("refuses non-text desired cells before hydration", async () => {
      const now = new Date().toISOString();
      await db
        .insertInto("music_rendition_desired_assignments")
        .values({
          representation_id: representationId,
          profile_id: nextProfile,
          root_folder_id: nextRoot,
          audio_target: sql`cast(${JSON.stringify(mp3)} as blob)`,
          revision: 1,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await expect(read()).rejects.toMatchObject({ statusCode: 409 });
    });
});
