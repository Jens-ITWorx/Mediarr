import { afterEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, sql, type DbHandle } from "@mediarr/database";
import { qualityProfileDtos, qualityProfileNumericIdsFor } from "./services/compat.js";

let ctx: TestDbContext | undefined;
let second: DbHandle | undefined;
afterEach(async () => {
  await second?.destroy();
  second = undefined;
  await ctx?.cleanup();
});

async function fixture() {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  for (const id of ["quality-a", "quality-z"]) {
    await db
      .insertInto("quality_profiles")
      .values({
        id,
        name: id,
        items: "[]",
        cutoff: "SD",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: "2026-10-10T00:00:00.000Z",
        updated_at: "2026-10-10T00:00:00.000Z",
      })
      .execute();
  }
  return db;
}

it("refuses to create numeric IDs for profiles removed after directory discovery", async () => {
  const db = await fixture();
  const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
  second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
  let query: object | undefined;
  let removed = false;
  const observed = db.withPlugin({
    transformQuery({ node, queryId }) {
      if (
        node.kind === "SelectQueryNode" &&
        node.from?.froms.some(
          (from) =>
            from.kind === "TableNode" &&
            (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
              .identifier.name === "quality_profiles"
        )
      )
        query = queryId;
      return node;
    },
    async transformResult({ result, queryId }) {
      if (queryId === query && !removed) {
        removed = true;
        await second!.db.deleteFrom("quality_profiles").where("id", "=", "quality-z").execute();
      }
      return result;
    },
  });
  const before = await db.selectFrom("compat_id_sequence").selectAll().execute();
  await expect(qualityProfileDtos(observed)).rejects.toThrow(/quality profile/i);
  expect(removed).toBe(true);
  expect(await db.selectFrom("compat_numeric_ids").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("compat_id_sequence").selectAll().execute()).toEqual(before);
});

it("rolls back the entire profile mapping batch and sequence if any insert fails", async () => {
  const db = await fixture();
  const before = await db.selectFrom("compat_id_sequence").selectAll().execute();
  await sql`create trigger reject_profile_mapping before insert on compat_numeric_ids
    when new.resource_ref = 'quality-profile:quality-z'
    begin select raise(abort, 'fixture numeric mapping failure'); end`.execute(db);
  await expect(qualityProfileDtos(db)).rejects.toThrow("fixture numeric mapping failure");
  expect(await db.selectFrom("compat_numeric_ids").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("compat_id_sequence").selectAll().execute()).toEqual(before);
});

it.each(["mapping", "directory"])(
  "obtains SQLite writer admission before %s reads within a caller transaction",
  async (reader) => {
    const db = await fixture();
    const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
    second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
    await sql`pragma busy_timeout = 0`.execute(second.db);
    let query: object | undefined;
    let attempted = false;
    let competingError: unknown;
    const observed = db.withPlugin({
      transformQuery({ node, queryId }) {
        if (
          node.kind === "SelectQueryNode" &&
          node.from?.froms.some(
            (from) =>
              from.kind === "TableNode" &&
              ["compat_numeric_ids", "quality_profiles"].includes(
                (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
                  .identifier.name
              )
          )
        )
          query = queryId;
        return node;
      },
      async transformResult({ result, queryId }) {
        if (queryId === query && !attempted) {
          attempted = true;
          try {
            await second!.db
              .updateTable("quality_profiles")
              .set({ name: "Concurrent edit" })
              .where("id", "=", "quality-z")
              .execute();
          } catch (error) {
            competingError = error;
          }
        }
        return result;
      },
    });
    await observed.transaction().execute(async (trx) => {
      if (reader === "mapping")
        expect((await qualityProfileNumericIdsFor(trx, ["quality-a"])).size).toBe(1);
      else expect(await qualityProfileDtos(trx)).toHaveLength(2);
    });
    expect(attempted).toBe(true);
    expect(competingError).toMatchObject({ code: "SQLITE_BUSY" });
    await second.db
      .updateTable("quality_profiles")
      .set({ name: "Concurrent edit" })
      .where("id", "=", "quality-z")
      .execute();
  }
);
