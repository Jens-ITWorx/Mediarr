import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
for (const dialect of await testDialects()) describe(`author formats HTTP authority [${dialect.name}]`, () => {
  let context: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>, directory: string, cookie: string, author: string;
  beforeEach(async () => {
    context = await dialect.create(); directory = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-author-formats-"));
    runtime = createRuntime(context.handle.db, { dataDir: directory });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-web") });
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
    const books = new BookRepository(context.handle.db); author = await books.createAuthor({ name: "HTTP author" });
    const work = await books.addWork(author, { title: "HTTP work" }); await new BookMonitoringService(context.handle.db).setTargets(work, [{ format: "epub" }]);
    await runtime.mode.setObserve(false);
  });
  afterEach(async () => {
    await app?.close(); await runtime?.stop(); await context?.cleanup();
    if (directory) { const target = realpathSync(directory); if (path.dirname(target) !== realpathSync(tmpdir()) || !path.basename(target).startsWith("mediarr-author-formats-")) throw new Error("Unsafe fixture cleanup"); rmSync(target, { recursive: true, force: true }); }
  });
  const targetRows = () => context.handle.db.selectFrom("book_format_targets").selectAll().orderBy("id").execute();
  const url = () => `/api/v1/books/authors/${author}/formats`;
  it("validates the real bounded review route and commits one canonical metadata change without jobs", async () => {
    const unauthenticated = await app.inject({ method: "GET", url: `${url()}/review?formats=epub,pdf` }); expect(unauthenticated.statusCode).toBe(401);
    const review = await app.inject({ method: "GET", url: `${url()}/review?formats=epub,pdf`, headers: { cookie } }); expect(review.statusCode, review.body).toBe(200);
    const plan = review.json(); expect(plan.counts.changedWorks).toBe(1);
    const before = await targetRows(), result = await app.inject({ method: "PUT", url: url(), headers: { cookie }, payload: { formats: ["epub", "pdf"], expectedRevision: plan.revision } });
    expect(result.statusCode, result.body).toBe(200); expect(result.json().counts.addedTargets).toBe(1);
    expect((await targetRows()).find(row => row.id === before[0]!.id)).toEqual(before[0]);
    expect(await context.handle.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    const repeated = await app.inject({ method: "PUT", url: url(), headers: { cookie }, payload: { formats: ["epub", "pdf"], expectedRevision: plan.revision } }); expect(repeated.statusCode).toBe(409);
  });
  it("denies operators, Observe, revoked sessions and stale author membership without target writes", async () => {
    const plan = (await app.inject({ method: "GET", url: `${url()}/review?formats=epub,pdf`, headers: { cookie } })).json();
    const body = { formats: ["epub", "pdf"], expectedRevision: plan.revision }, before = await targetRows();
    await createUser(context.handle.db, { username: "operator", password: "correct-horse-battery", role: "operator" });
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "operator", password: "correct-horse-battery" } });
    const operator = `mediarr_session=${login.cookies.find(item => item.name === "mediarr_session")!.value}`;
    expect((await app.inject({ method: "GET", url: `${url()}/review?formats=epub,pdf`, headers: { cookie: operator } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: url(), headers: { cookie: operator }, payload: body })).statusCode).toBe(403);
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "PUT", url: url(), headers: { cookie }, payload: body })).statusCode).not.toBe(200); expect(await targetRows()).toEqual(before);
    await runtime.mode.setObserve(false); await new BookRepository(context.handle.db).addWork(author, { title: "New member" });
    expect((await app.inject({ method: "PUT", url: url(), headers: { cookie }, payload: body })).statusCode).toBe(409); expect(await targetRows()).toEqual(before);
    await context.handle.db.deleteFrom("sessions").execute();
    expect((await app.inject({ method: "PUT", url: url(), headers: { cookie }, payload: body })).statusCode).toBe(401); expect(await targetRows()).toEqual(before);
  });
});
