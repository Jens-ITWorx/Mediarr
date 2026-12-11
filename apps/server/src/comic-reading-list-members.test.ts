import { mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { ComicCollectionRepository } from "@mediarr/comics";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

for (const dialect of await testDialects()) {
  it(`${dialect.name} pages oversized list members for a signed non-admin in Observe without mutations`, async () => {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const parent = await realpath(tmpdir());
    const directory = await mkdtemp(path.join(parent, "mediarr-comic-members-api-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DB_DRIVER: dialect.name,
      ...(dialect.name === "postgres"
        ? { MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL! }
        : {}),
    });
    const runtime = createRuntime(db, { dataDir: directory, appConfig: config });
    const app = await buildApp({
      config,
      runtime,
      dbHandle: ctx.handle,
      webDistDir: path.join(directory, "none"),
    });
    try {
      await runtime.engine.stop();
      await app.ready();
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "synthetic-comic-member-browser-only" },
      });
      await createUser(db, {
        username: "reader",
        password: "synthetic-comic-member-reader-only",
        role: "user",
      });
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "reader", password: "synthetic-comic-member-reader-only" },
      });
      expect(login.statusCode).toBe(200);
      const cookie = `mediarr_session=${login.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
      const collections = new ComicCollectionRepository(db);
      const listId = await collections.createReadingList({
        name: "Oversized API list",
        source: "cbl",
      });
      await collections.setReadingListItems(
        listId,
        Array.from({ length: 513 }, (_, index) => ({
          seriesTitle: "Raw Series",
          issueIdentifier: `Annual ${index + 1}`,
        }))
      );
      const retained = await db
        .selectFrom("comic_reading_list_items")
        .selectAll()
        .orderBy("position")
        .execute();
      const events = await db.selectFrom("events").selectAll().orderBy("id").execute();
      const jobs = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
      const endpoint = `/api/v1/comics/reading-lists/${listId}/members`;
      expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
      const read = (query = "") => app.inject({ url: endpoint + query, headers: { cookie } });
      const first = await read("?limit=50&offset=0");
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({
        list: { id: listId, name: "Oversized API list" },
        pagination: { limit: 50, offset: 0, hasMore: true },
      });
      expect(first.json().items).toHaveLength(50);
      const last = await read("?limit=50&offset=500");
      expect(last.statusCode, last.body).toBe(200);
      expect(last.json().items.map((item: { position: number }) => item.position)).toEqual(
        Array.from({ length: 13 }, (_, index) => index + 500)
      );
      expect(last.json().pagination.hasMore).toBe(false);
      expect((await read("?limit=51")).statusCode).toBe(400);
      expect((await read("?offset=-1")).statusCode).toBe(400);
      expect((await read("?offset=100001")).statusCode).toBe(400);
      expect((await read("?editable=true")).statusCode).toBe(400);
      expect(
        (
          await app.inject({
            url: `/api/v1/comics/reading-lists/${listId}/metadata`,
            headers: { cookie },
          })
        ).statusCode
      ).toBe(413);
      const legacy = await app.inject({
        url: `/api/v1/comics/reading-lists/${listId}`,
        headers: { cookie },
      });
      expect(legacy.statusCode).toBe(200);
      expect(legacy.json().items).toHaveLength(513);
      expect(
        await db.selectFrom("comic_reading_list_items").selectAll().orderBy("position").execute()
      ).toEqual(retained);
      expect(await db.selectFrom("events").selectAll().orderBy("id").execute()).toEqual(events);
      expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(jobs);
    } finally {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        path.dirname(directory) !== parent ||
        !path.basename(directory).startsWith("mediarr-comic-members-api-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
}
