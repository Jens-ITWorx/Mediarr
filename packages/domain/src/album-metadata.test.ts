import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createSqliteDb, sql, type Db, type DbHandle } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, withMusicEditionWrite } from "./music.js";
import { FileAssetRepository } from "./files.js";
import { readAlbumMetadataReadiness, withLibraryMetadataWrite } from "./library-metadata-write.js";
import { MetadataRepository } from "./metadata.js";
import {
  getLibraryMetadata,
  saveLibraryMetadata,
  unlockLibraryMetadata,
} from "./library-metadata.js";

describe.each(await testDialects())("Album metadata [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let albumId: string;
  let editionId: string;
  let second: DbHandle | undefined;
  beforeEach(async () => {
    ctx = await create();
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Metadata fixture" });
    ({ albumId, editionId } = await music.addAlbum(artist, {
      title: "Original album",
      releaseYear: 2001,
      tracks: [],
    }));
  });
  afterEach(async () => {
    await second?.destroy();
    second = undefined;
    await ctx.cleanup();
  });
  const review = (db = ctx.handle.db) => getLibraryMetadata(db, "album", albumId);
  async function intent(db: Db, completed = false, journalCompleted = false) {
    const id = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id,
        status: journalCompleted ? "completed" : "planned",
        plan: "{}",
        correlation_id: randomUUID(),
        created_at: now,
        updated_at: now,
        completed_at: journalCompleted ? now : null,
        error: null,
        op_count: 0,
      })
      .execute();
    const asset = completed
      ? await new FileAssetRepository(db).upsertByPath({
          path: `/fixture/${id}.flac`,
          sizeBytes: 100,
        })
      : null;
    await db
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: id,
        transfer_id: randomUUID(),
        edition_id: editionId,
        track_id: randomUUID(),
        payload: "{}",
        status: completed ? "completed" : "pending",
        file_asset_id: asset?.id ?? null,
        created_at: now,
        completed_at: completed ? now : null,
      })
      .execute();
    return id;
  }
  const extraEdition = (db: Db) =>
    db
      .insertInto("album_editions")
      .values({
        id: randomUUID(),
        album_group_identity_id: albumId,
        name: null,
        is_default: 1,
        disc_count: 1,
        external_release_id: null,
      })
      .execute();
  it("reads a canonical album review without writes", async () => {
    const before = await ctx.handle.db.selectFrom("album_groups").selectAll().execute();
    expect(await getLibraryMetadata(ctx.handle.db, "album", albumId)).toMatchObject({
      identityId: albumId,
      domain: "album",
      title: "Original album",
      year: 2001,
    });
    expect(await ctx.handle.db.selectFrom("album_groups").selectAll().execute()).toEqual(before);
  });

  it("rejects invalid provider receipt timestamps before any provenance mutation", async () => {
    const metadata = new MetadataRepository(ctx.handle.db);
    await expect(metadata.setField(albumId, "title", "Provider title", { provider: "musicbrainz", fetchedAt: "invalid" })).rejects.toThrow("receipt time");
    await expect(metadata.recordCandidate(albumId, "title", "Candidate", "musicbrainz", 0.9, "x".repeat(1000))).rejects.toThrow("receipt time");
    expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("metadata_field_candidates").selectAll().execute()).toEqual([]);
    expect((await review()).title).toBe("Original album");
  });
  it("projects provider title and year into canonical album columns", async () => {
    const metadata = new MetadataRepository(ctx.handle.db);
    await metadata.setField(albumId, "title", "Provider title", { provider: "musicbrainz" });
    await metadata.setField(albumId, "year", 2002, { provider: "musicbrainz" });
    expect(
      await ctx.handle.db
        .selectFrom("album_groups")
        .select(["title", "release_year"])
        .where("identity_id", "=", albumId)
        .executeTakeFirstOrThrow()
    ).toEqual({ title: "Provider title", release_year: 2002 });
  });
  it("preserves a reviewed manual lock until explicit unlock", async () => {
    const db = ctx.handle.db;
    const initial = await getLibraryMetadata(db, "album", albumId);
    const saved = await saveLibraryMetadata(db, "album", albumId, initial.revision, {
      title: "Chosen title",
      year: null,
    });
    const metadata = new MetadataRepository(db);
    expect(
      await metadata.setField(albumId, "title", "Competing", { provider: "musicbrainz" })
    ).toEqual({ applied: false });
    expect((await getLibraryMetadata(db, "album", albumId)).title).toBe("Chosen title");
    await unlockLibraryMetadata(db, "album", albumId, saved.revision, "title");
    await metadata.setField(albumId, "title", "Next title", { provider: "musicbrainz" });
    expect((await getLibraryMetadata(db, "album", albumId)).title).toBe("Next title");
  });

  it.each([false, true])(
    "refuses canonical edits with pending intent even when journal completed=%s",
    async (completed) => {
      const db = ctx.handle.db;
      const initial = await review();
      await intent(db, false, completed);
      expect((await readAlbumMetadataReadiness(db, albumId)).canChange).toBe(false);
      await expect(
        saveLibraryMetadata(db, "album", albumId, initial.revision, { title: "Unsafe" })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await review()).toEqual(initial);
      expect(
        await new MetadataRepository(db).setField(albumId, "title", "Deferred provider", {
          provider: "musicbrainz",
        })
      ).toEqual({ applied: false });
      expect(await review()).toEqual(initial);
      expect(await new MetadataRepository(db).getCandidates(albumId, "title")).toContainEqual(
        expect.objectContaining({ value: "Deferred provider" })
      );
      const same = await saveLibraryMetadata(db, "album", albumId, initial.revision, {
        title: initial.title,
      });
      await unlockLibraryMetadata(db, "album", albumId, same.revision, "title");
      expect((await review()).title).toBe(initial.title);
    }
  );
  it("allows coherent completed history without rewriting it", async () => {
    const db = ctx.handle.db;
    await intent(db, true, true);
    const before = await db.selectFrom("music_import_fulfillments").selectAll().execute();
    const initial = await review();
    expect((await readAlbumMetadataReadiness(db, albumId)).canChange).toBe(true);
    await saveLibraryMetadata(db, "album", albumId, initial.revision, {
      title: "Reviewed",
      year: null,
    });
    expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(before);
  });
  it("refuses completed intent with an incomplete physical journal", async () => {
    const db = ctx.handle.db;
    await intent(db, true, false);
    expect(await readAlbumMetadataReadiness(db, albumId)).toMatchObject({ canChange: false });
  });
  it("keeps readiness read-only and returns bounded status evidence", async () => {
    const db = ctx.handle.db;
    await intent(db);
    const nodes: string[] = [],
      rows: unknown[] = [];
    const observed = db.withPlugin({
      transformQuery({ node }) {
        nodes.push(node.kind);
        return node;
      },
      async transformResult({ result }) {
        rows.push(...result.rows);
        return result;
      },
    });
    expect(await readAlbumMetadataReadiness(observed, albumId)).toMatchObject({ canChange: false });
    expect(nodes.every((kind) => kind === "SelectQueryNode")).toBe(true);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toEqual({ present: 1 });
  });
  it("rejects malformed canonical years as review conflicts", async () => {
    const db = ctx.handle.db;
    await db
      .updateTable("album_groups")
      .set({ release_year: -1 })
      .where("identity_id", "=", albumId)
      .execute();
    await expect(review()).rejects.toMatchObject({ statusCode: 409 });
  });
  it.each(["asset", "time", "token", "owner", "phase"])(
    "refuses inconsistent completed intent %s",
    async (kind) => {
      const db = ctx.handle.db,
        id = await intent(db, true, true);
      await db
        .updateTable("music_import_fulfillments")
        .set(
          kind === "asset"
            ? { file_asset_id: randomUUID() }
            : kind === "time"
              ? { completed_at: null }
              : kind === "token"
                ? { execution_token: "stale" }
                : kind === "owner"
                  ? { execution_owner: "stale" }
                  : { execution_phase: "physical" }
        )
        .where("plan_id", "=", id)
        .execute();
      expect((await readAlbumMetadataReadiness(db, albumId)).canChange).toBe(false);
    }
  );
  it.each([0, 2, 64, 65])("handles %s editions without selecting a default", async (count) => {
    const db = ctx.handle.db;
    if (!count) await db.deleteFrom("album_editions").where("id", "=", editionId).execute();
    else for (let i = 1; i < count; i++) await extraEdition(db);
    const initial = await review();
    expect((await readAlbumMetadataReadiness(db, albumId)).canChange).toBe(count <= 64);
    const save = saveLibraryMetadata(db, "album", albumId, initial.revision, { title: "Edited" });
    if (count <= 64) expect((await save).title).toBe("Edited");
    else {
      await expect(save).rejects.toMatchObject({ statusCode: 409 });
      expect(await review()).toEqual(initial);
    }
  });
  it("preserves scoped nested admission, caller rollback and current CAS", async () => {
    const db = ctx.handle.db,
      initial = await review();
    const music = new MusicRepository(db);
    const otherArtist = await music.createArtist({ name: "Other" });
    const other = await music.addAlbum(otherArtist, { title: "Other", tracks: [] });
    await expect(
      db.transaction().execute(async (trx) => {
        await withLibraryMetadataWrite(trx, albumId, async (same, domain) => {
          expect(same).toBe(trx);
          expect(domain).toBe("album");
          await withLibraryMetadataWrite(same, other.albumId, async (nested, otherDomain) => {
            expect(otherDomain).toBe("album");
            await new MetadataRepository(nested).setField(other.albumId, "title", "Other changed", {
              provider: "manual",
            });
          });
          await saveLibraryMetadata(same, "album", albumId, initial.revision, { title: "Changed" });
        });
        throw new Error("fixture rollback");
      })
    ).rejects.toThrow("fixture rollback");
    expect(await review()).toEqual(initial);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    const outcomes = await Promise.allSettled([
      saveLibraryMetadata(db, "album", albumId, initial.revision, { title: "Winner A" }),
      saveLibraryMetadata(db, "album", albumId, initial.revision, { title: "Winner B" }),
    ]);
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((r) => r.status === "rejected")).toMatchObject({
      reason: { statusCode: 409 },
    });
  });
  it("preserves unknown-domain callbacks and their original errors", async () => {
    const error = Object.assign(new Error("Original contention"), { code: "55P03" });
    await expect(
      withLibraryMetadataWrite(ctx.handle.db, randomUUID(), async (_trx, domain) => {
        expect(domain).toBeNull();
        throw error;
      })
    ).rejects.toBe(error);
  });
  it("rolls back first field and canonical projection when the second write fails", async () => {
    const db = ctx.handle.db,
      initial = await review();
    if (name === "sqlite")
      await sql`create trigger fail_album_year before insert on metadata_fields when new.field = 'year' begin select raise(abort, 'fixture failure'); end`.execute(
        db
      );
    else {
      await sql`create function fail_album_year() returns trigger language plpgsql as $$ begin raise exception 'fixture failure'; end; $$`.execute(
        db
      );
      await sql`create trigger fail_album_year before insert on metadata_fields for each row when (new.field = 'year') execute function fail_album_year()`.execute(
        db
      );
    }
    await expect(
      saveLibraryMetadata(db, "album", albumId, initial.revision, { title: "Rollback", year: null })
    ).rejects.toThrow(/fixture/);
    expect(await review()).toEqual(initial);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });
  it.each(["title", "value", "source_provider", "source_id", "fetched_at", "locked_at"])(
    "does not hydrate oversized %s",
    async (column) => {
      const db = ctx.handle.db,
        metadata = new MetadataRepository(db);
      await metadata.setField(albumId, "title", "Metadata", { provider: "manual" });
      const huge = "\u20ac".repeat(10000);
      if (column === "title")
        await db
          .updateTable("album_groups")
          .set({ title: huge })
          .where("identity_id", "=", albumId)
          .execute();
      else
        await db
          .updateTable("metadata_fields")
          .set({ [column]: huge })
          .where("identity_id", "=", albumId)
          .where("field", "=", "title")
          .execute();
      const rows: unknown[] = [];
      const observed = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          rows.push(...result.rows);
          return result;
        },
      });
      await expect(review(observed)).rejects.toMatchObject({ statusCode: 409 });
      expect(JSON.stringify(rows).includes(huge)).toBe(false);
    }
  );
  it.each(["{", "null", "[]", "123", '""'])(
    "rejects malformed title evidence %s",
    async (value) => {
      const db = ctx.handle.db;
      await new MetadataRepository(db).setField(albumId, "title", "Stored", { provider: "manual" });
      await db
        .updateTable("metadata_fields")
        .set({ value })
        .where("identity_id", "=", albumId)
        .execute();
      await expect(review()).rejects.toMatchObject({ statusCode: 409 });
    }
  );
  it.skipIf(name !== "sqlite")(
    "takes the SQLite writer before first snapshot, including fresh caller reuse",
    async () => {
      const db = ctx.handle.db;
      const paths = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
      second = createSqliteDb(paths.rows.find((r) => r.name === "main")!.file);
      await sql`pragma busy_timeout = 0`.execute(second.db);
      let attempted = false,
        caught: unknown;
      const reads = new Set<object>();
      const observed = db.withPlugin({
        transformQuery({ node, queryId }) {
          if (node.kind === "SelectQueryNode") reads.add(queryId);
          return node;
        },
        async transformResult({ result, queryId }) {
          if (!attempted && reads.delete(queryId)) {
            attempted = true;
            try {
              await extraEdition(second!.db);
            } catch (error) {
              caught = error;
            }
          }
          return result;
        },
      });
      await observed.transaction().execute((trx) =>
        new MetadataRepository(trx).setField(albumId, "title", "Writer", {
          provider: "musicbrainz",
        })
      );
      expect(attempted).toBe(true);
      expect(caught).toMatchObject({ code: "SQLITE_BUSY" });
      await extraEdition(second.db);
      await second.db.transaction().execute(async (trx) => {
        await withMusicEditionWrite(trx, editionId, async (admitted) => {
          await intent(admitted);
          await sql`pragma busy_timeout = 0`.execute(db);
          await expect(
            new MetadataRepository(db).setField(albumId, "title", "Blocked", { provider: "manual" })
          ).rejects.toThrow();
        });
      });
      expect((await review()).title).toBe("Writer");
      expect(
        await new MetadataRepository(db).setField(albumId, "title", "Later", {
          provider: "musicbrainz",
        })
      ).toEqual({ applied: false });
    }
  );
  for (const isolation of ["repeatable read", "serializable"] as const)
    it.skipIf(name !== "postgres")(`rejects caller ${isolation}`, async () => {
      await expect(
        ctx.handle.db
          .transaction()
          .setIsolationLevel(isolation)
          .execute((trx) =>
            new MetadataRepository(trx).setField(albumId, "title", "Unsafe", { provider: "manual" })
          )
      ).rejects.toMatchObject({ statusCode: 409 });
    });
  it.skipIf(name !== "postgres")(
    "excludes new edition and track FK inserts while album admission holds",
    async () => {
      const db = ctx.handle.db;
      await withLibraryMetadataWrite(db, albumId, async () => {
        for (const track of [false, true])
          await expect(
            db.transaction().execute(async (other) => {
              await sql`set local lock_timeout = '250ms'`.execute(other);
              if (track)
                await other
                  .insertInto("tracks")
                  .values({
                    id: randomUUID(),
                    album_edition_id: editionId,
                    disc_number: 1,
                    track_number: 1,
                    title: "Contender",
                    recording_external_id: null,
                    duration_seconds: null,
                    monitored: 1,
                  })
                  .execute();
              else await extraEdition(other);
            })
          ).rejects.toMatchObject({ code: "55P03" });
      });
      await extraEdition(db);
    }
  );
  it.skipIf(name !== "postgres")(
    "refuses NOWAIT behind edition-first import instead of forming a lock cycle",
    async () => {
      const db = ctx.handle.db;
      await withMusicEditionWrite(db, editionId, async (trx) => {
        await intent(trx);
        await expect(
          new MetadataRepository(db).setField(albumId, "title", "Unsafe", { provider: "manual" })
        ).rejects.toMatchObject({ statusCode: 409 });
      });
      expect((await review()).title).toBe("Original album");
    }
  );
});
