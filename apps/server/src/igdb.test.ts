import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { ProviderCredentialStore } from "@mediarr/metadata";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { IgdbArtworkService, parseIgdbGameInfo } from "./services/igdb.js";

let ctx: TestDbContext;
let gameId: string;
let credentials: ProviderCredentialStore;
const candidate = {
  id: 42,
  name: "Owned Game",
  platforms: [{ id: 6, name: "PC (Microsoft Windows)" }],
  cover: { image_id: "co_fixture" },
  first_release_date: 946684800,
};
const response = (value: unknown, statusCode = 200) =>
  ({ statusCode, json: () => value }) as SafeResponse;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  gameId = await new IdentityRepository(db).create("game");
  const platformId = randomUUID();
  await db
    .insertInto("game_platforms")
    .values({ id: platformId, name: "PC", maker: null })
    .execute();
  await db
    .insertInto("games")
    .values({
      identity_id: gameId,
      title: "Owned Game Distributor Build",
      platform_id: platformId,
      monitored: 0,
    })
    .execute();
  credentials = new ProviderCredentialStore(db, () => undefined);
  await credentials.set("igdb", {
    IGDB_CLIENT_ID: "fixtureid",
    IGDB_CLIENT_SECRET: "fixturesecret",
  });
});
afterEach(async () => {
  await ctx.cleanup();
});
function fixture() {
  const request = vi
    .fn<HttpRequester["request"]>()
    .mockImplementation(async (url) =>
      String(url).includes("oauth2")
        ? response({ access_token: "fixturetoken", expires_in: 3600 })
        : response([candidate])
    );
  return {
    request,
    service: new IgdbArtworkService(ctx.handle.db, credentials, { request }, async () => undefined),
  };
}
it("requires reviewed platform match, refetches provider and persists only artwork/alias provenance", async () => {
  const { service, request } = fixture();
  const before = await ctx.handle.db.selectFrom("games").selectAll().execute();
  const { candidates } = await service.search(gameId, "Owned Game");
  expect(candidates).toHaveLength(1);
  expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  await service.apply(gameId, candidates[0]!.reviewToken);
  expect(request.mock.calls.filter(([url]) => String(url).includes("oauth2"))).toHaveLength(1);
  expect(request.mock.calls.at(-1)?.[1]?.body).toContain("where id = 42");
  expect(request.mock.calls[0]?.[1]?.body).toContain("client_secret=fixturesecret");
  expect(String(request.mock.calls[0]?.[0])).not.toContain("fixturesecret");
  expect(await ctx.handle.db.selectFrom("games").selectAll().execute()).toEqual(before);
  const poster = await ctx.handle.db
    .selectFrom("metadata_fields")
    .selectAll()
    .where("field", "=", "poster")
    .executeTakeFirstOrThrow();
  expect(poster.source_provider).toBe("igdb");
  expect(JSON.parse(poster.value)).toBe(
    "https://images.igdb.com/igdb/image/upload/t_cover_big/co_fixture.jpg"
  );
  await expect(service.apply(gameId, candidates[0]!.reviewToken)).rejects.toThrow("expired");
});
it("blocks stale local evidence, changed remote covers and wrong-platform results", async () => {
  const { service, request } = fixture();
  const initial = await service.search(gameId, "Owned Game");
  await ctx.handle.db
    .updateTable("games")
    .set({ title: "Changed" })
    .where("identity_id", "=", gameId)
    .execute();
  await expect(service.apply(gameId, initial.candidates[0]!.reviewToken)).rejects.toThrow(
    "changed"
  );
  const next = await service.search(gameId, "Changed");
  request.mockResolvedValue(response([{ ...candidate, cover: { image_id: "different" } }]));
  await expect(service.apply(gameId, next.candidates[0]!.reviewToken)).rejects.toThrow(
    "provider match changed"
  );
  request.mockResolvedValue(response([{ ...candidate, platforms: [{ id: 48, name: "PS4" }] }]));
  expect((await service.search(gameId, "Changed")).candidates).toEqual([]);
  expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
});
it("renews an expired token once and refuses manually locked metadata", async () => {
  const { service, request } = fixture();
  request
    .mockResolvedValueOnce(response({ access_token: "expired", expires_in: 3600 }))
    .mockResolvedValueOnce(response({}, 401))
    .mockResolvedValueOnce(response({ access_token: "renewed", expires_in: 3600 }))
    .mockResolvedValueOnce(response([candidate]));
  expect((await service.search(gameId, "Owned Game")).candidates).toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(4);
  await new MetadataRepository(ctx.handle.db).setField(
    gameId,
    "poster",
    "https://example.invalid/manual.jpg",
    { provider: "manual" }
  );
  await expect(service.search(gameId, "Owned Game")).rejects.toThrow("locked");
  expect(request).toHaveBeenCalledTimes(4);
});

