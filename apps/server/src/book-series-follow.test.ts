import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { buildApp } from "./app.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let context: TestDbContext;
let runtime: Runtime;
let dir: string;
let cookie: string;
let authorId: string;
let workId: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-series-follow-"));
  context = await createSqliteTestDb();
  const db = context.handle.db;
  runtime = createRuntime(db, { dataDir: dir });
  await ensureDefaultPolicies(db);
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
    .execute();
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: context.handle,
    runtime,
    webDistDir: path.join(dir, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "synthetic-book-follow" },
  });
  cookie = `mediarr_session=${setup.cookies.find((value) => value.name === "mediarr_session")!.value}`;
  const books = new BookRepository(db);
  authorId = await books.createAuthor({ name: "Series Follow Author" });
  workId = await books.addWork(authorId, { title: "Series Follow Work" });
});

beforeEach(async () => {
  const db = context.handle.db;
  await db.deleteFrom("book_format_targets").where("work_identity_id", "=", workId).execute();
  await db.updateTable("works").set({ monitored: 1 }).where("identity_id", "=", workId).execute();
  await db
    .updateTable("authors")
    .set({ monitored: 1 })
    .where("identity_id", "=", authorId)
    .execute();
  await db
    .updateTable("app_settings")
    .set({ value: "0" })
    .where("key", "=", "runtime.denyAllSideEffects")
    .execute();
  await db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await context.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

async function targets() {
  return new BookMonitoringService(context.handle.db).targetsFor(workId);
}
async function seedTargets() {
  const db = context.handle.db;
  const profiles = await db.selectFrom("quality_profiles").select("id").execute();
  const ebook = await new BookRepository(db).addEdition(workId, {
    kind: "ebook",
    editionName: "Pinned edition",
  });
  const seeded = await new BookMonitoringService(db).setTargets(workId, [
    {
      format: "epub",
      requirement: "required",
      editionId: ebook,
      qualityProfileId: profiles[0]!.id,
      monitored: true,
    },
    { format: "pdf", requirement: "optional", qualityProfileId: profiles[0]!.id, monitored: false },
  ]);
  return seeded;
}
function body(snapshot: Awaited<ReturnType<typeof targets>>, follow: boolean) {
  return {
    expectedWorkMonitored: true,
    expectedAuthorId: authorId,
    expectedAuthorMonitored: true,
    expectedTargets: snapshot.map(
      ({ id, format, editionId, qualityProfileId, requirement, monitored }) => ({
        id,
        format,
        editionId,
        qualityProfileId,
        requirement,
        monitored,
      })
    ),
    follow,
  };
}
function post(input: unknown, key?: string, session = cookie) {
  return app.inject({
    method: "POST",
    url: `/api/v1/books/works/${workId}/series-follow`,
    headers: { cookie: session, ...(key ? { "idempotency-key": key } : {}) },
    payload: input as object,
  });
}

describe("POST /books/works/:id/series-follow", () => {
  it("atomically toggles Work and required formats while preserving optional, Edition and profile intent", async () => {
    const db = context.handle.db;
    const initial = await seedTargets();
    const request = body(initial, false);
    const response = await post(request);
    expect(response.statusCode, response.body).toBe(200);
    expect(
      (
        await db
          .selectFrom("works")
          .select("monitored")
          .where("identity_id", "=", workId)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    const saved = await targets();
    expect(saved.find((item) => item.requirement === "required")?.monitored).toBe(false);
    expect(saved.find((item) => item.requirement === "optional")).toMatchObject({
      monitored: false,
      editionId: null,
      qualityProfileId: initial.find((item) => item.requirement === "optional")!.qualityProfileId,
    });
    expect(saved.find((item) => item.requirement === "required")).toMatchObject({
      editionId: initial.find((item) => item.requirement === "required")!.editionId,
      qualityProfileId: initial.find((item) => item.requirement === "required")!.qualityProfileId,
    });
    expect((await post(request)).statusCode).toBe(409);
  });

  it("keeps a paused Author paused when following a Work", async () => {
    const db = context.handle.db;
    const initial = await seedTargets();
    await db
      .updateTable("authors")
      .set({ monitored: 0 })
      .where("identity_id", "=", authorId)
      .execute();
    const request = body(initial, true);
    request.expectedAuthorMonitored = false;
    const response = await post(request);
    expect(response.statusCode, response.body).toBe(200);
    expect(
      (
        await db
          .selectFrom("authors")
          .select("monitored")
          .where("identity_id", "=", authorId)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    expect(
      (
        await db
          .selectFrom("works")
          .select("monitored")
          .where("identity_id", "=", workId)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(1);
  });

  it("rolls back the Work transition when format compare-and-swap is stale", async () => {
    const db = context.handle.db;
    const initial = await seedTargets();
    const stale = body(initial, false);
    const changed = await new BookMonitoringService(db).setTargets(
      workId,
      initial.map((target) => ({
        format: target.format,
        requirement: target.requirement,
        editionId: target.editionId,
        qualityProfileId: target.qualityProfileId,
        monitored: target.monitored,
      })),
      initial.map((target) => ({
        id: target.id,
        format: target.format,
        editionId: target.editionId,
        qualityProfileId: target.qualityProfileId,
        requirement: target.requirement,
        monitored: target.monitored,
      }))
    );
    await db
      .updateTable("book_format_targets")
      .set({ monitored: 0 })
      .where("id", "=", changed.find((item) => item.requirement === "required")!.id)
      .execute();
    const response = await post(stale);
    expect(response.statusCode, response.body).toBe(409);
    expect(
      (
        await db
          .selectFrom("works")
          .select("monitored")
          .where("identity_id", "=", workId)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(1);
    expect((await targets()).find((item) => item.requirement === "required")?.monitored).toBe(
      false
    );
  });

  it("replays an acknowledged lost response once without applying a second transition", async () => {
    await seedTargets();
    const request = body(await targets(), false),
      key = "book-series-follow-replay-0001";
    const first = await post(request, key);
    const replay = await post(request, key);
    expect(first.statusCode, first.body).toBe(200);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.headers["x-mediarr-request-state"]).toBe("replayed");
    expect(replay.json()).toEqual(first.json());
  });

  it("denies current non-admin role and Observe mode", async () => {
    const db = context.handle.db;
    const initial = await seedTargets(),
      request = body(initial, false);
    await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
    expect((await post(request)).statusCode).toBe(403);
    await db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
    await db
      .updateTable("app_settings")
      .set({ value: "1" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    expect((await post(request)).statusCode).toBe(503);
    await db
      .updateTable("app_settings")
      .set({ value: "0" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
  });
});
