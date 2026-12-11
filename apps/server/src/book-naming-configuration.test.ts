import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { NamingEngine } from "@mediarr/naming";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance, runtime: Runtime, ctx: TestDbContext, directory: string, cookie: string;
beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "mediarr-book-naming-"));
  ctx = await createSqliteTestDb();
  runtime = createRuntime(ctx.handle.db, { dataDir: directory });
  app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(directory, "no-web"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  if (
    path.dirname(directory) !== path.resolve(tmpdir()) ||
    !path.basename(directory).startsWith("mediarr-book-naming-")
  )
    throw new Error("Refusing cleanup outside the disposable Book naming fixture");
  await rm(directory, { recursive: true, force: true });
});
const save = (key: string, template: string) =>
  app.inject({
    method: "PUT",
    url: `/api/v1/naming/templates/${key}`,
    headers: { cookie },
    payload: { template },
  });
const preview = (key: string, template: string, domain = "book") =>
  app.inject({
    method: "POST",
    url: "/api/v1/naming/preview",
    headers: { cookie },
    payload: { domain, key, template },
  });
const snapshot = async () => ({
  settings: await ctx.handle.db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
  events: await ctx.handle.db.selectFrom("events").selectAll().orderBy("id").execute(),
  users: await ctx.handle.db.selectFrom("users").selectAll().orderBy("id").execute(),
  sessions: await ctx.handle.db.selectFrom("sessions").selectAll().orderBy("token_hash").execute(),
  jobs: await ctx.handle.db.selectFrom("jobs").selectAll().orderBy("id").execute(),
  files: await ctx.handle.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
});

it("saves Book naming configuration with audit but no media, identity or job effects", async () => {
  const before = await snapshot();
  const identities = await ctx.handle.db.selectFrom("media_identities").selectAll().execute();
  expect((await save("authorFolder", "Managed {Author}")).statusCode).toBe(200);
  expect((await save("bookFile", "{Title} - {Language}")).statusCode).toBe(200);
  const after = await snapshot();
  expect(after.settings.find((row) => row.key === "naming.authorFolder")?.value).toBe(
    "Managed {Author}"
  );
  expect(after.settings.find((row) => row.key === "naming.bookFile")?.value).toBe(
    "{Title} - {Language}"
  );
  const audits = after.events.filter((row) => row.type === "books.naming.changed");
  expect(audits).toHaveLength(2);
  expect(audits.every((row) => !row.payload.includes("Managed"))).toBe(true);
  expect(after.files).toEqual(before.files);
  expect(after.jobs).toEqual(before.jobs);
  expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual(
    identities
  );
});

it("previews the proposed key together with the stored sibling using the import engine", async () => {
  const before = await snapshot();
  const response = await preview("bookFile", "{Series} {SeriesPosition:00} - {Title}");
  expect(response.statusCode, response.body).toBe(200);
  const expected = new NamingEngine({
    templates: {
      authorFolder: "Managed {Author}",
      bookFile: "{Series} {SeriesPosition:00} - {Title}",
    },
  }).book({
    author: "Sample Author",
    title: "Sample Book",
    series: "Sample Series",
    seriesPosition: 2,
    edition: "First Edition",
    language: "en",
    extension: ".epub",
  });
  expect(response.json().sample).toEqual({
    folders: expected.folders,
    fileName: expected.fileName,
    path: expected.fullPath("/"),
  });
  expect(await snapshot()).toEqual(before);
});

it.each(["{Artist}", "{Season}", " ", "Bad\u0000", "x".repeat(1001)])(
  "refuses invalid stored-template proposals without writes: %s",
  async (template) => {
    const before = await snapshot();
    expect((await save("bookFile", template)).statusCode).toBe(400);
    expect(await snapshot()).toEqual(before);
  }
);

it("rejects preview keys belonging to a different naming domain", async () => {
  const before = await snapshot();
  expect((await preview("albumFolder", "{Title}")).statusCode).toBe(400);
  expect((await preview("authorFolder", "{Author}", "music")).statusCode).toBe(400);
  expect(await snapshot()).toEqual(before);
});

it("keeps Book preview read-only in Observe while denying saves", async () => {
  await runtime.mode.setObserve(true);
  try {
    const before = await snapshot();
    expect((await preview("authorFolder", "{Author}")).statusCode).toBe(200);
    expect((await save("authorFolder", "Changed {Author}")).statusCode).toBe(503);
    expect(await snapshot()).toEqual(before);
  } finally {
    await runtime.mode.setObserve(false);
  }
});

it.each(["role", "session", "observe", "audit"] as const)(
  "rolls back both the setting and audit on late %s failure",
  async (kind) => {
    const before = await snapshot();
    const statement =
      kind === "role"
        ? "update users set role='user' where username='admin';"
        : kind === "session"
          ? "delete from sessions;"
          : kind === "observe"
            ? "update app_settings set value='1' where key='runtime.denyAllSideEffects';"
            : "select raise(abort,'synthetic Book naming audit failure');";
    await sql
      .raw(
        `create trigger book_naming_late before insert on events when new.type='books.naming.changed' begin ${statement} end`
      )
      .execute(ctx.handle.db);
    try {
      const response = await save("bookFile", "Changed {Title}");
      expect(response.statusCode, response.body).toBe(
        kind === "audit" ? 500 : kind === "observe" ? 503 : 403
      );
      expect(await snapshot()).toEqual(before);
    } finally {
      await sql`drop trigger book_naming_late`.execute(ctx.handle.db);
    }
  }
);

it("rechecks a revoked session after the final runtime grant returns", async () => {
  const before = await snapshot();
  const authorize = runtime.authorizeDatabaseMutation;
  let calls = 0;
  const stub = vi
    .spyOn(runtime, "authorizeDatabaseMutation")
    .mockImplementation(async (trx, operation) => {
      const grant = await authorize(trx, operation);
      if (operation === "books.naming.save" && ++calls === 3)
        await trx.deleteFrom("sessions").execute();
      return grant;
    });
  try {
    const response = await save("bookFile", "Changed {Title}");
    expect(calls).toBe(3);
    expect(response.statusCode, response.body).toBe(403);
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
  }
});
