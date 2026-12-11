import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("Comic lifecycle API [$name]", ({ create, name }) => {
  it.each([
    "roundtrip",
    "stale",
    "late-observe",
    "late-session",
    "late-members",
    ...(name === "postgres" ? ["fenced-mode", "fenced-actor", "fenced-session"] : []),
  ])(
    "preserves exact list evidence (%s)",
    async (mode) => {
      const ctx = await create();
      const dir = await mkdtemp(path.join(tmpdir(), "mediarr-comic-lifecycle-"));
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
      let spy: ReturnType<typeof vi.spyOn> | undefined;
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "lifecycle-admin", password: "synthetic-lifecycle-only" },
        });
        expect(setup.statusCode, setup.body).toBe(200);
        const signed = setup.cookies.find((item) => item.name === "mediarr_session")!;
        const headers = { cookie: `${signed.name}=${signed.value}` };
        const actor = (await app.inject({ url: "/api/v1/auth/session", headers })).json().user
          .id as string;
        await runtime.mode.setObserve(false);
        const created = await app.inject({
          method: "POST",
          url: "/api/v1/comics/reading-lists",
          headers,
          payload: { name: "Preserved lifecycle", description: "original description" },
        });
        expect(created.statusCode, created.body).toBe(201);
        const id = created.json().id as string;
        const endpoint = `/api/v1/comics/reading-lists/${id}`;
        const read = async () =>
          (await app.inject({ url: `${endpoint}/metadata`, headers })).json();
        let snapshot = await read();
        const seeded = await app.inject({
          method: "PUT",
          url: `${endpoint}/metadata`,
          headers,
          payload: {
            expectedRevision: snapshot.revision,
            items: [
              { kind: "descriptor", seriesTitle: "Fixture Series", issueIdentifier: "Annual 1" },
              { kind: "descriptor", seriesTitle: "Fixture Series", issueIdentifier: "1.5" },
            ],
          },
        });
        expect(seeded.statusCode, seeded.body).toBe(200);
        snapshot = await read();
        if (mode === "stale") {
          expect(
            (
              await app.inject({
                method: "PUT",
                url: `${endpoint}/metadata`,
                headers,
                payload: { expectedRevision: snapshot.revision, name: "Concurrent reviewed edit" },
              })
            ).statusCode
          ).toBe(200);
        }
        const before = await read();
        const members = await db
          .selectFrom("comic_reading_list_items")
          .selectAll()
          .where("list_id", "=", id)
          .orderBy("position")
          .execute();
        const assets = await db.selectFrom("file_assets").selectAll().execute();
        const jobs = await db.selectFrom("jobs").selectAll().execute();
        let grants = 0;
        let fenceCode: string | undefined;
        if (mode.startsWith("late-") || mode.startsWith("fenced-")) {
          const original = runtime.authorizeDatabaseMutation.bind(runtime);
          spy = vi
            .spyOn(runtime, "authorizeDatabaseMutation")
            .mockImplementation(async (trx, operation) => {
              const capability = await original(trx, operation);
              if (operation === "comics.reading-list.lifecycle" && ++grants === 3) {
                if (mode.startsWith("fenced-")) {
                  try {
                    if (mode === "fenced-mode")
                      await db
                        .selectFrom("app_settings")
                        .select("key")
                        .where("key", "=", "runtime.denyAllSideEffects")
                        .forUpdate()
                        .noWait()
                        .executeTakeFirstOrThrow();
                    if (mode === "fenced-actor")
                      await db
                        .selectFrom("users")
                        .select("id")
                        .where("id", "=", actor)
                        .forUpdate()
                        .noWait()
                        .executeTakeFirstOrThrow();
                    if (mode === "fenced-session")
                      await db
                        .selectFrom("sessions")
                        .select("token_hash")
                        .where("user_id", "=", actor)
                        .forUpdate()
                        .noWait()
                        .executeTakeFirstOrThrow();
                  } catch (error) {
                    if (error && typeof error === "object" && "code" in error)
                      fenceCode = String(error.code);
                    else throw error;
                  }
                }
                if (mode === "late-observe")
                  await trx
                    .updateTable("app_settings")
                    .set({ value: "1" })
                    .where("key", "=", "runtime.denyAllSideEffects")
                    .execute();
                if (mode === "late-session")
                  await trx.deleteFrom("sessions").where("user_id", "=", actor).execute();
                if (mode === "late-members")
                  await trx
                    .updateTable("comic_reading_list_items")
                    .set({ issue_identifier: "Changed" })
                    .where("list_id", "=", id)
                    .where("position", "=", 0)
                    .execute();
              }
              return capability;
            });
        }
        const archived = await app.inject({
          method: "POST",
          url: `${endpoint}/lifecycle`,
          headers,
          payload: { expectedRevision: snapshot.revision, archived: true },
        });
        if (mode === "roundtrip" || mode.startsWith("fenced-")) {
          if (mode.startsWith("fenced-")) expect(fenceCode).toBe("55P03");
          expect(archived.statusCode, archived.body).toBe(200);
          expect(archived.json().items).toEqual(before.items);
          expect(archived.json().archivedAt).toBe(archived.json().updatedAt);
          const active = await app.inject({
            url: "/api/v1/comics/reading-lists?state=active",
            headers,
          });
          const inactive = await app.inject({
            url: "/api/v1/comics/reading-lists?state=archived",
            headers,
          });
          expect(active.json().lists).toEqual([]);
          expect(inactive.json().lists[0].id).toBe(id);
          const restored = await app.inject({
            method: "POST",
            url: `${endpoint}/lifecycle`,
            headers,
            payload: { expectedRevision: archived.json().revision, archived: false },
          });
          expect(restored.statusCode, restored.body).toBe(200);
          expect(restored.json()).toMatchObject({
            archivedAt: null,
            items: before.items,
            name: before.name,
          });
        } else {
          expect(archived.statusCode, archived.body).toBe(
            mode === "stale" || mode === "late-members" ? 409 : 403
          );
          expect(await read()).toEqual(before);
          if (mode.startsWith("late-")) expect(grants).toBe(3);
        }
        expect(
          await db
            .selectFrom("comic_reading_list_items")
            .selectAll()
            .where("list_id", "=", id)
            .orderBy("position")
            .execute()
        ).toEqual(members);
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
        expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
      } finally {
        spy?.mockRestore();
        await app.close();
        await runtime.engine.stop();
        await ctx.cleanup();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000
  );
});
