import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository } from "@mediarr/domain";
import { ProviderCredentialStore } from "@mediarr/metadata";
import type { HttpRequester } from "@mediarr/networking";
import { IgdbArtworkService, parseIgdbGameInfo } from "./igdb.js";
import { gameScreenshotSources } from "./gameScreenshots.js";

it("records only reviewed IGDB image IDs and suppresses stale, conflicting and malformed identities without a provider GET", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  try {
    const id = await new IdentityRepository(db).create("game"), platform = randomUUID();
    await db.insertInto("game_platforms").values({ id: platform, name: "PC", maker: null }).execute();
    await db.insertInto("games").values({ identity_id: id, title: "Game", platform_id: platform, monitored: 0 }).execute();
    const credentials = new ProviderCredentialStore(db, () => undefined); await credentials.set("igdb", { IGDB_CLIENT_ID: "fixture", IGDB_CLIENT_SECRET: "fixture" });
    let calls = 0;
    const http: HttpRequester = { request: async (url, options) => {
      calls++; const data = String(url).includes("oauth2") ? { access_token: "fixture", expires_in: 3600 } : [{ id: 42, name: "Game", platforms: [{ id: 6, name: "PC" }], cover: { image_id: "cover_fixture" }, screenshots: [{ image_id: "screen_1" }, { image_id: "screen_1" }, { image_id: "screen_2" }] }];
      if (!String(url).includes("oauth2")) expect(options?.body).toContain("screenshots.image_id");
      return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(data)), url: String(url), text: () => JSON.stringify(data), json: () => data };
    } };
    const service = new IgdbArtworkService(db, credentials, http, async () => {});
    const review = await service.search(id, "Game"); await service.apply(id, review.candidates[0]!.reviewToken);
    const before = calls; expect(await gameScreenshotSources(db, id)).toEqual(["screen_1", "screen_2"]); expect(calls).toBe(before);
    await db.updateTable("metadata_fields").set({ stale: 1 }).where("identity_id", "=", id).where("field", "=", "igdbInfo").execute();
    expect(await gameScreenshotSources(db, id)).toEqual([]);
    await db.updateTable("metadata_fields").set({ stale: 0 }).where("identity_id", "=", id).where("field", "=", "igdbInfo").execute();
    await db.updateTable("external_aliases").set({ value: "43" }).where("identity_id", "=", id).execute();
    expect(await gameScreenshotSources(db, id)).toEqual([]);
    expect(parseIgdbGameInfo(JSON.stringify({ summary: null, genres: [], developers: [], year: null, screenshotImageIds: ["../secret"] }))).toBeNull();
    await service.close();
  } finally { await ctx.cleanup(); }
});
