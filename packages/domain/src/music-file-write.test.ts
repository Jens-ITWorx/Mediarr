import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDb, sql, type Db, type DbHandle } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "./files.js";
import {
  MusicFileWriteError,
  MusicRepository,
  withMusicEditionWrite,
  withMusicFileWrite,
} from "./music.js";

describe.each(await testDialects())("Music file admission [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let second: DbHandle | undefined;
  let fileId: string;
  let album: Awaited<ReturnType<MusicRepository["addAlbum"]>>;
  let music: MusicRepository;
  beforeEach(async () => {
    ctx = await create();
    const db = ctx.handle.db;
    music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "File admission artist" });
    album = await music.addAlbum(artist, {
      title: "File admission album",
      tracks: [
        { disc: 1, track: 1, title: "First" },
        { disc: 1, track: 2, title: "Second" },
      ],
    });
    fileId = (
      await new FileAssetRepository(db).upsertByPath({
        path: `/fixture/${randomUUID()}.flac`,
        sizeBytes: 123,
      })
    ).id;
  });
  afterEach(async () => {
    await second?.destroy();
    second = undefined;
    await ctx.cleanup();
  });
  const anchor = async (db = ctx.handle.db) => {
    await db
      .insertInto("music_file_assignments")
      .values({
        file_asset_id: fileId,
        album_identity_id: album.albumId,
        edition_id: album.editionId,
        revision: randomUUID(),
        updated_at: new Date().toISOString(),
      })
      .execute();
  };
  const mappings = () =>
    ctx.handle.db.selectFrom("track_file_mappings").selectAll().orderBy("track_id").execute();

  const derivation = async (phase = "planned", db = ctx.handle.db) => {
    const id = randomUUID(),
      stamp = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id,
        correlation_id: id,
        plan: "{}",
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    await sql`insert into staged_derivations
      (id, kind, resource_ref, request_key, source_file_asset_id, active_source_file_asset_id,
       copy_plan_id, stage_path, target_path, intent, phase, created_at, updated_at)
      values (${id}, 'flac_title', ${`album:${album.albumId}`}, ${id}, ${fileId}, ${fileId},
        ${id}, ${`/fixture/stage-${id}.flac`}, ${`/fixture/target-${id}.flac`}, '{}', ${phase}, ${stamp}, ${stamp})`.execute(
      db
    );
    return id;
  };

  it.each([
    "planned",
    "copying",
    "copied",
    "mutating",
    "sealed",
    "placing",
    "metadata_pending",
    "needs_review",
  ])(
    "refuses default file edits while the original has an active %s derivation claim",
    async (phase) => {
      const db = ctx.handle.db;
      await derivation(phase);
      const before = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      let called = false;
      await expect(
        withMusicFileWrite(db, fileId, async (trx) => {
          called = true;
          await trx
            .updateTable("file_assets")
            .set({ path: "/fixture/replaced.flac" })
            .where("id", "=", fileId)
            .execute();
        })
      ).rejects.toMatchObject({ name: "MusicFileWriteError", statusCode: 409 });
      expect(called).toBe(false);
      expect(
        await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
    }
  );

  it.each(["map", "unmap"])(
    "refuses automatic %s of a claimed original and preserves exact mappings",
    async (edit) => {
      await music.mapFileToTracks(fileId, [album.trackIds[0]!]);
      await derivation();
      const before = await mappings();
      await expect(
        edit === "map"
          ? music.mapFileToTracks(fileId, [album.trackIds[1]!])
          : music.unmapTrack(album.trackIds[0]!)
      ).rejects.toMatchObject({ name: "MusicFileWriteError", statusCode: 409 });
      expect(await mappings()).toEqual(before);
    }
  );

  it("allows only the exact trusted derivation exemption and preserves caller rollback", async () => {
    const db = ctx.handle.db,
      id = await derivation();
    let called = false;
    await expect(
      withMusicFileWrite(
        db,
        fileId,
        async () => {
          called = true;
        },
        { derivationId: randomUUID() }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(called).toBe(false);
    await db.transaction().execute(async (trx) => {
      await withMusicFileWrite(
        trx,
        fileId,
        async (admitted) => {
          expect(admitted).toBe(trx);
          called = true;
        },
        { derivationId: id }
      );
    });
    expect(called).toBe(true);
    const before = await mappings();
    await expect(
      db.transaction().execute(async (trx) => {
        await withMusicFileWrite(
          trx,
          fileId,
          async (admitted) => {
            await admitted
              .insertInto("track_file_mappings")
              .values({ file_asset_id: fileId, track_id: album.trackIds[0]! })
              .execute();
          },
          { derivationId: id }
        );
        throw new Error("owned derivation callback rollback");
      })
    ).rejects.toThrow("callback rollback");
    expect(await mappings()).toEqual(before);
  });

  it("permits ordinary writes only after the active original claim is explicitly released", async () => {
    const db = ctx.handle.db,
      id = await derivation("needs_review");
    await db
      .updateTable("staged_derivations")
      .set({ phase: "cancelled", active_source_file_asset_id: null })
      .where("id", "=", id)
      .execute();
    await music.mapFileToTracks(fileId, album.trackIds);
    expect(await mappings()).toHaveLength(2);
    expect(
      (
        await music.replaceEditionTracks(album.editionId, [
          { disc: 1, track: 1, title: "Replacement" },
        ])
      ).replaced
    ).toBe(false);
  });

  it("preserves tracks and source mappings when replacement is requested during a derivation", async () => {
    await music.mapFileToTracks(fileId, album.trackIds);
    await derivation();
    const before = await ctx.handle.db.selectFrom("tracks").selectAll().orderBy("id").execute();
    const links = await mappings();
    expect(
      await music.replaceEditionTracks(album.editionId, [
        { disc: 1, track: 1, title: "Replacement" },
      ])
    ).toMatchObject({ replaced: false });
    expect(await ctx.handle.db.selectFrom("tracks").selectAll().orderBy("id").execute()).toEqual(
      before
    );
    expect(await mappings()).toEqual(links);
  });

  it.skipIf(name !== "sqlite")(
    "excludes raw claim admission before the first protected read",
    async () => {
      const db = ctx.handle.db;
      const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
      second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
      await sql`pragma busy_timeout = 0`.execute(second.db);
      let attempted = false;
      const reads = new Set<object>();
      const observed = db.withPlugin({
        transformQuery({ node, queryId }) {
          if (!attempted && node.kind === "SelectQueryNode") reads.add(queryId);
          return node;
        },
        async transformResult({ result, queryId }) {
          if (!attempted && reads.delete(queryId)) {
            attempted = true;
            await expect(derivation("planned", second!.db)).rejects.toMatchObject({
              code: "SQLITE_BUSY",
            });
          }
          return result;
        },
      });
      await withMusicFileWrite(observed, fileId, async () => {});
      expect(attempted).toBe(true);
      const id = await derivation("planned", second.db);
      await expect(withMusicFileWrite(db, fileId, async () => {})).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(await db.selectFrom("staged_derivations").select("id").execute()).toEqual([{ id }]);
    }
  );

  for (const edit of ["map", "detach"] as const)
    it(`refuses automatic ${edit} while a durable rename owns the file`, async () => {
      const db = ctx.handle.db;
      await music.mapFileToTracks(fileId, [album.trackIds[0]!]);
      const before = await mappings();
      const id = `rename-${"a".repeat(64)}`;
      const now = new Date().toISOString();
      await db
        .insertInto("import_plans")
        .values({
          id,
          status: "planned",
          plan: "{}",
          correlation_id: id,
          created_at: now,
          updated_at: now,
          completed_at: null,
          error: null,
          op_count: 0,
        })
        .execute();
      await db
        .insertInto("rename_operations")
        .values({
          plan_id: id,
          resource_ref: `album:${album.albumId}`,
          file_asset_id: fileId,
          active_file_asset_id: fileId,
          payload: "{}",
          status: "planned",
          actor_id: null,
          error: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await expect(
        edit === "map"
          ? music.mapFileToTracks(fileId, [album.trackIds[1]!])
          : music.unmapTrack(album.trackIds[0]!)
      ).rejects.toMatchObject({ name: "MusicFileWriteError", statusCode: 409 });
      expect(await mappings()).toEqual(before);
    });

  it("reuses caller transaction and rolls back callback changes without mutating FileAsset", async () => {
    const db = ctx.handle.db;
    const before = await db.selectFrom("file_assets").selectAll().execute();
    await expect(
      db.transaction().execute(async (caller) => {
        await withMusicFileWrite(caller, fileId, async (trx) => {
          expect(trx).toBe(caller);
          await anchor(trx);
          await withMusicEditionWrite(trx, album.editionId, async (admitted) => {
            expect(admitted).toBe(caller);
          });
        });
        throw new Error("rollback fixture");
      })
    ).rejects.toThrow("rollback fixture");
    expect(await db.selectFrom("music_file_assignments").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
  });

  it("rejects a missing file before invoking the callback", async () => {
    let called = false;
    await expect(
      withMusicFileWrite(ctx.handle.db, randomUUID(), async () => {
        called = true;
      })
    ).rejects.toMatchObject({ name: "MusicFileWriteError", statusCode: 404 });
    expect(called).toBe(false);
  });

  it("preserves unanchored multi-track mapping and atomic FK failure", async () => {
    await expect(
      music.mapFileToTracks(fileId, [album.trackIds[0]!, randomUUID()])
    ).rejects.toThrow();
    expect(await mappings()).toEqual([]);
    await music.mapFileToTracks(fileId, album.trackIds);
    expect(await mappings()).toHaveLength(2);
  });

  it("keeps exact anchored links idempotent but refuses new pairs atomically", async () => {
    await music.mapFileToTracks(fileId, [album.trackIds[0]!]);
    await anchor();
    const before = await mappings();
    await music.mapFileToTracks(fileId, [album.trackIds[0]!]);
    await expect(music.mapFileToTracks(fileId, album.trackIds)).rejects.toBeInstanceOf(
      MusicFileWriteError
    );
    expect(await mappings()).toEqual(before);
  });

  it("does not restore a fully detached anchored file", async () => {
    await anchor();
    await expect(music.mapFileToTracks(fileId, album.trackIds)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await mappings()).toEqual([]);
  });

  it("rolls back unanchored mapping inserts with the caller transaction", async () => {
    await expect(
      ctx.handle.db.transaction().execute(async (trx) => {
        await new MusicRepository(trx).mapFileToTracks(fileId, album.trackIds);
        throw new Error("caller failure");
      })
    ).rejects.toThrow("caller failure");
    expect(await mappings()).toEqual([]);
  });

  it("refuses even an existing pair when it contradicts retained edition scope", async () => {
    const artist = await music.createArtist({ name: "Other artist" });
    const foreign = await music.addAlbum(artist, {
      title: "Other album",
      tracks: [{ disc: 1, track: 1, title: "Other" }],
    });
    await music.mapFileToTracks(fileId, foreign.trackIds);
    await anchor();
    await expect(music.mapFileToTracks(fileId, foreign.trackIds)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  for (const table of ["album_editions", "album_groups"] as const) {
    it(`restricts retained scope deletion from ${table}`, async () => {
      await anchor();
      const db = ctx.handle.db;
      await expect(
        table === "album_editions"
          ? db.deleteFrom(table).where("id", "=", album.editionId).execute()
          : db.deleteFrom(table).where("identity_id", "=", album.albumId).execute()
      ).rejects.toThrow();
      expect(await db.selectFrom("music_file_assignments").selectAll().execute()).toHaveLength(1);
      expect(await db.selectFrom("tracks").select("id").execute()).toHaveLength(2);
    });
  }
  it("cascades retained scope only with the FileAsset lifecycle", async () => {
    await anchor();
    await ctx.handle.db.deleteFrom("file_assets").where("id", "=", fileId).execute();
    expect(await ctx.handle.db.selectFrom("music_file_assignments").selectAll().execute()).toEqual(
      []
    );
    expect(await ctx.handle.db.selectFrom("album_editions").select("id").execute()).toHaveLength(1);
  });

  for (const caller of [false, true]) {
    it.skipIf(name !== "sqlite")(
      `takes SQLite writer before first anchor read, caller=${caller}`,
      async () => {
        const db = ctx.handle.db;
        const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(
          db
        );
        second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
        await sql`pragma busy_timeout = 0`.execute(second.db);
        let attempted = false;
        let error: unknown;
        const reads = new Set<object>();
        const observed = db.withPlugin({
          transformQuery({ node, queryId }) {
            if (!attempted && node.kind === "SelectQueryNode") reads.add(queryId);
            return node;
          },
          async transformResult({ result, queryId }) {
            if (!attempted && reads.delete(queryId)) {
              attempted = true;
              try {
                await anchor(second!.db);
              } catch (caught) {
                error = caught;
              }
            }
            return result;
          },
        });
        const run = (trx: Db) =>
          new MusicRepository(trx).mapFileToTracks(fileId, [album.trackIds[0]!]);
        await (caller ? observed.transaction().execute(run) : run(observed));
        expect(attempted).toBe(true);
        expect(error).toMatchObject({ code: "SQLITE_BUSY" });
        await anchor(second.db);
        await expect(music.mapFileToTracks(fileId, [album.trackIds[1]!])).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await mappings()).toEqual([{ file_asset_id: fileId, track_id: album.trackIds[0] }]);
      }
    );
  }

  for (const isolation of ["repeatable read", "serializable"] as const) {
    it.skipIf(name !== "postgres")(`rejects unsafe caller ${isolation}`, async () => {
      let called = false;
      await expect(
        ctx.handle.db
          .transaction()
          .setIsolationLevel(isolation)
          .execute((trx) =>
            withMusicFileWrite(trx, fileId, async () => {
              called = true;
            })
          )
      ).rejects.toMatchObject({ name: "MusicFileWriteError", statusCode: 409 });
      expect(called).toBe(false);
    });
  }

  it.skipIf(name !== "postgres")(
    "strong admission excludes active source FK claims on another connection",
    async () => {
      const db = ctx.handle.db;
      await withMusicFileWrite(db, fileId, async () => {
        await expect(
          db.transaction().execute(async (other) => {
            await sql`set local lock_timeout = '250ms'`.execute(other);
            await derivation("planned", other);
          })
        ).rejects.toMatchObject({ code: "55P03" });
      });
      expect(await db.selectFrom("staged_derivations").select("id").execute()).toEqual([]);
    }
  );

  it.skipIf(name !== "postgres")(
    "strong admission excludes raw FK inserts on another connection",
    async () => {
      const db = ctx.handle.db;
      await withMusicFileWrite(db, fileId, async (trx) => {
        await expect(
          db.transaction().execute(async (other) => {
            await sql`set local lock_timeout = '250ms'`.execute(other);
            await other
              .insertInto("track_file_mappings")
              .values({ track_id: album.trackIds[0]!, file_asset_id: fileId })
              .execute();
          })
        ).rejects.toMatchObject({ code: "55P03" });
        await anchor(trx);
      });
      await expect(music.mapFileToTracks(fileId, album.trackIds)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(await mappings()).toEqual([]);
    }
  );
});
