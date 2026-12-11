import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { ComicRepository } from "@mediarr/comics";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("Comic reading-list delete API [$name]", ({ create, name }) => {
  it("deletes only the reviewed archived list and writes its atomic audit event", async () => {
    const ctx = await create();
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-comic-delete-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DB_DRIVER: name,
      ...(name === "postgres" ? { MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL! } : {}),
    });
    const db = ctx.handle.db;
    const runtime = createRuntime(db, { dataDir: dir, appConfig: config, pollMs: 20 });
    const app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    try {
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "delete-admin", password: "synthetic-delete-only" },
      });
      expect(setup.statusCode, setup.body).toBe(200);
      const signed = setup.cookies.find((item) => item.name === "mediarr_session")!;
      const headers = { cookie: `${signed.name}=${signed.value}` };
      const actorId = (await app.inject({ url: "/api/v1/auth/session", headers })).json().user
        .id as string;
      await runtime.mode.setObserve(false);

      const created = await app.inject({
        method: "POST",
        url: "/api/v1/comics/reading-lists",
        headers,
        payload: { name: "Delete this exact list" },
      });
      expect(created.statusCode, created.body).toBe(201);
      const id = created.json().id as string;
      const endpoint = `/api/v1/comics/reading-lists/${id}`;
      let snapshot = (await app.inject({ url: `${endpoint}/metadata`, headers })).json();
      const edited = await app.inject({
        method: "PUT",
        url: `${endpoint}/metadata`,
        headers,
        payload: {
          expectedRevision: snapshot.revision,
          items: [
            { kind: "descriptor", seriesTitle: "Unlinked fixture", issueIdentifier: "Annual 1" },
          ],
        },
      });
      expect(edited.statusCode, edited.body).toBe(200);
      const comics = new ComicRepository(db);
      const seriesIdentityId = await comics.createSeries({ title: "Protected series" });
      const issueIdentityId = await comics.upsertIssue(seriesIdentityId, {
        issueIdentifier: "Protected 1",
      });
      await db
        .insertInto("comic_reading_list_items")
        .values({
          list_id: id,
          position: 1,
          issue_identity_id: issueIdentityId,
          series_title: "Protected series",
          issue_identifier: "Protected 1",
        })
        .execute();
      snapshot = (await app.inject({ url: `${endpoint}/metadata`, headers })).json();
      const assetId = randomUUID();
      const physicalFileId = randomUUID();
      const fixtureTime = new Date().toISOString();
      await db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: `/synthetic/${assetId}.cbz`,
          size_bytes: 123,
          mtime: null,
          media_info: null,
          discovered_at: fixtureTime,
          verified_at: null,
          missing_since: null,
          created_at: fixtureTime,
          updated_at: fixtureTime,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          import_revision: null,
          post_processing_until: null,
        })
        .execute();
      await db
        .insertInto("physical_files")
        .values({
          id: physicalFileId,
          device_id: "synthetic-device",
          inode: assetId,
          size_bytes: 123,
          link_count: 1,
          sample_hash: null,
          first_seen_at: fixtureTime,
          last_seen_at: fixtureTime,
        })
        .execute();
      await db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: physicalFileId,
          owner_kind: "library",
          owner_ref: `file-asset:${assetId}`,
          path: `/synthetic/${assetId}.cbz`,
          active: 1,
          created_at: fixtureTime,
          removed_at: null,
        })
        .execute();
      const archived = await app.inject({
        method: "POST",
        url: `${endpoint}/lifecycle`,
        headers,
        payload: { expectedRevision: snapshot.revision, archived: true },
      });
      expect(archived.statusCode, archived.body).toBe(200);
      snapshot = archived.json();

      const wrongName = await app.inject({
        method: "DELETE",
        url: endpoint,
        headers,
        payload: { expectedRevision: snapshot.revision, confirmationName: `${snapshot.name} ` },
      });
      expect(wrongName.statusCode).toBe(409);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: endpoint,
            headers,
            payload: { expectedRevision: "f".repeat(64), confirmationName: snapshot.name },
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/v1/comics/reading-lists/${randomUUID()}`,
            headers,
            payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
          })
        ).statusCode
      ).toBe(404);

      const active = await app.inject({
        method: "POST",
        url: "/api/v1/comics/reading-lists",
        headers,
        payload: { name: "Active refusal" },
      });
      const activeSnapshot = (
        await app.inject({
          url: `/api/v1/comics/reading-lists/${active.json().id}/metadata`,
          headers,
        })
      ).json();
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/v1/comics/reading-lists/${active.json().id}`,
            headers,
            payload: {
              expectedRevision: activeSnapshot.revision,
              confirmationName: activeSnapshot.name,
            },
          })
        ).statusCode
      ).toBe(409);

      let phaseGrants = 0;
      const originalAuthorize = runtime.authorizeDatabaseMutation.bind(runtime);
      const drift = vi
        .spyOn(runtime, "authorizeDatabaseMutation")
        .mockImplementation(async (trx, operation) => {
          const capability = await originalAuthorize(trx, operation);
          if (operation === "comics.reading-list.delete" && ++phaseGrants === 2)
            await trx
              .updateTable("comic_reading_lists")
              .set({ source: "cbl" })
              .where("id", "=", id)
              .execute();
          return capability;
        });
      const sourceDrift = await app.inject({
        method: "DELETE",
        url: endpoint,
        headers,
        payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
      });
      drift.mockRestore();
      expect(sourceDrift.statusCode).toBe(409);
      expect((await app.inject({ url: `${endpoint}/metadata`, headers })).json()).toEqual(snapshot);

      phaseGrants = 0;
      const memberDriftSpy = vi
        .spyOn(runtime, "authorizeDatabaseMutation")
        .mockImplementation(async (trx, operation) => {
          const capability = await originalAuthorize(trx, operation);
          if (operation === "comics.reading-list.delete" && ++phaseGrants === 2)
            await trx
              .updateTable("comic_reading_list_items")
              .set({ issue_identifier: "Changed after review" })
              .where("list_id", "=", id)
              .where("position", "=", 0)
              .execute();
          return capability;
        });
      const memberDrift = await app.inject({
        method: "DELETE",
        url: endpoint,
        headers,
        payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
      });
      memberDriftSpy.mockRestore();
      expect(memberDrift.statusCode).toBe(409);
      expect((await app.inject({ url: `${endpoint}/metadata`, headers })).json()).toEqual(snapshot);

      for (const lateChange of ["actor", "session", "observe", "linked"] as const) {
        let lateGrants = 0;
        const lateAuthority = vi
          .spyOn(runtime, "authorizeDatabaseMutation")
          .mockImplementation(async (trx, operation) => {
            const capability = await originalAuthorize(trx, operation);
            if (operation === "comics.reading-list.delete" && ++lateGrants === 3) {
              if (lateChange === "actor")
                await trx
                  .updateTable("users")
                  .set({ role: "user" })
                  .where("id", "=", actorId)
                  .execute();
              if (lateChange === "session")
                await trx.deleteFrom("sessions").where("user_id", "=", actorId).execute();
              if (lateChange === "observe")
                await trx
                  .updateTable("app_settings")
                  .set({ value: "1" })
                  .where("key", "=", "runtime.denyAllSideEffects")
                  .execute();
              if (lateChange === "linked")
                await trx
                  .updateTable("comic_issues")
                  .set({ issue_identifier: "Drift after audit" })
                  .where("identity_id", "=", issueIdentityId)
                  .execute();
            }
            return capability;
          });
        const lateDenied = await app.inject({
          method: "DELETE",
          url: endpoint,
          headers,
          payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
        });
        lateAuthority.mockRestore();
        expect(lateDenied.statusCode, `${lateChange}: ${lateDenied.body}`).toBe(
          lateChange === "linked" ? 409 : 403
        );
        expect((await app.inject({ url: `${endpoint}/metadata`, headers })).json()).toEqual(
          snapshot
        );
      }

      await db
        .updateTable("app_settings")
        .set({ value: "1" })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: endpoint,
            headers,
            payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
          })
        ).statusCode
      ).toBe(503);
      await db
        .updateTable("app_settings")
        .set({ value: "0" })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();

      await runtime.mode.setObserve(true);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: endpoint,
            headers,
            payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
          })
        ).statusCode
      ).toBe(503);
      expect((await app.inject({ url: `${endpoint}/metadata`, headers })).json()).toEqual(snapshot);
      await runtime.mode.setObserve(false);

      await db.updateTable("users").set({ role: "user" }).where("id", "=", actorId).execute();
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: endpoint,
            headers,
            payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
          })
        ).statusCode
      ).toBe(403);
      await db.updateTable("users").set({ role: "admin" }).where("id", "=", actorId).execute();

      const protectedBefore = {
        issues: await db.selectFrom("comic_issues").selectAll().execute(),
        series: await db.selectFrom("comic_series").selectAll().execute(),
        identities: await db.selectFrom("media_identities").selectAll().execute(),
        assets: await db.selectFrom("file_assets").selectAll().execute(),
        physicalFiles: await db.selectFrom("physical_files").selectAll().execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().execute(),
        jobs: await db.selectFrom("jobs").selectAll().execute(),
      };
      const response = await app.inject({
        method: "DELETE",
        url: endpoint,
        headers,
        payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        id,
        deleted: true,
        previousRevision: snapshot.revision,
      });
      expect(Object.keys(response.json()).sort()).toEqual(["deleted", "id", "previousRevision"]);
      expect(
        await db.selectFrom("comic_reading_lists").selectAll().where("id", "=", id).execute()
      ).toEqual([]);
      expect(
        await db
          .selectFrom("comic_reading_list_items")
          .selectAll()
          .where("list_id", "=", id)
          .execute()
      ).toEqual([]);
      const event = await db
        .selectFrom("events")
        .selectAll()
        .where("resource_ref", "=", `comic-reading-list:${id}`)
        .executeTakeFirstOrThrow();
      expect(event.type).toBe("comics.reading-list.deleted");
      expect(JSON.parse(event.payload)).toEqual({
        actorId,
        previousRevision: snapshot.revision,
        memberCount: 2,
        source: "manual",
        archivedAt: snapshot.archivedAt,
      });
      expect({
        issues: await db.selectFrom("comic_issues").selectAll().execute(),
        series: await db.selectFrom("comic_series").selectAll().execute(),
        identities: await db.selectFrom("media_identities").selectAll().execute(),
        assets: await db.selectFrom("file_assets").selectAll().execute(),
        physicalFiles: await db.selectFrom("physical_files").selectAll().execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().execute(),
        jobs: await db.selectFrom("jobs").selectAll().execute(),
      }).toEqual(protectedBefore);

      const repeated = await app.inject({
        method: "DELETE",
        url: endpoint,
        headers,
        payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
      });
      expect(repeated.statusCode).toBe(404);
      expect(
        await db
          .selectFrom("events")
          .selectAll()
          .where("resource_ref", "=", `comic-reading-list:${id}`)
          .execute()
      ).toHaveLength(1);

      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `${endpoint}?unexpected=1`,
            headers,
            payload: { expectedRevision: snapshot.revision, confirmationName: snapshot.name },
          })
        ).statusCode
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: endpoint,
            headers,
            payload: {
              expectedRevision: snapshot.revision,
              confirmationName: snapshot.name,
              extra: true,
            },
          })
        ).statusCode
      ).toBe(400);

      const oversized = await app.inject({
        method: "POST",
        url: "/api/v1/comics/reading-lists",
        headers,
        payload: { name: "Oversized refusal" },
      });
      const oversizedId = oversized.json().id as string;
      const oversizedPath = `/api/v1/comics/reading-lists/${oversizedId}`;
      const oversizedSnapshot = (
        await app.inject({ url: `${oversizedPath}/metadata`, headers })
      ).json();
      const oversizedArchive = await app.inject({
        method: "POST",
        url: `${oversizedPath}/lifecycle`,
        headers,
        payload: { expectedRevision: oversizedSnapshot.revision, archived: true },
      });
      await db
        .insertInto("comic_reading_list_items")
        .values(
          Array.from({ length: 501 }, (_, position) => ({
            list_id: oversizedId,
            position,
            issue_identity_id: null,
            series_title: "Oversized fixture",
            issue_identifier: String(position),
          }))
        )
        .execute();
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: oversizedPath,
            headers,
            payload: {
              expectedRevision: oversizedArchive.json().revision,
              confirmationName: oversizedSnapshot.name,
            },
          })
        ).statusCode
      ).toBe(413);
      expect(
        await db
          .selectFrom("comic_reading_lists")
          .select("id")
          .where("id", "=", oversizedId)
          .execute()
      ).toHaveLength(1);

      const imported = await app.inject({
        method: "POST",
        url: "/api/v1/comics/reading-lists/import-cbl",
        headers,
        payload: {
          xml: '<ReadingList><Name>CBL removal</Name><Books><Book Series="Unresolved" Number="4"/></Books></ReadingList>',
        },
      });
      expect(imported.statusCode, imported.body).toBe(201);
      const cblId = imported.json().listId as string;
      const cblPath = `/api/v1/comics/reading-lists/${cblId}`;
      const cblSnapshot = (await app.inject({ url: `${cblPath}/metadata`, headers })).json();
      const cblArchived = await app.inject({
        method: "POST",
        url: `${cblPath}/lifecycle`,
        headers,
        payload: { expectedRevision: cblSnapshot.revision, archived: true },
      });
      const cblDelete = await app.inject({
        method: "DELETE",
        url: cblPath,
        headers,
        payload: {
          expectedRevision: cblArchived.json().revision,
          confirmationName: cblSnapshot.name,
        },
      });
      expect(cblDelete.statusCode, cblDelete.body).toBe(200);
      const cblAudit = await db
        .selectFrom("events")
        .selectAll()
        .where("resource_ref", "=", `comic-reading-list:${cblId}`)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(cblAudit.payload)).toMatchObject({ source: "cbl", memberCount: 1 });
    } finally {
      await app.close();
      await runtime.engine.stop();
      await ctx.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
