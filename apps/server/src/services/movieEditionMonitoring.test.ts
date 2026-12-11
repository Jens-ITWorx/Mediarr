import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { movieEditionMonitoring } from "./movieEditionMonitoring.js";

/** FS035 — the followed state per edition reads monitored representations and fails closed. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function slot(editionId: string, key: string, monitored: 0 | 1) {
  await ctx.handle.db
    .insertInto("movie_representations")
    .values({
      id: `${editionId}:${key}`,
      edition_id: editionId,
      slot_key: key,
      quality_profile_id: null,
      root_folder_id: null,
      monitored,
      status: "wanted",
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
}

it("reports followed, not followed and unknown editions", async () => {
  const movies = new MovieRepository(ctx.handle.db);
  const id = await movies.create({ title: "Blade Runner", year: 1982 });
  const theatrical = (await movies.get(id))!.editions[0]!.id;
  const finalCut = await movies.addEdition(id, "Final Cut");
  const directors = await movies.addEdition(id, "Director's Cut");
  await slot(theatrical, "default", 0);
  await slot(theatrical, "uhd", 1);
  await slot(finalCut, "default", 0);
  const result = await movieEditionMonitoring(ctx.handle.db, [theatrical, finalCut, directors, ""]);
  expect(result.get(theatrical)).toBe(true);
  expect(result.get(finalCut)).toBe(false);
  expect(result.get(directors)).toBeNull();
  expect(result.has("")).toBe(false);
});
