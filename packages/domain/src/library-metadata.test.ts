import { describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  fillMissingLibraryYear,
  getLibraryMetadata,
  saveLibraryMetadata,
  IdentityRepository,
  MANUAL_PROVIDER,
  MetadataRepository,
  MovieRepository,
  SeriesRepository,
} from "./index.js";

for (const dialect of await testDialects()) {
  describe(`library metadata atomic writes [${dialect.name}]`, () => {
    it("admits only one concurrent save against the reviewed revision", async () => {
      const ctx = await dialect.create();
      try {
        const id = await new MovieRepository(ctx.handle.db).create({
          title: "Original",
          year: 2021,
        });
        const initial = await getLibraryMetadata(ctx.handle.db, "movie", id);
        const results = await Promise.allSettled([
          saveLibraryMetadata(ctx.handle.db, "movie", id, initial.revision, {
            title: "First",
            year: 2022,
          }),
          saveLibraryMetadata(ctx.handle.db, "movie", id, initial.revision, {
            title: "Second",
            year: 2023,
          }),
        ]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find((result) => result.status === "rejected");
        expect(rejected && rejected.status === "rejected" && rejected.reason).toMatchObject({
          statusCode: 409,
        });
        const current = await getLibraryMetadata(ctx.handle.db, "movie", id);
        expect([
          { title: "First", year: 2022 },
          { title: "Second", year: 2023 },
        ]).toContainEqual({ title: current.title, year: current.year });
        expect(current.fields.title).toMatchObject({
          value: current.title,
          sourceProvider: MANUAL_PROVIDER,
          locked: true,
        });
        expect(current.fields.year).toMatchObject({
          value: current.year,
          sourceProvider: MANUAL_PROVIDER,
          locked: true,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["projection", "second-field"] as const)(
      "rolls back actual %s database failure",
      async (failure) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const id = await new MovieRepository(db).create({ title: "Original", year: 2021 });
          const initial = await getLibraryMetadata(db, "movie", id);
          if (dialect.name === "sqlite") {
            await sql
              .raw(
                failure === "projection"
                  ? "CREATE TRIGGER fixture_failure BEFORE UPDATE ON movies WHEN NEW.title <> OLD.title BEGIN SELECT RAISE(ABORT, 'fixture projection failure'); END"
                  : "CREATE TRIGGER fixture_failure BEFORE INSERT ON metadata_fields WHEN NEW.field = 'year' BEGIN SELECT RAISE(ABORT, 'fixture second field failure'); END"
              )
              .execute(db);
          } else {
            await sql
              .raw(
                failure === "projection"
                  ? "CREATE FUNCTION fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title IS DISTINCT FROM OLD.title THEN RAISE EXCEPTION 'fixture projection failure'; END IF; RETURN NEW; END; $$"
                  : "CREATE FUNCTION fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.field = 'year' THEN RAISE EXCEPTION 'fixture second field failure'; END IF; RETURN NEW; END; $$"
              )
              .execute(db);
            await sql
              .raw(
                failure === "projection"
                  ? "CREATE TRIGGER fixture_failure BEFORE UPDATE ON movies FOR EACH ROW EXECUTE FUNCTION fixture_failure()"
                  : "CREATE TRIGGER fixture_failure BEFORE INSERT ON metadata_fields FOR EACH ROW EXECUTE FUNCTION fixture_failure()"
              )
              .execute(db);
          }
          await expect(
            saveLibraryMetadata(db, "movie", id, initial.revision, {
              title: "Must roll back",
              year: null,
            })
          ).rejects.toThrow(/fixture/);
          expect(await getLibraryMetadata(db, "movie", id)).toEqual(initial);
          expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("fills only unknown structural years and preserves manual-null and preferred-provider values", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const series = new SeriesRepository(db);
        const metadata = new MetadataRepository(db);
        const id = await series.create({ title: "Unknown year" });
        expect(
          await fillMissingLibraryYear(db, "series", id, 1994, {
            provider: "tmdb",
            sourceId: "1668",
          })
        ).toEqual({ applied: true });
        expect(await series.get(id)).toMatchObject({ year: 1994 });
        await metadata.setField(id, "year", 1995, { provider: "tvdb" });
        const preferred = await getLibraryMetadata(db, "series", id);
        expect(await fillMissingLibraryYear(db, "series", id, 2000, { provider: "tmdb" })).toEqual({
          applied: false,
        });
        expect(await getLibraryMetadata(db, "series", id)).toEqual(preferred);
        await metadata.setField(id, "year", null, { provider: MANUAL_PROVIDER });
        const manual = await getLibraryMetadata(db, "series", id);
        expect(await fillMissingLibraryYear(db, "series", id, 2000, { provider: "tmdb" })).toEqual({
          applied: false,
        });
        expect(await getLibraryMetadata(db, "series", id)).toEqual(manual);
        expect(await metadata.getCandidates(id, "year")).toEqual([
          expect.objectContaining({ sourceProvider: "tmdb", value: 2000 }),
        ]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("retains malformed locked refresh candidates while rejecting invalid applied values", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Original" });
        const metadata = new MetadataRepository(db);
        await metadata.setField(id, "title", "Manual title", { provider: MANUAL_PROVIDER });
        expect(
          await metadata.setField(id, "title", { invalid: true }, { provider: "catalogue" })
        ).toEqual({ applied: false });
        expect(await metadata.getCandidates(id, "title")).toEqual([
          expect.objectContaining({ value: { invalid: true } }),
        ]);
        expect(await new MovieRepository(db).get(id)).toMatchObject({ title: "Manual title" });
        await metadata.unlockField(id, "title");
        const before = await getLibraryMetadata(db, "movie", id);
        await expect(
          metadata.setField(id, "title", null, { provider: "catalogue" })
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(await getLibraryMetadata(db, "movie", id)).toEqual(before);
        const identityOnly = await new IdentityRepository(db).create("movie");
        expect(
          await metadata.setField(identityOnly, "title", null, { provider: MANUAL_PROVIDER })
        ).toEqual({ applied: true });
        expect(await metadata.getField(identityOnly, "title")).toMatchObject({
          value: null,
          locked: true,
        });
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
