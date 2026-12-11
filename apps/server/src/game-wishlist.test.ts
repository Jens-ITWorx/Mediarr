import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository } from "@mediarr/domain";
import { ProviderCredentialStore } from "@mediarr/metadata";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { loadConfig } from "@mediarr/config";
import { IgdbArtworkService, parseIgdbGameInfo } from "./services/igdb.js";
import { createRuntime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import { createUser } from "./services/users.js";

let ctx: TestDbContext;
let service: IgdbArtworkService;
let candidate: {
  id: number;
  name: string;
  platforms: { id: number; name: string }[];
  first_release_date: number;
};
let request: ReturnType<typeof vi.fn<HttpRequester["request"]>>;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  await ctx.handle.db
    .insertInto("game_platforms")
    .values({ id: "pc", name: "PC", maker: null })
    .execute();
  const credentials = new ProviderCredentialStore(ctx.handle.db, () => undefined);
  await credentials.set("igdb", {
    IGDB_CLIENT_ID: "fixtureid",
    IGDB_CLIENT_SECRET: "fixturesecret",
  });
  candidate = {
    id: 12,
    name: "Future Game",
    platforms: [{ id: 6, name: "PC" }],
    first_release_date: 1893456000,
  };
  request = vi.fn<HttpRequester["request"]>().mockImplementation(
    async (url) =>
      ({
        statusCode: 200,
        json: () =>
          String(url).includes("oauth2")
            ? { access_token: "fixturetoken", expires_in: 3600 }
            : [candidate],
      }) as SafeResponse
  );
  service = new IgdbArtworkService(ctx.handle.db, credentials, { request }, async () => undefined);
});
afterEach(async () => {
  await service.close();
  await ctx.cleanup();
});
const review = async () =>
  (await service.searchWishlist("pc", "Future Game")).candidates[0]!.reviewToken;

it("starts a wishlist on an empty installation without creating platforms during search and reuses the reviewed platform", async () => {
  await ctx.handle.db.deleteFrom("game_platforms").execute();
  const catalog = await service.wishlistPlatforms();
  const pc = catalog.platforms.find(platform => platform.name === "PC")!;
  expect(pc).toEqual({ id: "igdb-platform:PC", name: "PC", registered: false });
  const token = (await service.searchWishlist(pc.id, "Future Game")).candidates[0]!.reviewToken;
  expect(await ctx.handle.db.selectFrom("game_platforms").selectAll().execute()).toEqual([]);
  const first = await service.addWishlist(token);
  const registered = (await service.wishlistPlatforms()).platforms.find(platform => platform.name === "PC")!;
  expect(registered.registered).toBe(true);
  expect(registered.id).not.toBe(pc.id);
  expect((await ctx.handle.db.selectFrom("games").selectAll().where("identity_id", "=", first).executeTakeFirstOrThrow()).platform_id).toBe(registered.id);
  candidate = { ...candidate, id: candidate.id + 1, name: "Another Game" };
  const next = (await service.searchWishlist(pc.id, "Another Game")).candidates[0]!.reviewToken;
  await service.addWishlist(next);
  expect(await ctx.handle.db.selectFrom("game_platforms").selectAll().execute()).toHaveLength(1);
});

it("reviews a coverless future game then records only its canonical fileless wishlist and release date", async () => {
  const token = await review();
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([]);
  const id = await service.addWishlist(token);
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([
    { identity_id: id, platform_id: "pc", title: candidate.name, monitored: 1 },
  ]);
  const alias = await ctx.handle.db
    .selectFrom("external_aliases")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(alias).toMatchObject({
    identity_id: id,
    provider: "igdb",
    namespace: "game",
    value: "12",
  });
  const info = await ctx.handle.db
    .selectFrom("metadata_fields")
    .select("value")
    .where("field", "=", "igdbInfo")
    .executeTakeFirstOrThrow();
  expect(parseIgdbGameInfo(info.value)?.releaseDate).toBe("2030-01-01T00:00:00.000Z");
  for (const table of ["game_editions", "file_assets", "jobs"] as const)
    expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  await expect(service.addWishlist(token)).rejects.toThrow("expired");
});