it("updates existing unlocked artwork and preserves manual lock rejection without partial alias writes", async () => {
  await new MetadataRepository(ctx.handle.db).setField(
    gameId,
    "poster",
    "https://example.invalid/old.jpg",
    { provider: "fixture" }
  );
  const { service } = fixture();
  const first = await service.search(gameId, "Owned Game");
  await service.apply(gameId, first.candidates[0]!.reviewToken);
  const rows = await ctx.handle.db
    .selectFrom("metadata_fields")
    .selectAll()
    .where("identity_id", "=", gameId)
    .execute();
  expect(rows).toHaveLength(3);
  expect(rows.every((row) => row.source_provider === "igdb")).toBe(true);
  const second = await service.search(gameId, "Owned Game");
  await new MetadataRepository(ctx.handle.db).setField(
    gameId,
    "igdbArtwork",
    { manual: true },
    { provider: "manual" }
  );
  await expect(service.apply(gameId, second.candidates[0]!.reviewToken)).rejects.toThrow("locked");
  expect(
    (
      await ctx.handle.db
        .selectFrom("metadata_fields")
        .selectAll()
        .where("field", "=", "igdbArtwork")
        .executeTakeFirstOrThrow()
    ).locked
  ).toBe(1);
});

it("OM097: keeps description, genres, developers and year from the reviewed match", async () => {
  const { service, request } = fixture();
  const rich = {
    ...candidate,
    summary: "  A fixture adventure.  ",
    genres: [
      { id: 1, name: "Adventure" },
      { id: 2, name: "Puzzle" },
    ],
    involved_companies: [
      { id: 1, developer: true, company: { id: 9, name: "Fixture Studio" } },
      { id: 2, developer: false, company: { id: 10, name: "Fixture Publisher" } },
    ],
  };
  request.mockImplementation(async (url) =>
    String(url).includes("oauth2")
      ? response({ access_token: "fixturetoken", expires_in: 3600 })
      : response([rich])
  );
  const { candidates } = await service.search(gameId, "Owned Game");
  expect(request.mock.calls.at(-1)?.[1]?.body).toContain("summary,genres.name");
  await service.apply(gameId, candidates[0]!.reviewToken);
  const row = await ctx.handle.db
    .selectFrom("metadata_fields")
    .select("value")
    .where("field", "=", "igdbInfo")
    .executeTakeFirstOrThrow();
  expect(parseIgdbGameInfo(row.value)).toEqual({
    summary: "A fixture adventure.",
    genres: ["Adventure", "Puzzle"],
    developers: ["Fixture Studio"],
    year: 2000,
    releaseDate: "2000-01-01T00:00:00.000Z",
    // OM101: a new reviewed match records its franchises (none for this fixture)
    franchises: [],
  });
  expect(parseIgdbGameInfo("{not json")).toBeNull();
  expect(parseIgdbGameInfo(JSON.stringify({ summary: 3 }))).toBeNull();
});

it("supports the registered NGC platform and filters mismatched candidate platforms", async () => {
  await ctx.handle.db.updateTable("game_platforms").set({ name: "NGC" }).execute();
  const { service, request } = fixture();
  request.mockImplementation(async (url) =>
    String(url).includes("oauth2")
      ? response({ access_token: "fixturetoken", expires_in: 3600 })
      : response([{ ...candidate, platforms: [{ id: 21, name: "Nintendo GameCube" }] }])
  );
  expect((await service.search(gameId, "Owned Game")).candidates).toHaveLength(1);
  expect(request.mock.calls.at(-1)?.[1]?.body).toContain("platforms = (21)");
});
