import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createTag, numericIdFor, setTags } from "./services/compat.js";

for (const dialect of await testDialects()) {
  describe(`native library Tags HTTP [${dialect.name}]`, () => {
    it.each(["movie", "series"] as const)(
      "saves and creates %s tags with CAS, compatibility coherence and effect gates",
      async (domain) => {
        const ctx = await dialect.create();
        const dir = mkdtempSync(path.join(tmpdir(), "mediarr-tags-"));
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
          const headers = { cookie };
          const db = ctx.handle.db;
          const id = await (domain === "movie"
            ? new MovieRepository(db).create({ title: "Tagged fixture" })
            : new SeriesRepository(db).create({ title: "Tagged fixture" }));
          const endpoint = `/api/v1/library/${domain}/${id}/tags`;
          const get = () => app.inject({ method: "GET", url: endpoint, headers });
          const put = (payload: Record<string, unknown>) =>
            app.inject({ method: "PUT", url: endpoint, headers, payload });
          const create = (payload: Record<string, unknown>) =>
            app.inject({ method: "POST", url: `${endpoint}/catalog`, headers, payload });
          const filePath = path.join(dir, "kept.mkv");
          const bytes = Buffer.from("synthetic tags fixture bytes");
          writeFileSync(filePath, bytes);
          const asset = await new FileAssetRepository(db).upsertByPath({
            path: filePath,
            sizeBytes: bytes.length,
          });
          await runtime.ownership.ingestLibraryFile(asset.id, filePath);
          const inventory = async () => ({
            assets: await db.selectFrom("file_assets").selectAll().execute(),
            claims: await db.selectFrom("ownership_claims").selectAll().execute(),
            aliases: await db.selectFrom("external_aliases").selectAll().execute(),
            jobs: await db.selectFrom("jobs").selectAll().execute(),
            item: await db
              .selectFrom(domain === "movie" ? "movies" : "series")
              .selectAll()
              .where("identity_id", "=", id)
              .execute(),
          });
          const before = await inventory();
          const first = await get();
          expect(first.statusCode, first.body).toBe(200);
          expect(first.json()).toMatchObject({
            domain,
            identityId: id,
            selectedTagIds: [],
            catalog: [],
            catalogTruncated: false,
          });
          const created = await create({
            expectedRevision: first.json().revision,
            label: "  Family scope  ",
          });
          expect(created.statusCode, created.body).toBe(201);
          const tagId = created.json().createdTagId as number;
          const restrictions = new ReleaseRestrictionRepository(db);
          const rule = await restrictions.create({
            name: "Dutch scope",
            enabled: true,
            mode: "require",
            scope: { type: "tag", id: String(tagId) },
            alternatives: [{ type: "phrase", value: "Dutch" }],
            preferenceScore: 0,
          });
          const effective = () =>
            restrictions.effective({ domain, resourceRef: `${domain}:${id}` }, "fixture-profile");
          expect((await effective()).rules).toEqual([]);
          expect(created.json()).toMatchObject({
            selectedTagIds: [],
            catalog: [{ id: tagId, label: "Family scope" }],
          });
          expect(
            (await put({ expectedRevision: first.json().revision, tagIds: [tagId] })).statusCode
          ).toBe(409);
          const saved = await put({
            expectedRevision: created.json().revision,
            tagIds: [tagId, tagId],
          });
          expect(saved.statusCode, saved.body).toBe(200);
          expect(saved.json().selectedTagIds).toEqual([tagId]);
          expect((await effective()).context.tagIds).toEqual([tagId]);
          expect((await effective()).rules.map((entry) => entry.id)).toEqual([rule.id]);
          expect(
            (await put({ expectedRevision: saved.json().revision, tagIds: [999999] })).statusCode
          ).toBe(400);
          expect(
            (await put({ expectedRevision: saved.json().revision, tagIds: [-1] })).statusCode
          ).toBe(400);
          expect((await get()).json().selectedTagIds).toEqual([tagId]);
          const second = await createTag(db, "Other scope");
          const reviewed = (await get()).json();
          const attempts = await Promise.all([
            put({ expectedRevision: reviewed.revision, tagIds: [tagId] }),
            put({ expectedRevision: reviewed.revision, tagIds: [second.id] }),
          ]);
          // One request is a no-op and may leave the content revision unchanged; use
          // two changing selections to prove one CAS winner below.
          expect(attempts.every((res) => [200, 409].includes(res.statusCode))).toBe(true);
          await setTags(db, `${domain}:${id}`, []);
          const concurrentBase = (await get()).json();
          const changing = await Promise.all([
            put({ expectedRevision: concurrentBase.revision, tagIds: [tagId] }),
            put({ expectedRevision: concurrentBase.revision, tagIds: [second.id] }),
          ]);
          expect(changing.map((res) => res.statusCode).sort()).toEqual([200, 409]);
          expect((await get()).json().selectedTagIds).toEqual(
            changing.find((res) => res.statusCode === 200)!.json().selectedTagIds
          );
          const issued = await app.inject({
            method: "POST",
            url: "/api/v1/tokens",
            headers,
            payload: {
              name: "tags-compat",
              scopes: [`compat:${domain === "movie" ? "radarr" : "sonarr"}`],
            },
          });
          const compatHeaders = { "x-api-key": issued.json().token as string };
          const persona = domain === "movie" ? "radarr" : "sonarr";
          const compatId = await numericIdFor(db, `${domain}:${id}`);
          const staleCatalog = (await get()).json();
          expect(
            (
              await app.inject({
                method: "PUT",
                url: `/compat/${persona}/api/v3/tag/${tagId}`,
                headers: compatHeaders,
                payload: { label: "Reviewed renamed scope" },
              })
            ).statusCode
          ).toBe(200);
          expect(
            (await put({ expectedRevision: staleCatalog.revision, tagIds: [] })).statusCode
          ).toBe(409);
          const compatPut = await app.inject({
            method: "PUT",
            url: `/compat/${persona}/api/v3/${domain}`,
            headers: compatHeaders,
            payload: { id: compatId, tags: [second.id] },
          });
          expect(compatPut.statusCode, compatPut.body).toBe(200);
          expect((await get()).json().selectedTagIds).toEqual([second.id]);
          const clear = await put({ expectedRevision: (await get()).json().revision, tagIds: [] });
          expect(clear.statusCode).toBe(200);
          expect(clear.json().selectedTagIds).toEqual([]);
          expect((await effective()).rules).toEqual([]);
          expect(
            (
              await app.inject({
                method: "GET",
                url: `/api/v1/library/${domain === "movie" ? "series" : "movie"}/${id}/tags`,
                headers,
              })
            ).statusCode
          ).toBe(404);
          await db
            .updateTable("users")
            .set({ role: "user" })
            .where("username", "=", "admin")
            .execute();
          expect((await get()).statusCode).toBe(200);
          expect(
            (await put({ expectedRevision: clear.json().revision, tagIds: [] })).statusCode
          ).toBe(403);
          expect(
            (await create({ expectedRevision: clear.json().revision, label: "Viewer" })).statusCode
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
                headers,
                payload: { enabled: true },
              })
            ).statusCode
          ).toBe(200);
          expect((await get()).statusCode).toBe(200);
          expect(
            (await put({ expectedRevision: clear.json().revision, tagIds: [] })).statusCode
          ).toBe(503);
          expect(
            (await create({ expectedRevision: clear.json().revision, label: "Observe" })).statusCode
          ).toBe(503);
          expect(await inventory()).toEqual(before);
          expect(readFileSync(filePath)).toEqual(bytes);
        } finally {
          await app.close();
          await runtime.stop();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    );
  });
}