it("refuses provider/platform drift and expired reviews without leaving partial identities", async () => {
  const token = await review();
  candidate = { ...candidate, name: "Changed" };
  await expect(service.addWishlist(token)).rejects.toThrow("changed");
  const next = await review();
  await ctx.handle.db
    .updateTable("game_platforms")
    .set({ name: "PS5" })
    .where("id", "=", "pc")
    .execute();
  await expect(service.addWishlist(next)).rejects.toThrow("platform changed");
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([]);
  service.clear();
  await expect(service.addWishlist(next)).rejects.toThrow("expired");
});

it("refuses canonical aliases already held by owned or ambiguous identities, preserving monitoring", async () => {
  const identity = new IdentityRepository(ctx.handle.db);
  const id = await identity.create("game");
  await ctx.handle.db
    .insertInto("games")
    .values({ identity_id: id, title: "Owned", platform_id: "pc", monitored: 0 })
    .execute();
  await identity.setExternalAlias(id, { provider: "igdb", namespace: "game", value: "12" });
  await expect(service.addWishlist(await review())).rejects.toThrow("already linked");
  const other = await identity.create("game");
  await identity.setExternalAlias(other, { provider: "igdb", namespace: "game", value: "12" });
  await expect(service.addWishlist(await review())).rejects.toThrow("already linked");
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual([
    { identity_id: id, title: "Owned", platform_id: "pc", monitored: 0 },
  ]);
});

it("requires an actual matching supported platform and bounds search before network access", async () => {
  await expect(service.searchWishlist("missing", "x")).rejects.toThrow("platform");
  await expect(service.searchWishlist("pc", " ")).rejects.toThrow("title");
  expect(request).not.toHaveBeenCalled();
  candidate = { ...candidate, platforms: [{ id: 167, name: "PS5" }] };
  expect((await service.searchWishlist("pc", 'Title"; limit 999;')).candidates).toEqual([]);
  expect(request.mock.calls.at(-1)?.[1]?.body).toContain('search "Title\\"; limit 999;";');
});

it("exposes the separate wishlist and admin monitor control with Observe and authentication fences", async () => {
  const id = await service.addWishlist(await review());
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-wishlist-"));
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const call = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
      app.inject({
        method,
        url: `/api/v1${url}`,
        headers: { cookie },
        ...(payload === undefined ? {} : { payload }),
      });
    expect((await app.inject({ method: "GET", url: "/api/v1/games/wishlist" })).statusCode).toBe(
      401
    );
    const list = await call("GET", "/games/wishlist?limit=1");
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toMatchObject({
      games: [
        { id, title: "Future Game", monitored: true, releaseDate: "2030-01-01T00:00:00.000Z" },
      ],
      acquisitionSupported: false,
      hasMore: false,
    });
    await runtime.mode.setObserve(false);
    expect((await call("PUT", `/games/${id}/monitor`, { monitored: false })).statusCode).toBe(200);
    expect((await call("GET", "/games/wishlist")).json().games[0].monitored).toBe(false);
    await runtime.mode.setObserve(true);
    expect((await call("PUT", `/games/${id}/monitor`, { monitored: true })).statusCode).toBe(503);
    expect(
      (
        await call("POST", "/games/wishlist", {
          reviewToken: "00000000-0000-4000-8000-000000000001",
        })
      ).statusCode
    ).toBe(503);
    await runtime.mode.setObserve(false);
    await createUser(ctx.handle.db, {
      username: "viewer",
      password: "correct-horse-viewer",
      role: "user",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/games/wishlist/search",
          headers: { cookie: viewer },
          payload: { platformId: "pc", query: "Future" },
        })
      ).statusCode
    ).toBe(403);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
