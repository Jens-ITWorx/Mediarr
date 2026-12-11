import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { migrations, nowIso, sql, type Db } from "./index.js";
import { testDialects } from "./testing.js";

const migrationName = "0100_book_import_fulfillments";
const formats = ["epub", "pdf", "mobi", "azw3"] as const;

async function seedJournal(db: Db) {
  const id = randomUUID(),
    now = nowIso(),
    correlationId = randomUUID();
  await db
    .insertInto("import_plans")
    .values({
      id,
      status: "completed",
      correlation_id: correlationId,
      plan: JSON.stringify({
        id,
        correlationId,
        files: [],
        collisions: [],
        requiredBytes: 0,
        targetVolumeRoot: "/synthetic/library",
        volumeReservations: [],
        minFreeBytes: 0,
        preserveSource: true,
        permissions: { mode: null },
        warnings: [],
      }),
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 0,
    })
    .execute();
  return id;
}

async function seedIntent(
  db: Db,
  status: "pending" | "completed",
  format: (typeof formats)[number] = formats[0]
) {
  const planId = await seedJournal(db);
  const row = {
    plan_id: planId,
    edition_id: randomUUID(),
    format,
    payload: JSON.stringify({ version: 1 }),
    materialized_root: null,
    status,
    file_asset_id: status === "completed" ? randomUUID() : null,
    created_at: nowIso(),
    completed_at: status === "completed" ? nowIso() : null,
  };
  await db.insertInto("book_import_fulfillments").values(row).execute();
  return row;
}

describe.each(await testDialects())("Book fulfillment migration [$name]", ({ name, create }) => {
  it("registers and creates the empty durable intent schema with its edition/status index", async () => {
    const { handle, cleanup } = await create();
    try {
      const tables = await handle.db.introspection.getTables();
      const table = tables.find((entry) => entry.name === "book_import_fulfillments");
      expect(table).toBeDefined();
      expect(migrations[migrationName]).toBeDefined();
      expect(table!.columns.map((column) => column.name).sort()).toEqual(
        [
          "plan_id",
          "edition_id",
          "format",
          "payload",
          "materialized_root",
          "status",
          "file_asset_id",
          "created_at",
          "completed_at",
        ].sort()
      );
      expect(await handle.db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual(
        []
      );
      const indexes =
        name === "sqlite"
          ? await sql<{
              name: string;
            }>`select name from sqlite_master where type = 'index' and tbl_name = 'book_import_fulfillments'`.execute(
              handle.db
            )
          : await sql<{
              name: string;
            }>`select indexname as name from pg_indexes where tablename = 'book_import_fulfillments'`.execute(
              handle.db
            );
      expect(indexes.rows.map((row) => row.name)).toContain(
        "book_import_fulfillments_edition_status"
      );
    } finally {
      await cleanup();
    }
  });

  it("allows empty down/up without inventing legacy intents or changing journals", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db,
        migration = db as unknown as Kysely<unknown>;
      await seedJournal(db);
      const before = await db.selectFrom("import_plans").selectAll().execute();
      await migrations[migrationName]!.down!(migration);
      expect(
        (await db.introspection.getTables()).some(
          (table) => table.name === "book_import_fulfillments"
        )
      ).toBe(false);
      await migrations[migrationName]!.up(migration);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
      expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it.each(formats)(
    "retains %s history independently of canonical rows and restricts journal deletion",
    async (format) => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        const row = await seedIntent(db, "pending", format);
        await expect(
          db.insertInto("book_import_fulfillments").values(row).execute()
        ).rejects.toThrow();
        await expect(
          db.deleteFrom("import_plans").where("id", "=", row.plan_id).execute()
        ).rejects.toThrow();
        await expect(
          db
            .insertInto("book_import_fulfillments")
            .values({ ...row, plan_id: randomUUID() })
            .execute()
        ).rejects.toThrow();
        expect(await db.selectFrom("book_editions").selectAll().execute()).toEqual([]);
        expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([
          row,
        ]);
        const root = JSON.stringify({ rootPath: "/synthetic/library", rootInode: "123" });
        await db
          .updateTable("book_import_fulfillments")
          .set({ materialized_root: root })
          .where("plan_id", "=", row.plan_id)
          .execute();
        expect(
          await db
            .selectFrom("book_import_fulfillments")
            .select("materialized_root")
            .where("plan_id", "=", row.plan_id)
            .executeTakeFirstOrThrow()
        ).toEqual({ materialized_root: root });
      } finally {
        await cleanup();
      }
    }
  );

  it("rejects unsupported formats/statuses and missing required values without changing evidence", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db;
      const row = await seedIntent(db, "pending");
      for (const format of ["cbz", "unknown", "EPUB", ""])
        await expect(
          sql`update book_import_fulfillments set format = ${format} where plan_id = ${row.plan_id}`.execute(
            db
          )
        ).rejects.toThrow();
      for (const status of ["failed", "cancelled", ""])
        await expect(
          sql`update book_import_fulfillments set status = ${status} where plan_id = ${row.plan_id}`.execute(
            db
          )
        ).rejects.toThrow();
      for (const column of ["plan_id", "edition_id", "format", "payload", "status", "created_at"])
        await expect(
          sql`update book_import_fulfillments set ${sql.ref(column)} = null where plan_id = ${row.plan_id}`.execute(
            db
          )
        ).rejects.toThrow();
      expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([row]);
    } finally {
      await cleanup();
    }
  });

  it.each(["pending", "completed"] as const)(
    "refuses populated %s rollback and retains every intent/journal byte",
    async (status) => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        const row = await seedIntent(db, status);
        const journals = await db.selectFrom("import_plans").selectAll().execute();
        await expect(
          migrations[migrationName]!.down!(db as unknown as Kysely<unknown>)
        ).rejects.toThrow(/retain|backup|evidence/i);
        expect(await db.selectFrom("book_import_fulfillments").selectAll().execute()).toEqual([
          row,
        ]);
        expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(journals);
      } finally {
        await cleanup();
      }
    }
  );
});
