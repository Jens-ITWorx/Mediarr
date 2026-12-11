import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 258/259 — the adult domain is invisible without its explicit permission. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let adminCookie: string, adminId: string, viewerCookie: string, viewerId: string;
const PASSWORD = "correct-horse-battery";

const call = (
  cookie: string,
  method: "GET" | "PUT" | "POST",
  url: string,
  payload?: unknown
) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });
const login = async (username: string, password: string) => {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  return `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adult-gate-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  adminCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  adminId = (await call(adminCookie, "GET", "/auth/session")).json().user.id;
  const created = await call(adminCookie, "POST", "/admin/users", {
    username: "viewer",
    password: PASSWORD,
    role: "user",
    adminPassword: PASSWORD,
  });
  viewerId = created.json().id;
  viewerCookie = await login("viewer", PASSWORD);
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("adult domain gate", () => {
  it("answers 404 to everyone without the permission, administrators included", async () => {
    for (const cookie of [adminCookie, viewerCookie]) {
      expect((await call(cookie, "GET", "/adult/settings")).statusCode).toBe(404);
      expect((await call(cookie, "PUT", "/adult/settings", { enabled: true })).statusCode).toBe(404);
      expect((await call(cookie, "GET", "/adult/anything")).statusCode).toBe(404);
      const session = (await call(cookie, "GET", "/auth/session")).json();
      // the session never names the feature to an unpermitted user
      expect(session.features).toBeUndefined();
      expect(session.user.permissions).toBeUndefined();
      expect(JSON.stringify(session)).not.toMatch(/adult/i);
    }
    // unauthenticated requests are rejected before the domain is considered
    expect((await app.inject({ method: "GET", url: "/api/v1/adult/settings" })).statusCode).toBe(401);
  });

  it("grants with a password-reverified, audited admin action that applies on the next request", async () => {
    expect(
      (
        await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, {
          granted: true,
          adminPassword: "wrong-password-123",
        })
      ).statusCode
    ).toBe(403);
    expect((await call(adminCookie, "GET", "/auth/session")).statusCode).toBe(200);
    // a viewer cannot grant anything
    expect(
      (
        await call(viewerCookie, "PUT", `/admin/users/${viewerId}/adult-access`, {
          granted: true,
          adminPassword: PASSWORD,
        })
      ).statusCode
    ).toBe(403);
    const granted = await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, {
      granted: true,
      adminPassword: PASSWORD,
    });
    expect(granted.statusCode, granted.body).toBe(200);
    const users = (await call(adminCookie, "GET", "/admin/users")).json().users as {
      id: string;
      adultAccess: boolean;
    }[];
    expect(users.find((u) => u.id === adminId)?.adultAccess).toBe(true);
    expect(users.find((u) => u.id === viewerId)?.adultAccess).toBe(false);

    // same session, next request: the permission is visible, the domain is still disabled
    const session = (await call(adminCookie, "GET", "/auth/session")).json();
    expect(session.user.permissions).toEqual(["adult"]);
    expect(session.features).toEqual({ adult: false });
    expect((await call(adminCookie, "GET", "/adult/settings")).json()).toMatchObject({ enabled: false });
    // only the settings surface is reachable while disabled
    expect((await call(adminCookie, "GET", "/adult/anything")).statusCode).toBe(404);
    // still nothing for the viewer
    expect((await call(viewerCookie, "GET", "/adult/settings")).statusCode).toBe(404);
  });

  it("enables only outside deny-all, and a revoke closes the domain at once", async () => {
    await runtime.mode.setObserve(true);
    expect((await call(adminCookie, "PUT", "/adult/settings", { enabled: true })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const enabled = await call(adminCookie, "PUT", "/adult/settings", { enabled: true });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect((await call(adminCookie, "GET", "/auth/session")).json().features).toEqual({ adult: true });
    // a viewer without the permission still learns nothing, even with the domain on
    expect((await call(viewerCookie, "GET", "/adult/settings")).statusCode).toBe(404);
    expect((await call(viewerCookie, "GET", "/auth/session")).json().features).toBeUndefined();

    await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, {
      granted: false,
      adminPassword: PASSWORD,
    });
    expect((await call(adminCookie, "GET", "/adult/settings")).statusCode).toBe(404);
    expect((await call(adminCookie, "GET", "/auth/session")).json().features).toBeUndefined();
  });
});

describe("adult manual library (slice 1)", () => {
  it("adds, lists, monitors and deletes items only inside the privacy scope", async () => {
    await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, {
      granted: true,
      adminPassword: PASSWORD,
    });
    await call(adminCookie, "PUT", "/adult/settings", { enabled: true });
    const studio = await call(adminCookie, "POST", "/adult/studios", { name: "Canary Studio" });
    expect(studio.statusCode, studio.body).toBe(201);
    const studioId = studio.json().identityId as string;
    const performer = await call(adminCookie, "POST", "/adult/performers", {
      name: "Canary Performer",
      aliases: ["CP"],
    });
    const performerId = performer.json().identityId as string;
    const created = await call(adminCookie, "POST", "/adult/items", {
      kind: "scene",
      title: "CANARY-ADULT-7f3a",
      studioIdentityId: studioId,
      releaseDate: "2026-01-15",
      performers: [{ identityId: performerId }],
    });
    expect(created.statusCode, created.body).toBe(201);
    const item = created.json();
    expect(item).toMatchObject({
      kind: "scene",
      resourceRef: `adult-scene:${item.identityId}`,
      studio: { identityId: studioId, name: "Canary Studio" },
      performers: [{ identityId: performerId, name: "Canary Performer" }],
      monitored: true,
      wanted: true,
    });
    expect(
      (await call(adminCookie, "POST", "/adult/items", { kind: "scene", title: "x", releaseDate: "15-01-2026" }))
        .statusCode
    ).toBe(400);

    const list = (await call(adminCookie, "GET", `/adult/items?studio=${studioId}`)).json();
    expect(list.total).toBe(1);
    expect((await call(adminCookie, "GET", `/adult/items?performer=${performerId}&wanted=true`)).json().total).toBe(1);
    expect((await call(adminCookie, "GET", "/adult/studios")).json().studios[0]).toMatchObject({ itemCount: 1 });

    // an unpermitted viewer gets 404 for the item, the lists and every write
    for (const [method, url] of [
      ["GET", `/adult/items/${item.identityId}`],
      ["GET", "/adult/items"],
      ["GET", "/adult/studios"],
      ["PUT", `/adult/items/${item.identityId}/monitored`],
    ] as const)
      expect((await call(viewerCookie, method, url, method === "PUT" ? { monitored: false } : undefined)).statusCode).toBe(404);

    await runtime.mode.setObserve(true);
    expect(
      (await call(adminCookie, "PUT", `/adult/items/${item.identityId}/monitored`, { monitored: false })).statusCode
    ).toBe(503);
    await runtime.mode.setObserve(false);
    const unmonitored = await call(adminCookie, "PUT", `/adult/items/${item.identityId}/monitored`, {
      monitored: false,
    });
    expect(unmonitored.json()).toMatchObject({ monitored: false, wanted: false });

    // disabling the domain hides it again, even for the permitted admin
    await call(adminCookie, "PUT", "/adult/settings", { enabled: false });
    expect((await call(adminCookie, "GET", `/adult/items/${item.identityId}`)).statusCode).toBe(404);
    await call(adminCookie, "PUT", "/adult/settings", { enabled: true });

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/adult/items/${item.identityId}`,
      headers: { cookie: adminCookie },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await call(adminCookie, "GET", `/adult/items/${item.identityId}`)).statusCode).toBe(404);
    expect(
      await dbCtx.handle.db
        .selectFrom("adult_scene_performers")
        .selectAll()
        .where("scene_identity_id", "=", item.identityId)
        .execute()
    ).toEqual([]);
  });
});

