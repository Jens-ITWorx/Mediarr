import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository } from "./books.js";
import { MetadataRepository } from "./metadata.js";

for (const dialect of await testDialects()) {
  describe(`Book series reserved authority [${dialect.name}]`, () => {
    it.each(["manual", "catalogue"])("refuses generic %s authority writes", async (provider) => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Series Author" });
        const work = await books.addWork(author, { title: "Series Work" });
        await expect(
          new MetadataRepository(db).setField(
            work,
            "bookWorkSeries",
            {
              version: 1,
              seriesName: "Unreviewed",
              seriesPosition: 1,
            },
            { provider }
          )
        ).rejects.toThrow(/reviewed Book series/i);
        expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses generic unlock and keeps reserved authority unchanged during provider invalidation", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Series Author" });
        const work = await books.addWork(author, { title: "Series Work" });
        const now = nowIso();
        const reserved = {
          identity_id: work,
          field: "bookWorkSeries",
          value: JSON.stringify({ version: 1, seriesName: null, seriesPosition: null }),
          source_provider: "manual",
          source_id: null,
          fetched_at: now,
          confidence: 1,
          locked: 1,
          locked_at: now,
          stale: 0,
        };
        await db.insertInto("metadata_fields").values(reserved).execute();
        const metadata = new MetadataRepository(db);
        await metadata.setField(work, "series", "Embedded series", { provider: "epub-opf" });
        await expect(metadata.unlockField(work, "bookWorkSeries")).rejects.toThrow(
          /reviewed Book series/i
        );
        await metadata.markStale(work);
        expect(
          await db
            .selectFrom("metadata_fields")
            .selectAll()
            .where("identity_id", "=", work)
            .where("field", "=", "bookWorkSeries")
            .executeTakeFirst()
        ).toEqual(reserved);
        expect((await metadata.getField(work, "series"))?.stale).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
