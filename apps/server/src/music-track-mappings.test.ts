import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

type Dialect = Awaited<ReturnType<typeof testDialects>>[number];
async function fixture(dialect: Dialect) {
  const ctx = await dialect.create();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-track-mappings-"));
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  const headers = {
    cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
  };
  const music = new MusicRepository(ctx.handle.db);
  const artistId = await music.createArtist({ name: "Synthetic artist" });
  const album = await music.addAlbum(artistId, {
    title: "Synthetic two-disc release",
    editionName: "Original",
    discCount: 2,
    tracks: [
      { disc: 2, track: 1, title: "Second disc", recordingId: "private-recording-id" },
      { disc: 1, track: 2, title: "Shared recording" },
      { disc: 1, track: 1, title: "Opening" },
    ],
  });
  return {
    db: ctx.handle.db,
    music,
    app,
    runtime,
    dir,
    headers,
    artistId,
    ...album,
    close: async () => {
      await app.close();
      await runtime.stop();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const url = (f: Fixture) => `/api/v1/music/albums/${f.albumId}/track-mappings`;
const read = (f: Fixture) => f.app.inject({ method: "GET", url: url(f), headers: f.headers });
const productRows = async (f: Fixture) => ({
  identities: await f.db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
  aliases: await f.db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
  artists: await f.db.selectFrom("artists").selectAll().orderBy("identity_id").execute(),
  albums: await f.db.selectFrom("album_groups").selectAll().orderBy("identity_id").execute(),
  editions: await f.db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
  tracks: await f.db.selectFrom("tracks").selectAll().orderBy("id").execute(),
  maps: await f.db
    .selectFrom("track_file_mappings")
    .selectAll()
    .orderBy("track_id")
    .orderBy("file_asset_id")
    .execute(),
  assets: await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
  owners: await f.db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
  jobs: await f.db.selectFrom("jobs").selectAll().orderBy("id").execute(),
  config: await f.db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
});

for (const dialect of await testDialects()) {
  describe(`read-only Music track mappings [${dialect.name}]`, () => {
    it("reads multi-disc shared/multiple mappings without paths, source IDs, mutation or physical availability claims", async () => {
      const f = await fixture(dialect);
      try {
        const bytes = Buffer.from("Synthetic music bytes; never live media");
        const file = path.join(f.dir, "private-shared.flac");
        writeFileSync(file, bytes);
        const files = new FileAssetRepository(f.db);
        const shared = await files.upsertByPath({ path: file, sizeBytes: bytes.length });
        const absent = await files.upsertByPath({
          path: path.join(f.dir, "private-absent.flac"),
          sizeBytes: 77,
        });
        await files.markMissing(absent.id);
        await f.music.mapFileToTracks(shared.id, [f.trackIds[0]!, f.trackIds[1]!]);
        await f.music.mapFileToTracks(absent.id, [f.trackIds[1]!]);
        await f.music.setTrackMonitored(f.trackIds[0]!, false);
        await f.runtime.ownership.ingestLibraryFile(shared.id, file);
        const before = await productRows(f);
        const result = await read(f);
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json()).toEqual({
          albumId: f.albumId,
          artistId: f.artistId,
          title: "Synthetic two-disc release",
          editions: [
            {
              id: f.editionId,
              name: "Original",
              isDefault: true,
              discCount: 2,
              tracks: [
                {
                  id: f.trackIds[2],
                  discNumber: 1,
                  trackNumber: 1,
                  title: "Opening",
                  monitored: true,
                  mappedFileCount: 0,
                },
                {
                  id: f.trackIds[1],
                  discNumber: 1,
                  trackNumber: 2,
                  title: "Shared recording",
                  monitored: true,
                  mappedFileCount: 2,
                },
                {
                  id: f.trackIds[0],
                  discNumber: 2,
                  trackNumber: 1,
                  title: "Second disc",
                  monitored: false,
                  mappedFileCount: 1,
                },
              ],
            },
          ],
        });
        for (const privateValue of [
          file,
          absent.path,
          shared.id,
          absent.id,
          "private-recording-id",
        ])
          expect(result.body).not.toContain(privateValue);
        expect(result.body).not.toMatch(
          /"(?:files|path|available|fulfilled|quality|recordingExternalId)"/
        );
        expect(await productRows(f)).toEqual(before);
        expect(readFileSync(file)).toEqual(bytes);
        await f.music.unmapTrack(f.trackIds[1]!);
        const next = await read(f);
        expect(next.json().editions[0].tracks[1].mappedFileCount).toBe(0);
        expect(next.json().editions[0].tracks[2].mappedFileCount).toBe(1);
        expect(readFileSync(file)).toEqual(bytes);
      } finally {
        await f.close();
      }
    });

    it("preserves unresolved, empty and ambiguous edition truth without selecting or creating a default", async () => {
      const f = await fixture(dialect);
      try {
        const other = randomUUID();
        await f.db
          .insertInto("album_editions")
          .values({
            id: other,
            album_group_identity_id: f.albumId,
            name: null,
            is_default: 1,
            disc_count: 1,
            external_release_id: "private-release-id",
          })
          .execute();
        const before = await productRows(f);
        let result = await read(f);
        expect(result.statusCode, result.body).toBe(200);
        expect(
          result.json().editions.filter((e: { isDefault: boolean }) => e.isDefault)
        ).toHaveLength(2);
        expect(result.json().editions.find((e: { id: string }) => e.id === other).tracks).toEqual(
          []
        );
        expect(result.body).not.toContain("private-release-id");
        expect(await productRows(f)).toEqual(before);
        await f.db
          .updateTable("album_editions")
          .set({ is_default: 0 })
          .where("album_group_identity_id", "=", f.albumId)
          .execute();
        result = await read(f);
        expect(result.json().editions.every((e: { isDefault: boolean }) => !e.isDefault)).toBe(
          true
        );
        await f.db.deleteFrom("tracks").where("album_edition_id", "=", f.editionId).execute();
        await f.db
          .deleteFrom("album_editions")
          .where("album_group_identity_id", "=", f.albumId)
          .execute();
        result = await read(f);
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json()).toMatchObject({
          albumId: f.albumId,
          artistId: f.artistId,
          editions: [],
        });
      } finally {
        await f.close();
      }
    });

    it("validates album identity and permits authenticated viewer/Observe reads without acquisition", async () => {
      const f = await fixture(dialect);
      try {
        expect((await f.app.inject({ method: "GET", url: url(f) })).statusCode).toBe(401);
        expect(
          (
            await f.app.inject({
              method: "GET",
              url: "/api/v1/music/albums/invalid/track-mappings",
              headers: f.headers,
            })
          ).statusCode
        ).toBe(400);
        expect(
          (
            await f.app.inject({
              method: "GET",
              url: `/api/v1/music/albums/${randomUUID()}/track-mappings`,
              headers: f.headers,
            })
          ).statusCode
        ).toBe(404);
        expect(
          (
            await f.app.inject({
              method: "GET",
              url: `/api/v1/music/albums/${f.artistId}/track-mappings`,
              headers: f.headers,
            })
          ).statusCode
        ).toBe(404);
        expect(
          (await f.app.inject({ method: "POST", url: url(f), headers: f.headers })).statusCode
        ).toBe(404);
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        const before = await productRows(f);
        expect((await read(f)).statusCode).toBe(200);
        expect(await productRows(f)).toEqual(before);
        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        expect(
          (
            await f.app.inject({
              method: "PUT",
              url: "/api/v1/operations/observe",
              headers: f.headers,
              payload: { enabled: true },
            })
          ).statusCode
        ).toBe(200);
        const observed = await productRows(f);
        expect((await read(f)).statusCode).toBe(200);
        expect(await productRows(f)).toEqual(observed);
        expect(
          (await f.app.inject({ method: "POST", url: url(f), headers: f.headers })).statusCode
        ).toBe(503);
        expect(await productRows(f)).toEqual(observed);
      } finally {
        await f.close();
      }
    });
  });
}
