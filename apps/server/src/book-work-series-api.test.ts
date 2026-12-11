import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

let ctx: TestDbContext, dir: string, runtime: ReturnType<typeof createRuntime>;
let app: Awaited<ReturnType<typeof buildApp>>, cookie: string, work: string, endpoint: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-book-series-api-"));
  runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  app = await buildApp({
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
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  const books = new BookRepository(ctx.handle.db);
  const author = await books.createAuthor({ name: "Series Author" });
  work = await books.addWork(author, {
    title: "Series Work",
    seriesName: "Original",
    seriesPosition: 1,
  });
  await books.addEdition(work, { kind: "ebook", isbn: "9780306406157", language: "en" });
  endpoint = `/api/v1/books/works/${work}/series-metadata`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  if (
    path.dirname(dir) !== path.resolve(tmpdir()) ||
    !path.basename(dir).startsWith("mediarr-book-series-api-")
  )
    throw new Error("Unsafe series API fixture cleanup");
  await rm(dir, { recursive: true, force: true });
});
const get = () => app.inject({ method: "GET", url: endpoint, headers: { cookie } });
const put = (expectedRevision: string, changes: unknown) =>
  app.inject({
    method: "PUT",
    url: endpoint,
    headers: { cookie },
    payload: { expectedRevision, changes },
  });
const proof = async () => ({
  work: await ctx.handle.db.selectFrom("works").selectAll().execute(),
  fields: await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute(),
  editions: await ctx.handle.db.selectFrom("book_editions").selectAll().execute(),
  plans: await ctx.handle.db.selectFrom("import_plans").selectAll().execute(),
  jobs: await ctx.handle.db.selectFrom("jobs").selectAll().execute(),
});

it("reviews and saves the exact pair, clears it explicitly and rejects stale or incomplete writes", async () => {
  const read = await get();
  expect(read.statusCode, read.body).toBe(200);
  const initial = read.json();
  expect(initial).toMatchObject({
    workIdentityId: work,
    seriesName: "Original",
    seriesPosition: 1,
  });
  const saved = await put(initial.revision, { seriesName: "  Exact Series  ", seriesPosition: 0 });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toMatchObject({
    seriesName: "  Exact Series  ",
    seriesPosition: 0,
    field: { sourceProvider: "manual", locked: true },
  });
  expect((await put(initial.revision, { seriesName: null, seriesPosition: null })).statusCode).toBe(
    409
  );
  expect((await put(saved.json().revision, { seriesName: "Only half" })).statusCode).toBe(400);
  expect(
    (await put(saved.json().revision, { seriesName: null, seriesPosition: 2 })).statusCode
  ).toBe(400);
  const clear = await put(saved.json().revision, { seriesName: null, seriesPosition: null });
  expect(clear.statusCode, clear.body).toBe(200);
  expect(clear.json()).toMatchObject({
    seriesName: null,
    seriesPosition: null,
    field: { value: { seriesName: null, seriesPosition: null }, locked: true },
  });
  const detail = await app.inject({
    method: "GET",
    url: `/api/v1/books/works/${work}`,
    headers: { cookie },
  });
  expect(detail.json()).toMatchObject({ work: { seriesName: null, seriesPosition: null } });
  expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
});

it("denies Observe and a signed session disabled during the final grant without partial changes", async () => {
  const read = await get();
  expect(read.statusCode, read.body).toBe(200);
  const revision = read.json().revision;
  await ctx.handle.db
    .insertInto("app_settings")
    .values({
      key: "runtime.denyAllSideEffects",
      value: "1",
      updated_at: nowIso(),
    })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
    .execute();
  const before = await proof();
  // The shared HTTP deny-all gate responds before the transaction-bound writer is entered.
  expect((await put(revision, { seriesName: "Denied", seriesPosition: 2 })).statusCode).toBe(503);
  expect(await proof()).toEqual(before);
  await ctx.handle.db
    .updateTable("app_settings")
    .set({ value: "0" })
    .where("key", "=", "runtime.denyAllSideEffects")
    .execute();
  let calls = 0;
  const authorize = runtime.authorizeDatabaseMutation;
  vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
    const grant = await authorize(trx, op);
    if (op === "books.work.series.edit" && ++calls === 2)
      await trx
        .updateTable("users")
        .set({ disabled_at: nowIso() })
        .where("username", "=", "admin")
        .execute();
    return grant;
  });
  const activeBefore = await proof();
  expect((await put(revision, { seriesName: "Denied late", seriesPosition: 2 })).statusCode).toBe(
    403
  );
  expect(calls).toBe(2);
  expect(await proof()).toEqual(activeBefore);
  expect(
    (
      await ctx.handle.db
        .selectFrom("users")
        .select("disabled_at")
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow()
    ).disabled_at
  ).toBeNull();
});
