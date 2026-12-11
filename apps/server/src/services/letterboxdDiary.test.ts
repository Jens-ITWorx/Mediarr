import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { LetterboxdDiary, parseDiaryCsv } from "./letterboxdDiary.js";

const csv = 'Date,Name,Year,Letterboxd URI,Rating,Watched Date\r\n2026-11-16,"A, Film",2020,https://letterboxd.com/film/a-film/,4.5,2026-11-10\r\n';
it("reads real exported half-stars and viewing dates without converting logging dates or accepting partial malformed CSV", () => {
  expect(parseDiaryCsv(csv)).toMatchObject([{ title: "A, Film", ratingHalfStars: 9, watchedDate: "2026-11-10" }]);
  expect(parseDiaryCsv(csv.replace("2026-11-10", ""))[0]?.watchedDate).toBeNull();
  for (const bad of [csv + '"unclosed', csv.replace("4.5", "4.7"), csv.replace("2026-11-10", "2026-02-30"), csv.replace("https://letterboxd.com", "https://private.invalid"), csv.replace("Name,Year", "Name,Name")]) expect(() => parseDiaryCsv(bad)).toThrow();
});
it("requires an explicit unique match, one-shot review, unchanged history/library and current owning authority", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  try {
    const movies = new MovieRepository(db), id = await movies.create({ title: "A, Film", year: 2020 }), diary = new LetterboxdDiary();
    const preview = await diary.preview(db, csv, "actor-scope");
    expect(preview.matches).toMatchObject([{ movieId: id, ratingHalfStars: 9 }]);
    expect(await db.selectFrom("movie_diary_imports").selectAll().execute()).toEqual([]);
    await expect(diary.apply(db, preview.previewToken, [id], "other-actor", "admin", async () => {})).rejects.toThrow();
    const current = await diary.preview(db, csv, "actor-scope");
    await expect(diary.apply(db, current.previewToken, [id], "actor-scope", "admin", async () => { throw new Error("current authority revoked"); })).rejects.toThrow("revoked");
    expect(await db.selectFrom("movie_diary_imports").selectAll().execute()).toEqual([]);
    const valid = await diary.preview(db, csv, "actor-scope");
    expect(await diary.apply(db, valid.previewToken, [id], "actor-scope", "admin", async trx => { expect(trx.isTransaction).toBe(true); })).toEqual({ imported: 1, scope: "household-presentation" });
    await expect(diary.apply(db, valid.previewToken, [id], "actor-scope", "admin", async () => {})).rejects.toThrow();
    const stale = await diary.preview(db, csv, "actor-scope");
    await db.updateTable("movie_diary_imports").set({ revision: "concurrent-change" }).where("movie_id", "=", id).execute();
    await expect(diary.apply(db, stale.previewToken, [id], "actor-scope", "admin", async () => {})).rejects.toThrow();
    await movies.create({ title: "A, Film", year: 2020 });
    expect((await diary.preview(db, csv, "actor-scope")).unresolved).toMatchObject([{ reason: "ambiguous" }]);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
  } finally { await ctx.cleanup(); }
});
