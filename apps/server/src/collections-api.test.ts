import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MediaCollectionRepository, MetadataRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let movieA: string;
let movieB: string;
let seriesId: string;
let userCookie: string;

function cookieFrom(response: { cookies: { name: string; value: string }[] }): string {
  const session = response.cookies.find((entry) => entry.name === "mediarr_session");
  if (!session) throw new Error("session cookie missing");
  return `mediarr_session=${session.value}`;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-collections-api-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
  const movies = new MovieRepository(dbCtx.handle.db);
  movieA = await movies.create({ title: "The Matrix", year: 1999 });
  movieB = await movies.create({ title: "The Matrix Reloaded", year: 2003 });
  const series = new SeriesRepository(dbCtx.handle.db);
  seriesId = await series.create({ title: "The Office" });
  await series.addSeason(seriesId, 1, true);
  await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Pilot" });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "collection-api-test" } });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = cookieFrom(setup);
  await createUser(dbCtx.handle.db, {
    username: "collection-viewer",
    password: "collection-viewer-test",
    role: "user",
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "collection-viewer", password: "collection-viewer-test" },
  });
  expect(login.statusCode, login.body).toBe(200);
  userCookie = cookieFrom(login);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("collections API", () => {
  it("allows normal users to read active collections without exposing deleted data or mutation controls", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/collections",
      headers: { cookie },
      payload: {
        domain: "movie",
        title: "Viewer-readable collection",
        members: [{ resourceRef: `movie:${movieA}`, title: "The Matrix", year: 1999 }],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const revision = created.json().collection.revision as number;

    const list = await app.inject({ method: "GET", url: "/api/v1/collections", headers: { cookie: userCookie } });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().collections).toEqual(expect.arrayContaining([expect.objectContaining({ identityId: id })]));

    const detail = await app.inject({ method: "GET", url: `/api/v1/collections/${id}`, headers: { cookie: userCookie } });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().collection.identityId).toBe(id);

    const preview = await app.inject({ method: "GET", url: `/api/v1/collections/${id}/acquisition-preview`, headers: { cookie: userCookie } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().collectionId).toBe(id);

    const deniedCreate = await app.inject({
      method: "POST",
      url: "/api/v1/collections",
      headers: { cookie: userCookie },
      payload: { domain: "movie", title: "Should not be created" },
    });
    expect(deniedCreate.statusCode, deniedCreate.body).toBe(403);

    const archived = await app.inject({
      method: "DELETE",
      url: `/api/v1/collections/${id}`,
      headers: { cookie },
      payload: { expectedRevision: revision },
    });
    expect(archived.statusCode, archived.body).toBe(200);

    const hiddenFromList = await app.inject({ method: "GET", url: "/api/v1/collections?includeDeleted=true", headers: { cookie: userCookie } });
    expect(hiddenFromList.statusCode, hiddenFromList.body).toBe(200);
    expect(hiddenFromList.json().collections).not.toEqual(expect.arrayContaining([expect.objectContaining({ identityId: id })]));

    const hiddenDetail = await app.inject({ method: "GET", url: `/api/v1/collections/${id}?includeDeleted=true`, headers: { cookie: userCookie } });
    expect(hiddenDetail.statusCode, hiddenDetail.body).toBe(404);

    const adminDeletedDetail = await app.inject({ method: "GET", url: `/api/v1/collections/${id}?includeDeleted=true`, headers: { cookie } });
    expect(adminDeletedDetail.statusCode, adminDeletedDetail.body).toBe(200);
    expect(adminDeletedDetail.json().collection.deletedAt).not.toBeNull();

    const deniedDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/collections/${id}`,
      headers: { cookie: userCookie },
      payload: { expectedRevision: revision },
    });
    expect(deniedDelete.statusCode, deniedDelete.body).toBe(403);
  });

  it("supports real collection CRUD, member reconciliation preview and recoverable archive", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/collections",
      headers: { cookie },
      payload: {
        domain: "movie",
        title: "The Matrix Collection",
        provider: "tmdb",
        externalRef: "2344",
        monitored: true,
        members: [{ resourceRef: `movie:${movieA}`, title: "The Matrix", year: 1999 }],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    expect(created.json().collection.members).toHaveLength(1);
    let revision = created.json().collection.revision as number;

    const list = await app.inject({ method: "GET", url: "/api/v1/collections", headers: { cookie } });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().collections).toEqual(expect.arrayContaining([expect.objectContaining({ identityId: id, memberCount: 1 })]));
    // FS116: without its own poster the card is drawn from members that have one
    expect(list.json().collections.find((row: { identityId: string }) => row.identityId === id).memberPosterUrls).toEqual([]);
    await new MetadataRepository(dbCtx.handle.db).setField(movieA, "poster", "https://image.tmdb.org/t/p/original/matrix.jpg", { provider: "manual" });
    const mosaic = await app.inject({ method: "GET", url: "/api/v1/collections", headers: { cookie } });
    expect(mosaic.json().collections.find((row: { identityId: string }) => row.identityId === id)).toMatchObject({
      posterUrl: null,
      memberPosterUrls: [`/api/v1/artwork/poster/${movieA}`],
    });

    const replace = await app.inject({
      method: "PUT",
      url: `/api/v1/collections/${id}/members`,
      headers: { cookie },
      payload: {
        members: [{ resourceRef: `movie:${movieB}`, title: "The Matrix Reloaded", year: 2003 }],
        expectedRevision: revision,
      },
    });
    expect(replace.statusCode, replace.body).toBe(200);
    expect(replace.json().collection.members[0].resourceRef).toBe(`movie:${movieB}`);
    revision = replace.json().collection.revision as number;

    const update = await app.inject({ method: "PUT", url: `/api/v1/collections/${id}`, headers: { cookie }, payload: { title: "Matrix films", monitorMode: "future-only", expectedRevision: revision },
    });
    expect(update.statusCode, update.body).toBe(200);
    expect(update.json().collection.title).toBe("Matrix films");
    expect(update.json().collection.monitorMode).toBe("future-only");
    revision = update.json().collection.revision as number;

    const preview = await app.inject({ method: "GET", url: `/api/v1/collections/${id}/acquisition-preview`, headers: { cookie } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().statuses[0].status).toBe("not_monitored");

    const archived = await app.inject({ method: "DELETE", url: `/api/v1/collections/${id}`, headers: { cookie }, payload: { expectedRevision: revision },
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json()).toMatchObject({ deleted: true, recoverable: true });
    expect((await app.inject({ method: "GET", url: `/api/v1/collections/${id}`, headers: { cookie } })).statusCode).toBe(404);
    const archivedDetail = await app.inject({ method: "GET", url: `/api/v1/collections/${id}?includeDeleted=true`, headers: { cookie } });
    expect(archivedDetail.statusCode, archivedDetail.body).toBe(200);
    expect(archivedDetail.json().collection.deletedAt).not.toBeNull();
    revision = archivedDetail.json().collection.revision as number;

    const restored = await app.inject({ method: "POST", url: `/api/v1/collections/${id}/restore`, headers: { cookie }, payload: { expectedRevision: revision },
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().collection.deletedAt).toBeNull();
    revision = restored.json().collection.revision as number;
    const rearchived = await app.inject({ method: "DELETE", url: `/api/v1/collections/${id}`, headers: { cookie }, payload: { expectedRevision: revision } });
    expect(rearchived.statusCode, rearchived.body).toBe(200);
    const rearchivedDetail = await app.inject({ method: "GET", url: `/api/v1/collections/${id}?includeDeleted=true`, headers: { cookie } });
    const undone = await app.inject({ method: "POST", url: `/api/v1/collections/${id}/undo`, headers: { cookie }, payload: { expectedRevision: rearchivedDetail.json().collection.revision },
    });
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json().collection.deletedAt).toBeNull();

    const events = await app.inject({ method: "GET", url: `/api/v1/events?resourceRef=collection:${id}&limit=20`, headers: { cookie } });
    expect(events.statusCode, events.body).toBe(200);
    expect(events.json().events.map((event: { type: string }) => event.type)).toEqual(expect.arrayContaining(["collection.created", "collection.updated", "collection.deleted", "collection.change.undone"]));
    expect(await new MediaCollectionRepository(dbCtx.handle.db).get(id)).not.toBeNull();
  });

  it("queues only a supported provider refresh and rejects unsupported refresh configuration", async () => {
    const manual = await app.inject({ method: "POST", url: "/api/v1/collections", headers: { cookie }, payload: { domain: "series", title: "Manual TV set" } });
    expect(manual.statusCode, manual.body).toBe(201);
    const unsupported = await app.inject({ method: "POST", url: `/api/v1/collections/${manual.json().id}/refresh`, headers: { cookie } });
    expect(unsupported.statusCode).toBe(422);

    const tmdb = await app.inject({ method: "POST", url: "/api/v1/collections", headers: { cookie }, payload: { domain: "movie", title: "Provider set", provider: "tmdb", externalRef: "2344" } });
    expect(tmdb.statusCode, tmdb.body).toBe(201);
    const refresh = await app.inject({ method: "POST", url: `/api/v1/collections/${tmdb.json().id}/refresh`, headers: { cookie } });
    expect(refresh.statusCode, refresh.body).toBe(202);
    expect(refresh.json()).toMatchObject({ queued: true, collectionId: tmdb.json().id });
  });

  it("returns a conflict for a stale collection mutation without overwriting the newer aggregate", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/collections",
      headers: { cookie },
      payload: { domain: "movie", title: "Concurrent edits" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const initialRevision = created.json().collection.revision as number;
    expect(initialRevision).toBe(0);

    const missingPrecondition = await app.inject({
      method: "PUT",
      url: `/api/v1/collections/${id}`,
      headers: { cookie },
      payload: { title: "Must supply the current revision" },
    });
    expect(missingPrecondition.statusCode, missingPrecondition.body).toBe(400);

    const first = await app.inject({
      method: "PUT",
      url: `/api/v1/collections/${id}`,
      headers: { cookie },
      payload: { title: "Saved by the first editor", expectedRevision: initialRevision },
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().collection.revision).toBe(initialRevision + 1);

    const stale = await app.inject({
      method: "PUT",
      url: `/api/v1/collections/${id}`,
      headers: { cookie },
      payload: { title: "Must not overwrite", expectedRevision: initialRevision },
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({ code: "CONFLICT" });

    const current = await app.inject({
      method: "GET",
      url: `/api/v1/collections/${id}`,
      headers: { cookie },
    });
    expect(current.statusCode, current.body).toBe(200);
    expect(current.json().collection).toMatchObject({
      title: "Saved by the first editor",
      revision: initialRevision + 1,
    });
  });

  it("does not enqueue a bare series search and instead uses a durable episode fan-out job", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/collections",
      headers: { cookie },
      payload: {
        domain: "series",
        title: "Office collection",
        monitored: true,
        monitorMode: "all",
        members: [{ resourceRef: `series:${seriesId}`, title: "The Office" }],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const preview = await app.inject({ method: "GET", url: `/api/v1/collections/${id}/acquisition-preview`, headers: { cookie } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().statuses).toEqual([
      expect.objectContaining({ resourceRef: `series:${seriesId}`, status: "would_queue" }),
    ]);

    const acquire = await app.inject({ method: "POST", url: `/api/v1/collections/${id}/acquire`, headers: { cookie } });
    expect(acquire.statusCode, acquire.body).toBe(202);
    expect(acquire.json().queued).toEqual([`series:${seriesId}`]);
    const job = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["type", "resource_ref", "payload"])
      .where("type", "=", "collections.acquire-series")
      .where("resource_ref", "=", `series:${seriesId}`)
      .executeTakeFirst();
    expect(job?.type).toBe("collections.acquire-series");
    expect(JSON.parse(job?.payload ?? "{}" as string)).toMatchObject({ collectionId: id, seriesId });

    const unstructuredSeries = await new SeriesRepository(dbCtx.handle.db).create({ title: "Unstructured anime" });
    const emptySeries = await app.inject({ method: "POST", url: "/api/v1/collections", headers: { cookie }, payload: { domain: "anime", title: "Unstructured anime", monitored: true, members: [{ resourceRef: `series:${unstructuredSeries}`, title: "Unstructured anime" }] } });
    expect(emptySeries.statusCode).toBe(201);
    const emptyPreview = await app.inject({ method: "GET", url: `/api/v1/collections/${emptySeries.json().id}/acquisition-preview`, headers: { cookie } });
    expect(emptyPreview.json().statuses[0].status).toBe("not_supported");
  });
});
