import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 339/340 — media-server drift rescan repair queues only present library files. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-msdrift-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const create = async (settings: Record<string, unknown>) => {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/integrations",
    headers: { cookie },
    payload: { kind: "jellyfin", name: `JF ${Math.random()}`, settings },
  });
  expect(response.statusCode, response.body).toBe(201);
  return (response.json() as { id: string }).id;
};
const refresh = (id: string, paths: string[]) =>
  app.inject({
    method: "POST",
    url: `/api/v1/integrations/${id}/media-server-drift/refresh`,
    headers: { cookie },
    payload: { paths },
  });

it("queues a rescan for present library files only, and never for a mapped server", async () => {
  const db = dbCtx.handle.db;
  const file = await new FileAssetRepository(db).upsertByPath({
    path: "/media/Films/A/a.mkv",
    sizeBytes: 1,
    mtime: nowIso(),
  });
  const plain = await create({ url: "http://127.0.0.1:1", apiKey: "jf-test-key" });
  expect((await refresh(plain, ["/media/Films/A/gone.mkv"])).statusCode).toBe(409);
  const queued = await refresh(plain, [file.path, file.path]);
  expect(queued.statusCode, queued.body).toBe(202);
  expect(queued.json()).toEqual({ queued: 1 });
  const rows = await db
    .selectFrom("outbox")
    .select(["kind", "payload"])
    .where("kind", "=", "mediaserver.refresh")
    .execute();
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]!.payload)).toEqual({ integrationId: plain, paths: [file.path] });

  const mapped = await create({
    url: "http://127.0.0.1:1",
    apiKey: "jf-test-key",
    pathMappings: [{ mediarrPath: "/media/Films", serverPath: "/data/movies" }],
  });
  expect((await refresh(mapped, [file.path])).statusCode).toBe(400);

  await runtime.mode.setObserve(true);
  expect([403, 503]).toContain((await refresh(plain, [file.path])).statusCode);
  await runtime.mode.setObserve(false);
});
