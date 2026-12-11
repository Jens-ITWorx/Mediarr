import { describe, expect, it } from "vitest";
import { sql } from "./index.js";
import { testDialects } from "./testing.js";
import { lockBookIsbnWrite } from "./book-isbn-write.js";

describe.each(await testDialects())("ISBN transaction guard [$name]", ({ create }) => {
  it("requires a transaction and leaves the singleton unchanged through repeated locks", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      await expect(lockBookIsbnWrite(db)).rejects.toThrow(/transaction/i);
      const before = await db.selectFrom("book_isbn_write_guard").selectAll().execute();
      await db.transaction().execute(async (trx) => {
        await lockBookIsbnWrite(trx);
        await lockBookIsbnWrite(trx);
        expect(await trx.selectFrom("book_isbn_write_guard").selectAll().execute()).toEqual(before);
      });
      expect(before).toEqual([{ id: 1 }]);
    } finally {
      await ctx.cleanup();
    }
  });
  it("refuses a missing guard and propagates operational database errors", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      await db.deleteFrom("book_isbn_write_guard").execute();
      await expect(db.transaction().execute(lockBookIsbnWrite)).rejects.toThrow(
        /guard.*unavailable/i
      );
      await sql`drop table book_isbn_write_guard`.execute(db);
      await expect(db.transaction().execute(lockBookIsbnWrite)).rejects.toThrow(
        /book_isbn_write_guard/
      );
    } finally {
      await ctx.cleanup();
    }
  });
});
