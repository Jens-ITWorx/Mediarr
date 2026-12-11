import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import {
  clearFileLanguages,
  effectiveAudioLanguages,
  readFileLanguages,
  setFileLanguages,
} from "./fileLanguageOverride.js";

/** Master TODO 142 — audited audio-language correction consumed by subtitle Wanted. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const info = (languages: (string | null)[]) =>
  JSON.stringify({ audio: languages.map((language) => ({ codec: "aac", channels: 2, language })) });

it("overrides the analysed languages until the file is re-analysed, and only for library files", async () => {
  const db = ctx.handle.db;
  const files = new FileAssetRepository(db);
  const file = await files.upsertByPath({
    path: "/media/Films/A/a.mkv",
    sizeBytes: 1,
    mtime: new Date().toISOString(),
  });
  await db
    .updateTable("file_assets")
    .set({ media_info: info(["und"]) })
    .where("id", "=", file.id)
    .execute();
  const authorize = async () => undefined;
  // not linked to a movie/episode yet
  await expect(
    setFileLanguages(
      db,
      file.id,
      { audioLanguages: ["ja"], reason: "untagged anime" },
      "admin",
      authorize
    )
  ).rejects.toThrow(/Movie and Series/);
  const movies = new MovieRepository(db);
  const movieId = await movies.create({ title: "A", year: 2020 });
  const movie = await movies.get(movieId);
  await movies.attachFile(movie!.editions[0]!.id, file.id);

  expect(await effectiveAudioLanguages(db, file.id, info(["und"]))).toEqual(["und"]);
  const set = await setFileLanguages(
    db,
    file.id,
    { audioLanguages: ["ja", "en"], reason: "untagged dual audio" },
    "admin",
    authorize
  );
  expect(set).toMatchObject({ effectiveLanguages: ["ja", "en"], analysedLanguages: ["und"] });
  expect(await effectiveAudioLanguages(db, file.id, info(["und"]))).toEqual(["ja", "en"]);
  // a replaced file at the same path (new size/mtime) never inherits the correction
  await db.updateTable("file_assets").set({ size_bytes: 999 }).where("id", "=", file.id).execute();
  expect(await effectiveAudioLanguages(db, file.id, info(["und"]))).toEqual(["und"]);
  await db.updateTable("file_assets").set({ size_bytes: 1 }).where("id", "=", file.id).execute();
  // a re-analysis reporting something else makes the correction stale
  expect(await effectiveAudioLanguages(db, file.id, info(["de"]))).toEqual(["de"]);
  await expect(
    setFileLanguages(
      db,
      file.id,
      { audioLanguages: ["english"], reason: "bad" },
      "admin",
      authorize
    )
  ).rejects.toThrow(/language codes/);
  const cleared = await clearFileLanguages(db, file.id, "admin", authorize);
  expect(cleared).toMatchObject({ override: null, effectiveLanguages: ["und"] });
  expect((await readFileLanguages(db, file.id)).override).toBeNull();
});
