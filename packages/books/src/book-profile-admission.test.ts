import { afterEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "./monitoring.js";

let ctx: TestDbContext | undefined;
afterEach(async () => ctx?.cleanup());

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
  const repo = new BookRepository(db);
  const author = await repo.createAuthor({ name: "Admission author" });
  const work = await repo.addWork(author, { title: "Admission work" });
  return { db, work };
}

it("holds every distinct selected profile in sorted order before validation, preserving revision", async () => {
  const { db, work } = await fixture();
  const before = await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute();
  const locks: string[] = [];
  const writes: string[] = [];
  const pending = new Set<object>();
  const observed = db.withPlugin({
    transformQuery({ node, queryId }) {
      if (node.kind === "UpdateQueryNode" && node.table?.kind === "TableNode")
        writes.push(
          (node.table as { kind: "TableNode"; table: { identifier: { name: string } } }).table
            .identifier.name
        );
      if (
        node.kind === "UpdateQueryNode" &&
        node.table?.kind === "TableNode" &&
        (node.table as { kind: "TableNode"; table: { identifier: { name: string } } }).table
          .identifier.name === "quality_profiles"
      )
        pending.add(queryId);
      return node;
    },
    async transformResult({ result, queryId }) {
      if (pending.delete(queryId)) {
        for (const row of result.rows) locks.push((row as { id: string }).id);
      }
      return result;
    },
  });
  const validated: string[] = [];
  await new BookMonitoringService(observed).setTargets(
    work,
    [
      { format: "epub", qualityProfileId: "quality-z" },
      { format: "pdf", qualityProfileId: "quality-a" },
      { format: "mobi", qualityProfileId: "quality-z" },
    ],
    undefined,
    undefined,
    async (trx, id) => {
      expect(trx.isTransaction).toBe(true);
      expect(writes.slice(0, 3)).toEqual(["book_isbn_write_guard", "app_settings", "works"]);
      expect(locks).toEqual(["quality-a", "quality-z"]);
      validated.push(id);
    }
  );
  expect(validated.sort()).toEqual(["quality-a", "quality-z"]);
  expect(await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute()).toEqual(
    before
  );
});

it("rejects all stale selections before invoking profile validation or replacing any target", async () => {
  const { db, work } = await fixture();
  const service = new BookMonitoringService(db);
  await service.setTargets(work, [{ format: "epub", qualityProfileId: "quality-a" }]);
  const before = await service.targetsFor(work);
  let validations = 0;
  await expect(
    service.setTargets(
      work,
      [
        { format: "pdf", qualityProfileId: "quality-a" },
        { format: "mobi", qualityProfileId: "quality-missing" },
      ],
      undefined,
      undefined,
      async () => {
        validations++;
      }
    )
  ).rejects.toMatchObject({
    name: "BookTargetError",
    statusCode: 409,
    message: "The selected Book quality profile is unavailable.",
  });
  expect(validations).toBe(0);
  expect(await service.targetsFor(work)).toEqual(before);
});
