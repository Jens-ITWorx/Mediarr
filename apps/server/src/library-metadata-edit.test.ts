import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  IdentityRepository,
  MovieRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`library metadata Edit HTTP [${dialect.name}]`, () => {
    for (const domain of ["movie", "series"] as const) {
      it(`saves ${domain} metadata into detail/list, fences stale edits and preserves assets`, async () => {
        const ctx = await dialect.create();
        const dir = mkdtempSync(path.join(tmpdir(), "mediarr-metadata-edit-"));
        const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
        const app = await buildApp({
          config: loadConfig({
            MEDIARR_ENV: "test",
            MEDIARR_DATA_DIR: dir,
            MEDIARR_LOG_LEVEL: "error",
          }),
          dbHandle: ctx.handle,
          runtime,
          webDistDir: path.join(dir, "no-dist"),
        });
        try {
          await app.ready();
          const setup = await app.inject({
            method: "POST",
            url: "/api/v1/auth/setup",
            payload: { username: "admin", password: "correct-horse-battery" },
          });
          const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
          const db = ctx.handle.db;
          const id =
            domain === "movie"
              ? await new MovieRepository(db).create({ title: "Original", year: 2021 })
              : await new SeriesRepository(db).create({ title: "Original", year: 2021 });
          await new IdentityRepository(db).setExternalAlias(id, {
            provider: "tmdb",
            namespace: domain,
            value: "fixture-identity",
          });
          const filePath = path.join(dir, "unchanged-fixture.mkv");
          const bytes = Buffer.from("synthetic metadata edit fixture bytes");
          writeFileSync(filePath, bytes);
          const asset = await new FileAssetRepository(db).upsertByPath({
            path: filePath,
            sizeBytes: bytes.length,
          });
          await runtime.ownership.ingestLibraryFile(asset.id, filePath);
          if (domain === "movie") {
            const movies = new MovieRepository(db);
            await movies.attachFile((await movies.get(id))!.editions[0]!.id, asset.id);
          }
          const preserved = async () => ({
            assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
            mappings: await db.selectFrom("movie_edition_files").selectAll().execute(),
            aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
            ownership: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
            representations: await db
              .selectFrom("representation_profiles")
              .selectAll()
              .orderBy("id")
              .execute(),
            jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
          });
          const before = await preserved();
          const endpoint = `/api/v1/library/${domain}/${id}/metadata`;
          const get = () => app.inject({ method: "GET", url: endpoint, headers: { cookie } });
          const put = (payload: Record<string, unknown>) =>
            app.inject({ method: "PUT", url: endpoint, headers: { cookie }, payload });
          const initial = (await get()).json();
          expect(initial).toMatchObject({
            title: "Original",
            year: 2021,
            fields: { title: null, year: null },
          });
          const saved = await put({
            expectedRevision: initial.revision,
            changes: { title: "Corrected title", year: null },
          });
          expect(saved.statusCode, saved.body).toBe(200);
          const current = saved.json();
          expect(current).toMatchObject({
            title: "Corrected title",
            year: null,
            fields: {
              title: { value: "Corrected title", sourceProvider: "manual", locked: true },
              year: { value: null, sourceProvider: "manual", locked: true },
            },
          });
          const plural = domain === "movie" ? "movies" : "series";
          expect(
            (
              await app.inject({
                method: "GET",
                url: `/api/v1/${plural}/${id}`,
                headers: { cookie },
              })
            ).json()
          ).toMatchObject({ title: "Corrected title", year: null });
          const list = (
            await app.inject({
              method: "GET",
              url: `/api/v1/${plural}?q=corrected&sort=title`,
              headers: { cookie },
            })
          ).json();
          expect(list[plural]).toEqual([
            expect.objectContaining({ title: "Corrected title", year: null }),
          ]);
          expect(
            (
              await put({
                expectedRevision: initial.revision,
                changes: { title: "Stale overwrite", year: 2000 },
              })
            ).statusCode
          ).toBe(409);
          expect((await get()).json()).toEqual(current);
          for (const changes of [
            { title: " " },
            { year: 0 },
            { year: 2021.5 },
            { monitored: false },
            {},
          ]) {
            expect((await put({ expectedRevision: current.revision, changes })).statusCode).toBe(
              400
            );
            expect((await get()).json()).toEqual(current);
          }
          const unlock = await app.inject({
            method: "DELETE",
            url: `${endpoint}/locks/year`,
            headers: { cookie },
            payload: { expectedRevision: current.revision },
          });
          expect(unlock.statusCode, unlock.body).toBe(200);
          expect(unlock.json()).toMatchObject({
            title: "Corrected title",
            year: null,
            fields: { year: { value: null, locked: false } },
          });
          expect(
            (
              await app.inject({
                method: "DELETE",
                url: `${endpoint}/locks/title`,
                headers: { cookie },
                payload: { expectedRevision: current.revision },
              })
            ).statusCode
          ).toBe(409);
          const latest = (await get()).json();
          await db
            .updateTable("users")
            .set({ role: "user" })
            .where("username", "=", "admin")
            .execute();
          expect(
            (
              await put({
                expectedRevision: latest.revision,
                changes: { title: "Viewer mutation" },
              })
            ).statusCode
          ).toBe(403);
          await db
            .updateTable("users")
            .set({ role: "admin" })
            .where("username", "=", "admin")
            .execute();
          expect(
            (
              await app.inject({
                method: "PUT",
                url: "/api/v1/operations/observe",
                headers: { cookie },
                payload: { enabled: true },
              })
            ).statusCode
          ).toBe(200);
          expect(
            (
              await put({
                expectedRevision: latest.revision,
                changes: { title: "Observe mutation" },
              })
            ).statusCode
          ).toBe(503);
          expect(
            (
              await app.inject({
                method: "DELETE",
                url: `${endpoint}/locks/title`,
                headers: { cookie },
                payload: { expectedRevision: latest.revision },
              })
            ).statusCode
          ).toBe(503);
          expect((await get()).json()).toEqual(latest);
          expect(await preserved()).toEqual(before);
          expect(readFileSync(filePath)).toEqual(bytes);
        } finally {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    }
  });
}
