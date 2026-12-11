import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { knownFileSize } from "./fileSize.js";

for (const dialect of await testDialects()) {
  describe(`Bounded numeric projection [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeAll(async () => {
      ctx = await dialect.create();
    });
    afterAll(async () => {
      await ctx?.cleanup();
    });

    it("accepts int4 values without narrowing the safe-integer bound to int4", async () => {
      for (const value of [0, 2_147_483_647]) {
        const result = await sql<{ size: number | null }>`
          select ${knownFileSize(ctx.handle.db, "sample.value")} as size
          from (select cast(${value} as integer) as value) sample
        `.execute(ctx.handle.db);
        expect(result.rows[0]?.size).toBe(value);
      }
    });

    it("preserves the upper safe-integer boundary and refuses unsafe or negative values", async () => {
      for (const [value, expected] of [
        ["9007199254740991", Number.MAX_SAFE_INTEGER],
        ["9007199254740992", null],
        ["-1", null],
      ] as const) {
        const result = await sql<{ size: number | null }>`
          select ${knownFileSize(ctx.handle.db, "sample.value")} as size
          from (select cast(${value} as bigint) as value) sample
        `.execute(ctx.handle.db);
        expect(result.rows[0]?.size).toBe(expected);
      }
    });
  });
}
