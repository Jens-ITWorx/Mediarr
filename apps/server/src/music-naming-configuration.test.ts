import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { createSqliteDb, migrateToLatest, nowIso, sql } from "@mediarr/database";
import type { TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance, runtime: Runtime, ctx: TestDbContext, temp: string, cookie: string;
beforeAll(async () => {
  temp = await mkdtemp(path.join(tmpdir(), "mediarr-music-naming-"));
  const handle = createSqliteDb(path.join(temp, "fixture.db"));
  await migrateToLatest(handle.db);
  ctx = { handle, cleanup: () => handle.destroy() };
  runtime = createRuntime(ctx.handle.db, { dataDir: temp, pollMs: 25 });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: temp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(temp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  if (
    path.dirname(temp) !== path.resolve(tmpdir()) ||
    !path.basename(temp).startsWith("mediarr-music-naming-")
  )
    throw new Error("Refusing cleanup outside the disposable Music naming fixture");
  await rm(temp, { recursive: true, force: true });
});
const save = (template = "Managed {Album}") =>
  app.inject({
    method: "PUT",
    url: "/api/v1/naming/templates/albumFolder",
    headers: { cookie },
    payload: { template },
  });
const snapshot = async () => ({
  settings: await ctx.handle.db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
  events: await ctx.handle.db.selectFrom("events").selectAll().orderBy("id").execute(),
});
it("saves only configuration and an audit, not media or jobs", async () => {
  const jobs = await ctx.handle.db.selectFrom("jobs").selectAll().execute();
  expect((await save()).statusCode).toBe(200);
  const state = await snapshot();
  expect(state.settings.find((row) => row.key === "naming.albumFolder")?.value).toBe(
    "Managed {Album}"
  );
  const event = state.events.find((row) => row.type === "music.naming.changed");
  expect(event).toBeDefined();
  expect(event!.payload).not.toContain("Managed");
  expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
  expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
});
it.each(["{Unknown}", "Bad\u0000", " ", "x".repeat(1001)])(
  "rejects invalid templates without writes (%s)",
  async (value) => {
    const before = await snapshot();
    expect((await save(value)).statusCode).toBe(400);
    expect(await snapshot()).toEqual(before);
  }
);
it("keeps preview read-only in Observe but denies save", async () => {
  await runtime.mode.setObserve(true);
  try {
    const before = await snapshot();
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "music", key: "albumFolder", template: "{Album} - {Edition}" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().sample.folders).toEqual(["Sample Artist", "Sample Album - Deluxe"]);
    expect((await save()).statusCode).toBe(503);
    expect(await snapshot()).toEqual(before);
  } finally {
    await runtime.mode.setObserve(false);
  }
});
it("previews saved sibling templates without changing configuration or audit", async () => {
  const db = ctx.handle.db;
  await db
    .insertInto("app_settings")
    .values({ key: "naming.artistFolder", value: "Managed {Artist}", updated_at: nowIso() })
    .execute();
  try {
    const before = await snapshot();
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "music", key: "trackFile", template: "{Track:00} {Title}" },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().sample.folders).toEqual([
      "Managed Sample Artist",
      "Managed Sample Album",
    ]);
    expect(preview.json().sample.fileName).toBe("03 Sample Track.flac");
    expect(await snapshot()).toEqual(before);
    await db
      .updateTable("app_settings")
      .set({ value: "{UnknownMusicToken}" })
      .where("key", "=", "naming.artistFolder")
      .execute();
    const invalidBefore = await snapshot();
    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "music", key: "trackFile", template: "{Title}" },
    });
    expect(invalid.statusCode).toBe(409);
    expect(await snapshot()).toEqual(invalidBefore);
  } finally {
    await db.deleteFrom("app_settings").where("key", "=", "naming.artistFolder").execute();
  }
});
it.each([1, 2, 3])("rolls back a disabled actor at mutation grant %s", async (stage) => {
  const before = await snapshot();
  const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
  let calls = 0;
  const stub = vi
    .spyOn(runtime, "authorizeDatabaseMutation")
    .mockImplementation(async (trx, operation) => {
      const grant = await authorize(trx, operation);
      if (operation === "music.naming.save" && ++calls === stage)
        await trx
          .updateTable("users")
          .set({ disabled_at: nowIso() })
          .where("username", "=", "admin")
          .execute();
      return grant;
    });
  try {
    expect((await save("Changed {Album}")).statusCode).toBe(403);
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await ctx.handle.db
          .selectFrom("users")
          .select("disabled_at")
          .where("username", "=", "admin")
          .executeTakeFirstOrThrow()
      ).disabled_at
    ).toBeNull();
  } finally {
    stub.mockRestore();
  }
});
it.each(["actor", "deny-all", "failure"])(
  "rolls back settings and audit after %s drift during audit",
  async (kind) => {
    const before = await snapshot();
    const statement =
      kind === "actor"
        ? "update users set role = 'user' where username = 'admin';"
        : kind === "deny-all"
          ? "insert into app_settings(key,value,updated_at) values('runtime.denyAllSideEffects','1','fixture') on conflict(key) do update set value='1';"
          : "select raise(abort, 'fixture naming audit failure');";
    await sql
      .raw(
        `create trigger naming_audit_drift before insert on events when new.type = 'music.naming.changed' begin ${statement} end`
      )
      .execute(ctx.handle.db);
    try {
      expect((await save("Changed {Album}")).statusCode).toBe(
        kind === "actor" ? 403 : kind === "deny-all" ? 503 : 500
      );
      expect(await snapshot()).toEqual(before);
      expect(
        (
          await ctx.handle.db
            .selectFrom("users")
            .select("role")
            .where("username", "=", "admin")
            .executeTakeFirstOrThrow()
        ).role
      ).toBe("admin");
    } finally {
      await sql`drop trigger naming_audit_drift`.execute(ctx.handle.db);
    }
  }
);
it.each([1, 2, 3])("rolls back Observe enabled after grant %s has been decided", async (stage) => {
  const before = await snapshot();
  const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
  let calls = 0;
  const stub = vi
    .spyOn(runtime, "authorizeDatabaseMutation")
    .mockImplementation(async (trx, operation) => {
      const grant = await authorize(trx, operation);
      if (operation === "music.naming.save" && ++calls === stage)
        await trx
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
          .execute();
      return grant;
    });
  try {
    expect((await save("Changed {Album}")).statusCode).toBe(503);
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
  }
});
it("returns a recoverable conflict while another real SQLite writer holds the database", async () => {
  const second = createSqliteDb(path.join(temp, "fixture.db"));
  const before = await snapshot();
  await sql`pragma busy_timeout=1`.execute(ctx.handle.db);
  try {
    await second.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("users")
        .set({ role: "admin" })
        .where("username", "=", "admin")
        .execute();
      const response = await save("Changed {Album}");
      expect(response.statusCode).toBe(409);
      expect(response.body).not.toContain("SQLITE_BUSY");
      expect(await snapshot()).toEqual(before);
    });
  } finally {
    await sql`pragma busy_timeout=5000`.execute(ctx.handle.db);
    await second.destroy();
  }
});