describe("adult StashDB settings (slice 4)", () => {
  it("seals the key, never returns it, and refuses searches without one", async () => {
    await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, {
      granted: true,
      adminPassword: PASSWORD,
    });
    await call(adminCookie, "PUT", "/adult/settings", { enabled: true });
    expect((await call(adminCookie, "GET", "/adult/settings")).json().stashdb).toEqual({
      configured: false,
      source: null,
    });
    expect((await call(adminCookie, "GET", "/adult/stashdb/search?type=scene&q=pool")).statusCode).toBe(400);
    const saved = await call(adminCookie, "PUT", "/adult/settings", { stashdbApiKey: "sealed-key-0123456789" });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.body).not.toContain("sealed-key");
    expect(saved.json().stashdb).toEqual({ configured: true, source: "store" });
    // the redacted placeholder keeps the stored key
    await call(adminCookie, "PUT", "/adult/settings", { stashdbApiKey: "••••••••" });
    expect(await runtime.metadataCredentials.resolve("stashdb", "STASHDB_API_KEY")).toBe("sealed-key-0123456789");
    // the StashDB provider is not advertised on the shared metadata provider list
    expect((await call(adminCookie, "GET", "/metadata/providers")).body).not.toMatch(/stashdb/i);
    // a viewer without the permission cannot reach any of it
    expect((await call(viewerCookie, "POST", "/adult/settings/stashdb-test")).statusCode).toBe(404);
    await call(adminCookie, "PUT", "/adult/settings", { stashdbApiKey: "" });
    expect((await call(adminCookie, "GET", "/adult/settings")).json().stashdb.configured).toBe(false);
  });
});

describe("adult follows (slice 5)", () => {
  it("follows a StashDB studio on SQLite without deadlocking, updates the mode and unfollows", async () => {
    await call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, { granted: true, adminPassword: PASSWORD });
    await call(adminCookie, "PUT", "/adult/settings", { enabled: true });
    const { AdultRepository } = await import("@mediarr/adult");
    const studio = await new AdultRepository(dbCtx.handle.db).createStudio({ name: "Follow Studio", stashdbId: "stash-follow-1" });
    const manual = await new AdultRepository(dbCtx.handle.db).createStudio({ name: "Manual Studio" });
    expect((await call(adminCookie, "PUT", `/adult/studios/${manual}/follow`, {})).statusCode).toBe(400);
    const followed = await call(adminCookie, "PUT", `/adult/studios/${studio}/follow`, { includeBackCatalogue: true });
    expect(followed.statusCode, followed.body).toBe(200);
    expect(followed.json()).toMatchObject({ followed: true, mode: "auto_future" });
    const source = await dbCtx.handle.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("identity_ref", "=", studio)
      .executeTakeFirstOrThrow();
    expect(source).toMatchObject({ kind: "adult-studio", provider: "stashdb", locator: "studio:stash-follow-1" });
    expect(source.backfill_state).not.toBeNull();
    const review = await call(adminCookie, "PUT", `/adult/studios/${studio}/follow`, { mode: "review" });
    expect(review.json()).toMatchObject({ mode: "review", sourceId: source.id });
    expect((await call(adminCookie, "GET", `/adult/studios/${studio}/follow`)).json()).toEqual({ followed: true, mode: "review" });
    // the shared monitoring API never lists the follow to a viewer
    expect((await call(viewerCookie, "GET", "/monitor/sources")).body).not.toContain(source.id);
    const unfollow = await app.inject({ method: "DELETE", url: `/api/v1/adult/studios/${studio}/follow`, headers: { cookie: adminCookie } });
    expect(unfollow.json()).toEqual({ followed: false });
  });
});
