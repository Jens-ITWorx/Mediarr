import { describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { ErrorCode } from "@mediarr/contracts";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { createTag, setTags, tagsFor } from "./services/compat.js";

for (const dialect of await testDialects()) {
  describe(`compat tag assignment [${dialect.name}]`, () => {
    it.each(["movie", "series"] as const)(
      "preserves the existing %s selection when a new tag does not exist",
      async (domain) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const id = await (domain === "movie"
            ? new MovieRepository(db).create({ title: "Tagged fixture" })
            : new SeriesRepository(db).create({ title: "Tagged fixture" }));
          const ref = `${domain}:${id}`;
          const old = await createTag(db, "Existing restriction scope");
          const next = await createTag(db, "Another scope");
          await setTags(db, ref, [old.id]);
          const before = await db.selectFrom("resource_tags").selectAll().execute();
          await expect(setTags(db, ref, [next.id, 999999])).rejects.toMatchObject({
            code: ErrorCode.VALIDATION_FAILED,
            statusCode: 400,
          });
          expect(await db.selectFrom("resource_tags").selectAll().execute()).toEqual(before);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("rolls back an actual second-tag database failure after replacement starts", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Rollback fixture" });
        const ref = `movie:${id}`;
        const old = await createTag(db, "Original");
        const first = await createTag(db, "First replacement");
        const second = await createTag(db, "Second replacement");
        await setTags(db, ref, [old.id]);
        const before = await db.selectFrom("resource_tags").selectAll().execute();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER tag_fixture_failure BEFORE INSERT ON resource_tags
            WHEN NEW.tag_id = ${second.id}
            BEGIN SELECT RAISE(ABORT, 'fixture tag insert failure'); END`
            )
            .execute(db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION tag_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.tag_id = ${second.id} THEN RAISE EXCEPTION 'fixture tag insert failure'; END IF;
            RETURN NEW; END; $$`
            )
            .execute(db);
          await sql
            .raw(
              "CREATE TRIGGER tag_fixture_failure BEFORE INSERT ON resource_tags FOR EACH ROW EXECUTE FUNCTION tag_fixture_failure()"
            )
            .execute(db);
        }
        await expect(setTags(db, ref, [first.id, second.id])).rejects.toThrow(
          "fixture tag insert failure"
        );
        expect(await db.selectFrom("resource_tags").selectAll().execute()).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });

    it("concurrent replacements leave one complete selection instead of their union", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Concurrent tags fixture" });
        const ref = `movie:${id}`;
        const tags = [];
        for (const label of ["A", "B", "C", "D"]) tags.push(await createTag(db, label));
        const first = [tags[0]!.id, tags[1]!.id];
        const second = [tags[2]!.id, tags[3]!.id];
        await Promise.all([setTags(db, ref, first), setTags(db, ref, second)]);
        expect([first, second]).toContainEqual((await tagsFor(db, ref)).sort((a, b) => a - b));
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["movie", "series"] as const)(
      "deduplicates, preserves no-op rows and clears %s tags without changing the item",
      async (domain) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const id = await (domain === "movie"
            ? new MovieRepository(db).create({ title: "Unchanged movie", year: 2020 })
            : new SeriesRepository(db).create({ title: "Unchanged series", year: 2020 }));
          const ref = `${domain}:${id}`;
          const itemBefore = await db
            .selectFrom(domain === "movie" ? "movies" : "series")
            .selectAll()
            .where("identity_id", "=", id)
            .execute();
          const tag = await createTag(db, "Selected");
          await setTags(db, ref, [tag.id, tag.id]);
          expect(await tagsFor(db, ref)).toEqual([tag.id]);
          const rows = await db.selectFrom("resource_tags").selectAll().execute();
          await setTags(db, ref, [tag.id]);
          expect(await db.selectFrom("resource_tags").selectAll().execute()).toEqual(rows);
          await setTags(db, ref, []);
          expect(await tagsFor(db, ref)).toEqual([]);
          expect(
            await db
              .selectFrom(domain === "movie" ? "movies" : "series")
              .selectAll()
              .where("identity_id", "=", id)
              .execute()
          ).toEqual(itemBefore);
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("rejects invalid IDs and unsupported or absent items before replacing any selection", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Validation fixture" });
        const ref = `movie:${id}`;
        const tag = await createTag(db, "Keep");
        await setTags(db, ref, [tag.id]);
        const rows = await db.selectFrom("resource_tags").selectAll().execute();
        for (const ids of [
          [0],
          [-1],
          [1.5],
          [Number.NaN],
          [Number.MAX_SAFE_INTEGER + 1],
          Array(1001).fill(tag.id) as number[],
        ]) {
          await expect(setTags(db, ref, ids)).rejects.toMatchObject({
            code: ErrorCode.VALIDATION_FAILED,
            statusCode: 400,
          });
        }
        for (const invalid of [`episode:${id}`, `movie:${id}:extra`, "movie:"]) {
          await expect(setTags(db, invalid, [tag.id])).rejects.toMatchObject({
            code: ErrorCode.VALIDATION_FAILED,
            statusCode: 400,
          });
        }
        await expect(setTags(db, `series:${id}`, [tag.id])).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
          statusCode: 404,
        });
        expect(await db.selectFrom("resource_tags").selectAll().execute()).toEqual(rows);
      } finally {
        await ctx.cleanup();
      }
    });

    it("participates in a caller transaction and rolls back with the caller", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Nested transaction fixture" });
        const ref = `movie:${id}`;
        const old = await createTag(db, "Before");
        const next = await createTag(db, "After");
        await setTags(db, ref, [old.id]);
        const rows = await db.selectFrom("resource_tags").selectAll().execute();
        await expect(
          db.transaction().execute(async (trx) => {
            await setTags(trx, ref, [next.id]);
            expect(await tagsFor(trx, ref)).toEqual([next.id]);
            throw new Error("caller rollback");
          })
        ).rejects.toThrow("caller rollback");
        expect(await db.selectFrom("resource_tags").selectAll().execute()).toEqual(rows);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
