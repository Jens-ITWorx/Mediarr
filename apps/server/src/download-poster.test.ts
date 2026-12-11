import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { posterIdentityForRef, posterUrlsForRefs } from "./routes/artwork.js";

/** VI008: a transfer row carries its title's poster when the title has one. */
let dbCtx: TestDbContext;

beforeAll(async () => {
  dbCtx = await createSqliteTestDb();
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values({ id: "movie-with-art", kind: "movie", created_at: nowIso(), updated_at: nowIso() })
    .execute();
  await dbCtx.handle.db
    .insertInto("metadata_fields")
    .values({
      identity_id: "movie-with-art",
      field: "poster",
      value: JSON.stringify("https://image.tmdb.org/t/p/w500/synthetic.jpg"),
      source_provider: "tmdb",
      source_id: null,
      fetched_at: nowIso(),
      confidence: 0.9,
      locked: 0,
      locked_at: null,
      stale: 0,
    })
    .execute();
});
afterAll(async () => {
  await dbCtx?.cleanup();
});

describe("posterIdentityForRef", () => {
  it("maps title and season references to the identity that owns the poster", () => {
    expect(posterIdentityForRef("movie:abc")).toBe("abc");
    expect(posterIdentityForRef("series:s1")).toBe("s1");
    expect(posterIdentityForRef("season:s1:2")).toBe("s1");
    expect(posterIdentityForRef("audiobook-edition:e1")).toBe("e1");
  });

  it("has no poster for episodes, empty or malformed references", () => {
    expect(posterIdentityForRef("episode:e1")).toBeNull();
    expect(posterIdentityForRef(null)).toBeNull();
    expect(posterIdentityForRef("")).toBeNull();
    expect(posterIdentityForRef("no-colon")).toBeNull();
  });
});

describe("posterUrlsForRefs", () => {
  it("returns the artwork proxy path only for titles with stored artwork", async () => {
    const urls = await posterUrlsForRefs(dbCtx.handle.db, ["movie:movie-with-art", "movie:no-art", null, "episode:x"]);
    expect(urls.get("movie:movie-with-art")).toBe("/api/v1/artwork/poster/movie-with-art");
    expect(urls.has("movie:no-art")).toBe(false);
    expect(urls.size).toBe(1);
  });
});
