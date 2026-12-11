import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { testDialects } from "./testing.js";
import { down, up } from "./migrations/0148_library_foreign_key_indexes.js";

const EXPECTED = [
  "adult_scenes_file_asset_idx",
  "audiobook_editions_work_idx",
  "audiobook_parts_representation_idx",
  "audiobook_representations_edition_idx",
  "book_editions_work_idx",
  "creator_media_creator_idx",
  "game_editions_game_idx",
  "works_author_idx",
];

describe.each(await testDialects())(
  "Library foreign-key indexes migration [$name]",
  ({ name, create }) => {
    it("indexes the list foreign keys and rolls back cleanly", async () => {
      const ctx = await create();
      const db = ctx.handle.db;
      const present = async () => {
        const rows =
          name === "sqlite"
            ? await sql<{
                name: string;
              }>`select name from sqlite_master where type = 'index'`.execute(db)
            : await sql<{ name: string }>`select indexname as name from pg_indexes`.execute(db);
        return rows.rows
          .map((row) => row.name)
          .filter((index) => EXPECTED.includes(index))
          .sort();
      };
      try {
        expect(await present()).toEqual(EXPECTED);
        await down(db);
        expect(await present()).toEqual([]);
        await up(db);
        await up(db); // idempotent
        expect(await present()).toEqual(EXPECTED);
      } finally {
        await ctx.cleanup();
      }
    });
  }
);
