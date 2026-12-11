import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { identifierQuery, lookupLibraryResources, LIBRARY_RESOURCE_DOMAINS } from "./libraryResources.js";

/** OM125 — the library search opens an item from its ISBN, ASIN, MusicBrainz id or IGDB id. */
describe("identifierQuery", () => {
  it("recognises identifiers and leaves titles alone", () => {
    expect(identifierQuery("978-0-306-40615-7")).toEqual({ kind: "isbn", values: ["9780306406157", "0306406152"], provider: null });
    expect(identifierQuery("ISBN: 0306406152")?.values).toEqual(["9780306406157", "0306406152"]);
    expect(identifierQuery("B07XJ8C8F5")).toEqual({ kind: "asin", values: ["B07XJ8C8F5"], provider: null });
    expect(identifierQuery("5B11F4CE-A62D-471E-81FC-A69A8278C7DA")).toEqual({ kind: "mbid", values: ["5b11f4ce-a62d-471e-81fc-a69a8278c7da"], provider: "musicbrainz" });
    expect(identifierQuery("igdb: 1942")).toEqual({ kind: "igdb", values: ["1942"], provider: "igdb" });
    for (const q of ["1984", "Dune", "9780306406158", "1942"]) expect(identifierQuery(q)).toBeNull();
  });
});

let ctx: TestDbContext;
let db: Db;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => {
  await ctx.cleanup();
});

async function identity(id: string, kind: "author" | "work" | "artist" | "album") {
  await db.insertInto("media_identities").values({ id, kind, created_at: nowIso(), updated_at: nowIso() }).execute();
}

it("finds a work by an edition ISBN and an album by its artist's MusicBrainz id", async () => {
  await identity("author-1", "author");
  await identity("work-1", "work");
  await db.insertInto("authors").values({ identity_id: "author-1", name: "Frank Herbert", sort_name: "herbert", monitored: 1, added_at: nowIso() }).execute();
  await db.insertInto("works").values({ identity_id: "work-1", author_identity_id: "author-1", title: "Dune", series_name: null, series_position: null, first_published_year: 1965, monitored: 1 }).execute();
  await db.insertInto("book_editions").values({ id: "ed-1", work_identity_id: "work-1", isbn: "0306406152", language: null, edition_name: null, kind: "ebook", narrator: null, monitored: 1 }).execute();
  await identity("artist-1", "artist");
  await identity("album-1", "album");
  await db.insertInto("artists").values({ identity_id: "artist-1", name: "Portishead", sort_name: "portishead", monitored: 1, added_at: nowIso(), updated_at: nowIso() }).execute();
  await db.insertInto("album_groups").values({ identity_id: "album-1", artist_identity_id: "artist-1", title: "Dummy", release_year: 1994, first_release_date: null, album_type: "album", monitored: 1 }).execute();
  await db
    .insertInto("external_aliases")
    .values({ id: "alias-1", identity_id: "artist-1", provider: "musicbrainz", namespace: "artist", value: "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11", confidence: 1, verified_at: null, created_at: nowIso() })
    .execute();
  const book = await lookupLibraryResources(db, { q: "978-0-306-40615-7", limit: 12, domains: LIBRARY_RESOURCE_DOMAINS });
  expect(book.map((item) => [item.domain, item.id, item.to])).toEqual([["book", "work-1", "/books/work-1"]]);
  const album = await lookupLibraryResources(db, { q: "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11", limit: 12, domains: LIBRARY_RESOURCE_DOMAINS });
  expect(album.map((item) => [item.domain, item.title])).toEqual([["album", "Dummy"]]);
  expect(await lookupLibraryResources(db, { q: "B07XJ8C8F5", limit: 12, domains: LIBRARY_RESOURCE_DOMAINS })).toEqual([]);
});
