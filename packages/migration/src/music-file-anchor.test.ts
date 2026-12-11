import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDb, sql } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  IdentityRepository,
  MusicRepository,
  withMusicFileWrite,
} from "@mediarr/domain";
import { reconcileDonorFiles, type DonorFileSnapshot } from "./files.js";

describe.each(await testDialects())("Music donor retained scope [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let fileId: string;
  let album: Awaited<ReturnType<MusicRepository["addAlbum"]>>;
  let snapshot: DonorFileSnapshot;
  const filePath = "/fixture/retained-music.flac";
  const stat = async () => ({ sizeBytes: 123, mtime: "2026-10-10T00:00:00.000Z" });
  beforeEach(async () => {
    ctx = await create();
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Donor artist" });
    album = await music.addAlbum(artist, {
      title: "Donor album",
      tracks: [
        { disc: 1, track: 1, title: "First" },
        { disc: 1, track: 2, title: "Second" },
      ],
    });
    const aliases = new IdentityRepository(db);
    await aliases.setExternalAlias(artist, {
      provider: "musicbrainz",
      namespace: "artist",
      value: "donor-artist",
    });
    await aliases.setExternalAlias(album.albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: "donor-album",
    });
    fileId = (await new FileAssetRepository(db).upsertByPath({ path: filePath, sizeBytes: 123 }))
      .id;
    snapshot = {
      source: { app: "lidarr", version: null, location: "synthetic fixture" },
      rootFolders: ["/fixture"],
      items: [
        {
          provider: "musicbrainz",
          externalId: "donor-artist",
          title: "Donor artist",
          hasFile: true,
        },
      ],
      files: [
        {
          domain: "track",
          provider: "musicbrainz",
          externalId: "donor-artist",
          itemTitle: "Donor artist",
          album: { musicbrainzId: "donor-album", title: "Donor album" },
          trackNumbers: [
            { disc: 1, track: 1 },
            { disc: 1, track: 2 },
          ],
          donorPath: filePath,
          sizeBytes: 123,
          dateAdded: null,
          quality: "FLAC",
          resolution: null,
          languages: [],
          mediaInfo: null,
        },
      ],
    };
  });
  afterEach(async () => ctx.cleanup());
  const inventory = async () => ({
    files: await ctx.handle.db.selectFrom("file_assets").selectAll().execute(),
    links: await ctx.handle.db
      .selectFrom("track_file_mappings")
      .selectAll()
      .orderBy("track_id")
      .execute(),
    anchors: await ctx.handle.db.selectFrom("music_file_assignments").selectAll().execute(),
  });
  for (const mode of ["preview", "apply"] as const) {
    it(`reports an anchored detached file as held without claimed writes in ${mode}`, async () => {
      const db = ctx.handle.db;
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
      const before = await inventory();
      const report = await reconcileDonorFiles(db, snapshot, { mode, stat });
      expect(report.counts.unmatchedTrack).toBe(1);
      expect(report.changes).toEqual({
        assetsCreated: 0,
        assetsUpdated: 0,
        linksCreated: 0,
        representationsFilled: 0,
        markedMissing: 0,
      });
      expect(report.findings.unmatched[0]?.reason).toContain("explicit review");
      expect(await inventory()).toEqual(before);
    });
  }
  it("reuses caller transaction so inventory and all links roll back together", async () => {
    const before = await inventory();
    await expect(
      ctx.handle.db.transaction().execute(async (trx) => {
        const report = await reconcileDonorFiles(trx, snapshot, { mode: "apply", stat });
        expect(report.changes).toMatchObject({ assetsUpdated: 1, linksCreated: 2 });
        throw new Error("caller rollback");
      })
    ).rejects.toThrow("caller rollback");
    expect(await inventory()).toEqual(before);
  });
  it.skipIf(name !== "sqlite")(
    "rolls back asset enrichment and first link when a later insert fails",
    async () => {
      const db = ctx.handle.db;
      await sql`create trigger fail_second_music_mapping before insert on track_file_mappings
      when new.track_id = ${sql.lit(album.trackIds[1]!)} begin select raise(abort, 'fixture mapping failure'); end`.execute(
        db
      );
      const before = await inventory();
      await expect(reconcileDonorFiles(db, snapshot, { mode: "apply", stat })).rejects.toThrow(
        "fixture mapping failure"
      );
      expect(await inventory()).toEqual(before);
    }
  );
  it.skipIf(name !== "sqlite")(
    "admits a file appearing after the absent candidate lookup before reading its anchor",
    async () => {
      const db = ctx.handle.db;
      const saved = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      await db.deleteFrom("file_assets").where("id", "=", fileId).execute();
      const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
      const second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
      await sql`pragma busy_timeout = 0`.execute(second.db);
      let appeared = false;
      let attempted = false;
      let correctionError: unknown;
      const queries = new Map<object, "candidate" | "anchor">();
      const observed = db.withPlugin({
        transformQuery({ node, queryId }) {
          if (node.kind === "SelectQueryNode") {
            const query = JSON.stringify(node);
            if (!appeared && query.includes('"name":"file_assets"'))
              queries.set(queryId, "candidate");
            else if (!attempted && query.includes('"name":"music_file_assignments"'))
              queries.set(queryId, "anchor");
          }
          return node;
        },
        async transformResult({ result, queryId }) {
          const kind = queries.get(queryId);
          queries.delete(queryId);
          if (kind === "candidate") {
            expect(result.rows).toEqual([]);
            await second.db.insertInto("file_assets").values(saved).execute();
            appeared = true;
          } else if (kind === "anchor") {
            attempted = true;
            try {
              await withMusicFileWrite(second.db, fileId, async (trx) => {
                await trx
                  .insertInto("music_file_assignments")
                  .values({
                    file_asset_id: fileId,
                    album_identity_id: album.albumId,
                    edition_id: album.editionId,
                    revision: randomUUID(),
                    updated_at: new Date().toISOString(),
                  })
                  .execute();
              });
            } catch (error) {
              correctionError = error;
            }
          }
          return result;
        },
      });
      try {
        const report = await reconcileDonorFiles(observed, snapshot, { mode: "apply", stat });
        expect(appeared).toBe(true);
        expect(attempted).toBe(true);
        expect(correctionError).toMatchObject({ code: "SQLITE_BUSY" });
        expect(report.changes).toMatchObject({
          assetsCreated: 0,
          assetsUpdated: 1,
          linksCreated: 2,
        });
        expect((await inventory()).links).toHaveLength(2);
      } finally {
        await second.destroy();
      }
    }
  );
  it.skipIf(name !== "postgres")(
    "serializes a concurrent correction for an absent-then-appeared file under READ COMMITTED",
    async () => {
      const db = ctx.handle.db;
      const saved = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      await db.deleteFrom("file_assets").where("id", "=", fileId).execute();
      let firstPid = 0;
      let appeared = false;
      let attempted = false;
      let blockedByFirst = false;
      let correctionFinished = false;
      let correction: Promise<{ error?: unknown }> | undefined;
      const queries = new Map<object, "candidate" | "anchor">();
      const observed = db.withPlugin({
        transformQuery({ node, queryId }) {
          if (node.kind === "SelectQueryNode") {
            const query = JSON.stringify(node);
            if (!appeared && query.includes('"name":"file_assets"'))
              queries.set(queryId, "candidate");
            else if (!attempted && query.includes('"name":"music_file_assignments"'))
              queries.set(queryId, "anchor");
          }
          return node;
        },
        async transformResult({ result, queryId }) {
          const kind = queries.get(queryId);
          queries.delete(queryId);
          if (kind === "candidate") {
            expect(result.rows).toEqual([]);
            await db.insertInto("file_assets").values(saved).execute();
            appeared = true;
          } else if (kind === "anchor") {
            attempted = true;
            let identify!: (pid: number) => void;
            const started = new Promise<number>((resolve) => {
              identify = resolve;
            });
            correction = db
              .transaction()
              .execute(async (trx) => {
                await sql`set local statement_timeout = '15s'`.execute(trx);
                identify(
                  (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)).rows[0]!
                    .pid
                );
                await withMusicFileWrite(trx, fileId, async (admitted) => {
                  await admitted
                    .deleteFrom("track_file_mappings")
                    .where("file_asset_id", "=", fileId)
                    .execute();
                  await admitted
                    .insertInto("music_file_assignments")
                    .values({
                      file_asset_id: fileId,
                      album_identity_id: album.albumId,
                      edition_id: album.editionId,
                      revision: randomUUID(),
                      updated_at: new Date().toISOString(),
                    })
                    .execute();
                });
              })
              .then(
                () => ({}),
                (error: unknown) => ({ error })
              )
              .finally(() => {
                correctionFinished = true;
              });
            const secondPid = await Promise.race([
              started,
              correction.then(() => {
                throw new Error("Correction exited before PID admission");
              }),
            ]);
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline && !correctionFinished) {
              const result = await sql<{
                blocked: boolean;
              }>`select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked`.execute(db);
              if (result.rows[0]?.blocked) {
                blockedByFirst = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          }
          return result;
        },
      });
      let outcome: { error?: unknown } | undefined;
      try {
        await observed
          .transaction()
          .setIsolationLevel("read committed")
          .execute(async (trx) => {
            await sql`set local statement_timeout = '15s'`.execute(trx);
            firstPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
              .rows[0]!.pid;
            await reconcileDonorFiles(trx, snapshot, { mode: "apply", stat });
          });
      } finally {
        outcome = await correction;
      }
      expect(appeared).toBe(true);
      expect(attempted).toBe(true);
      expect(outcome).toEqual({});
      expect(blockedByFirst).toBe(true);
      expect((await inventory()).links).toEqual([]);
      expect((await inventory()).anchors).toHaveLength(1);
    },
    25000
  );
});
