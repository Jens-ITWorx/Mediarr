import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, sql, type Db, type DbHandle } from "@mediarr/database";
import { MusicEditionWriteError, MusicRepository, withMusicEditionWrite } from "./music.js";

async function inventory(db: Db) {
  return {
    editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
    tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("track_file_mappings").selectAll().orderBy("track_id").execute(),
    files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
  };
}

async function asset(db: Db, missing = false) {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: `/fixture/${id}.flac`,
      size_bytes: 123,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: missing ? now : null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

describe.each(await testDialects())("Music edition writes [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let music: MusicRepository;
  let editionId: string;
  let second: DbHandle | undefined;
  const tracks = [
    { disc: 1, track: 1, title: "New first" },
    { disc: 1, track: 2, title: "New second" },
  ];
  beforeEach(async () => {
    ctx = await create();
    music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Fixture artist" });
    ({ editionId } = await music.addAlbum(artist, {
      title: "Fixture album",
      editionName: "Original",
      externalReleaseId: "original-release",
      tracks: [{ disc: 1, track: 1, title: "Original track" }],
    }));
  });
  afterEach(async () => {
    await second?.destroy();
    second = undefined;
    await ctx.cleanup();
  });

  for (const operation of ["replace", "fill"] as const) {
    it(`commits ${operation} tracks and metadata together, reusing an outer admitted transaction`, async () => {
      const db = ctx.handle.db;
      if (operation === "fill") await db.deleteFrom("tracks").execute();
      await db.transaction().execute(async (caller) => {
        await withMusicEditionWrite(caller, editionId, async (trx) => {
          expect(trx).toBe(caller);
          const repo = new MusicRepository(trx);
          const options = {
            externalReleaseId: "replacement-release",
            discCount: 2,
            name: "Replacement",
          };
          if (operation === "fill")
            expect(await repo.addTracks(editionId, tracks, options)).toEqual({ inserted: 2 });
          else
            expect(await repo.replaceEditionTracks(editionId, tracks, options)).toEqual({
              replaced: true,
              tracks: 2,
              reason: null,
            });
        });
      });
      const after = await inventory(db);
      expect(after.tracks.map((row) => row.title).sort()).toEqual(["New first", "New second"]);
      expect(after.editions[0]).toMatchObject({
        disc_count: 2,
        external_release_id: "replacement-release",
        name: operation === "fill" ? "Original" : "Replacement",
      });
      const stable = await inventory(db);
      expect(
        await music.addTracks(editionId, tracks, { discCount: 9, externalReleaseId: "ignored" })
      ).toEqual({ inserted: 0 });
      expect(await inventory(db)).toEqual(stable);
    });

    it(`rolls back ${operation} when the caller fails after successful repository writes`, async () => {
      const db = ctx.handle.db;
      if (operation === "fill") await db.deleteFrom("tracks").execute();
      const before = await inventory(db);
      await expect(
        db.transaction().execute(async (trx) => {
          const repo = new MusicRepository(trx);
          if (operation === "fill") await repo.addTracks(editionId, tracks, { discCount: 2 });
          else await repo.replaceEditionTracks(editionId, tracks, { name: "Changed" });
          throw new Error("caller rollback");
        })
      ).rejects.toThrow("caller rollback");
      expect(await inventory(db)).toEqual(before);
    });

    for (const empty of [true, false]) {
      it(`rejects a missing edition for ${operation}, including empty=${empty}`, async () => {
        const before = await inventory(ctx.handle.db);
        const id = randomUUID();
        const promise =
          operation === "fill"
            ? music.addTracks(id, empty ? [] : tracks)
            : music.replaceEditionTracks(id, empty ? [] : tracks);
        await expect(promise).rejects.toMatchObject({
          name: "MusicEditionWriteError",
          statusCode: 404,
        });
        expect(await inventory(ctx.handle.db)).toEqual(before);
      });
    }
  }

  it("never invokes the admitted callback for a missing edition", async () => {
    let called = false;
    await expect(
      withMusicEditionWrite(ctx.handle.db, randomUUID(), async () => {
        called = true;
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(called).toBe(false);
  });

  for (const missing of [false, true]) {
    it(`preserves mapped tracks, monitoring, assets and edition metadata when asset missing=${missing}`, async () => {
      const db = ctx.handle.db;
      const file = await asset(db, missing);
      const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
      await music.setTrackMonitored(track.id, false);
      await music.mapFileToTracks(file, [track.id]);
      const before = await inventory(db);
      expect(
        await music.replaceEditionTracks(editionId, tracks, { name: "Changed", discCount: 2 })
      ).toMatchObject({
        replaced: false,
        tracks: 1,
        reason: expect.stringContaining("already have files"),
      });
      expect(await inventory(db)).toEqual(before);
    });
  }

  for (const caller of [false, true]) {
    it.skipIf(name !== "sqlite")(
      `takes the SQLite writer before the first track read, caller=${caller}`,
      async () => {
        const db = ctx.handle.db;
        const file = await asset(db);
        const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
        const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(
          db
        );
        second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
        await sql`pragma busy_timeout = 0`.execute(second.db);
        const mapper = new MusicRepository(second.db);
        const reads = new Set<object>();
        let attempted = false;
        let mappingError: unknown;
        const observed = db.withPlugin({
          transformQuery({ node, queryId }) {
            if (!attempted && node.kind === "SelectQueryNode") reads.add(queryId);
            return node;
          },
          async transformResult({ result, queryId }) {
            if (!attempted && reads.delete(queryId)) {
              attempted = true;
              try {
                await mapper.mapFileToTracks(file, [track.id]);
              } catch (error) {
                mappingError = error;
              }
            }
            return result;
          },
        });
        const replace = (trx: Db) =>
          new MusicRepository(trx).replaceEditionTracks(editionId, tracks);
        expect(
          await (caller ? observed.transaction().execute(replace) : replace(observed))
        ).toMatchObject({ replaced: true });
        expect(attempted).toBe(true);
        expect(mappingError).toMatchObject({ code: "SQLITE_BUSY" });
        const current = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
        await mapper.mapFileToTracks(file, [current.id]);
        expect(await music.replaceEditionTracks(editionId, tracks)).toMatchObject({
          replaced: false,
        });
        expect((await inventory(db)).files).toHaveLength(1);
      }
    );
  }

  for (const isolation of ["repeatable read", "serializable"] as const) {
    it.skipIf(name !== "postgres")(
      `rejects caller ${isolation} instead of trusting a stale mapping snapshot`,
      async () => {
        const db = ctx.handle.db;
        const file = await asset(db);
        const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
        let called = false;
        await expect(
          db
            .transaction()
            .setIsolationLevel(isolation)
            .execute(async (trx) => {
              await trx.selectFrom("track_file_mappings").selectAll().execute();
              await music.mapFileToTracks(file, [track.id]);
              return withMusicEditionWrite(trx, editionId, async () => {
                called = true;
              });
            })
        ).rejects.toMatchObject({ name: "MusicEditionWriteError", statusCode: 409 });
        expect(called).toBe(false);
        expect(await music.replaceEditionTracks(editionId, tracks)).toMatchObject({
          replaced: false,
        });
      }
    );
  }

  it.skipIf(name !== "postgres")(
    "throws a typed retry when an uncommitted mapping holds a track FK lock, then preserves its commit",
    async () => {
      const db = ctx.handle.db;
      const file = await asset(db);
      const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
      await db.transaction().execute(async (mapper) => {
        await new MusicRepository(mapper).mapFileToTracks(file, [track.id]);
        await expect(music.replaceEditionTracks(editionId, tracks)).rejects.toMatchObject({
          name: "MusicEditionWriteError",
          statusCode: 409,
          cause: { code: "55P03" },
        });
        // A caller-owned PostgreSQL transaction stays aborted: the helper must throw, not return a refusal.
        await db.transaction().execute(async (caller) => {
          await expect(
            new MusicRepository(caller).replaceEditionTracks(editionId, tracks)
          ).rejects.toBeInstanceOf(MusicEditionWriteError);
          await expect(caller.selectFrom("tracks").select("id").execute()).rejects.toMatchObject({
            code: "25P02",
          });
        });
      });
      const before = await inventory(db);
      expect(await music.replaceEditionTracks(editionId, tracks)).toMatchObject({
        replaced: false,
      });
      expect(await inventory(db)).toEqual(before);
    }
  );

  it.skipIf(name !== "postgres")(
    "blocks a later mapping on admitted track locks and never silently cascades that mapping",
    async () => {
      const db = ctx.handle.db;
      const file = await asset(db);
      const track = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstReady!: (pid: number) => void;
      const admitted = new Promise<number>((resolve) => {
        firstReady = resolve;
      });
      const first = withMusicEditionWrite(db, editionId, async (trx) => {
        const pid = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
        firstReady(pid.rows[0]!.pid);
        await held;
        return new MusicRepository(trx).replaceEditionTracks(editionId, tracks);
      }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      let secondRun: Promise<unknown> | undefined;
      let blocked = false;
      let firstOutcome: Awaited<typeof first> | undefined;
      let secondOutcome: unknown;
      try {
        const firstPid = await Promise.race([
          admitted,
          first.then(() => {
            throw new Error("first writer exited before admission");
          }),
        ]);
        let secondReady!: (pid: number) => void;
        const started = new Promise<number>((resolve) => {
          secondReady = resolve;
        });
        secondRun = db
          .transaction()
          .execute(async (trx) => {
            await sql`set local statement_timeout = '15s'`.execute(trx);
            const pid = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
            secondReady(pid.rows[0]!.pid);
            await new MusicRepository(trx).mapFileToTracks(file, [track.id]);
          })
          .then(
            () => ({ committed: true }),
            (error: unknown) => ({ error })
          );
        const secondPid = await Promise.race([
          started,
          secondRun.then(() => {
            throw new Error("mapper exited before start");
          }),
        ]);
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const result = await sql<{
            blocked: boolean;
          }>`select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked`.execute(db);
          if (result.rows[0]?.blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        release();
        firstOutcome = await first;
        secondOutcome = await secondRun;
      }
      expect(blocked).toBe(true);
      expect(firstOutcome).toMatchObject({ value: { replaced: true } });
      expect(secondOutcome).toMatchObject({ error: { code: "23503" } });
      expect((await inventory(db)).mappings).toEqual([]);
      expect((await inventory(db)).files).toHaveLength(1);
    },
    25_000
  );

  for (const operation of ["replace", "fill"] as const) {
    for (const failure of ["track", "edition"] as const) {
      it(`rolls back ${operation} after ${failure} storage failure`, async () => {
        const db = ctx.handle.db;
        if (operation === "fill")
          await db.deleteFrom("tracks").where("album_edition_id", "=", editionId).execute();
        const beforeTracks = await db.selectFrom("tracks").selectAll().execute();
        const beforeEditions = await db.selectFrom("album_editions").selectAll().execute();
        if (name === "sqlite") {
          if (failure === "track")
            await sql`create trigger fail_music_track before insert on tracks
          when new.title = 'New second' begin select raise(abort, 'fixture track failure'); end`.execute(
              db
            );
          else
            await sql`create trigger fail_music_edition before update on album_editions
          when new.external_release_id is not old.external_release_id or new.name is not old.name
          begin select raise(abort, 'fixture edition failure'); end`.execute(db);
        } else {
          await sql`create function fail_music_write() returns trigger language plpgsql as $$
          begin raise exception 'fixture storage failure'; end $$`.execute(db);
          if (failure === "track")
            await sql`create trigger fail_music_track before insert on tracks
          for each row when (new.title = 'New second') execute function fail_music_write()`.execute(
              db
            );
          else
            await sql`create trigger fail_music_edition before update on album_editions
          for each row when (new.external_release_id is distinct from old.external_release_id or new.name is distinct from old.name)
          execute function fail_music_write()`.execute(db);
        }
        const options = {
          externalReleaseId: "replacement-release",
          discCount: 2,
          name: "Replacement",
        };
        await expect(
          operation === "replace"
            ? music.replaceEditionTracks(editionId, tracks, options)
            : music.addTracks(editionId, tracks, options)
        ).rejects.toThrow(/fixture/);
        expect(await db.selectFrom("tracks").selectAll().execute()).toEqual(beforeTracks);
        expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(beforeEditions);
      });
    }
  }
});
