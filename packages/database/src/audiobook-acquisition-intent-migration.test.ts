import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { sql } from "kysely";
import { createSqliteDb, nowIso } from "./index.js";
import { migrations } from "./migrate.js";
import { createPostgresTestDb, testDialects } from "./testing.js";

it.skipIf(!process.env["TEST_POSTGRES_URL"]).each(["repeatable read", "serializable"] as const)(
  "refuses acquisition intent downgrade from a stale PostgreSQL %s snapshot",
  async (isolation) => {
    const ctx = await createPostgresTestDb();
    if (!ctx) throw new Error("PostgreSQL test context is unavailable");
    const db = ctx.handle.db;
    try {
      const grab = randomUUID(),
        edition = randomUUID(),
        stamp = nowIso();
      await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id)
        values (${grab}, 'Snapshot retention', ${`audiobook-edition:${edition}`}, 'pending', ${stamp}, ${randomUUID()})`.execute(
        db
      );
      const record = {
        grab_id: grab,
        edition_identity_id: edition,
        payload: "{}",
        status: "pending" as const,
        plan_id: null,
        representation_id: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      };
      let writerCommitted = false;
      await expect(
        db
          .transaction()
          .setIsolationLevel(isolation)
          .execute(async (trx) => {
            const original = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
              trx
            );
            expect(
              await trx.selectFrom("audiobook_acquisition_intents").select("grab_id").execute()
            ).toHaveLength(0);
            await db.transaction().execute(async (writer) => {
              const second = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
                writer
              );
              expect(second.rows[0]!.pid).not.toBe(original.rows[0]!.pid);
              await writer.insertInto("audiobook_acquisition_intents").values(record).execute();
            });
            writerCommitted = true;
            await migrations["0103_audiobook_acquisition_intents"]!.down!(trx);
          })
      ).rejects.toThrow(/read.committed/i);
      expect(writerCommitted).toBe(true);
      expect(await db.selectFrom("audiobook_acquisition_intents").selectAll().execute()).toEqual([
        record,
      ]);
    } finally {
      await ctx.cleanup();
    }
  }
);

for (const dialect of await testDialects())
  it(`retains bounded one-grab/one-journal Audio authority without guessing legacy intents [${dialect.name}]`, async () => {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    try {
      const migration = migrations["0103_audiobook_acquisition_intents"];
      expect(migration).toBeDefined();
      await migration!.down!(db);
      const first = randomUUID(),
        second = randomUUID(),
        edition = randomUUID(),
        plan = randomUUID();
      const stamp = nowIso();
      for (const id of [first, second])
        await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id) values (${id}, 'Retained Audio release', ${`audiobook-edition:${edition}`}, 'pending', ${stamp}, ${randomUUID()})`.execute(
          db
        );
      const legacy = await db.selectFrom("grabs").selectAll().orderBy("id").execute();
      await migration!.up(db);
      expect(await db.selectFrom("audiobook_acquisition_intents").selectAll().execute()).toEqual(
        []
      );
      expect(await db.selectFrom("grabs").selectAll().orderBy("id").execute()).toEqual(legacy);
      const record = {
        grab_id: first,
        edition_identity_id: edition,
        payload: "{}",
        status: "pending" as const,
        plan_id: null,
        representation_id: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      };
      for (const payload of ["x".repeat(16385), "\u00e9".repeat(8193)])
        await expect(
          db
            .insertInto("audiobook_acquisition_intents")
            .values({ ...record, payload })
            .execute()
        ).rejects.toThrow();
      await expect(
        db
          .insertInto("audiobook_acquisition_intents")
          .values({ ...record, grab_id: randomUUID() })
          .execute()
      ).rejects.toThrow();
      await expect(
        db
          .insertInto("audiobook_acquisition_intents")
          .values({
            ...record,
            status: "completed",
            representation_id: randomUUID(),
            completed_at: stamp,
          })
          .execute()
      ).rejects.toThrow();
      await db
        .insertInto("audiobook_acquisition_intents")
        .values({ ...record, payload: "{}".padEnd(16384, " ") })
        .execute();
      await expect(
        db.insertInto("audiobook_acquisition_intents").values(record).execute()
      ).rejects.toThrow();
      await db
        .insertInto("audiobook_acquisition_intents")
        .values({ ...record, grab_id: second })
        .execute();
      await db
        .insertInto("import_plans")
        .values({
          id: plan,
          status: "planned",
          plan: "{}",
          correlation_id: randomUUID(),
          created_at: stamp,
          updated_at: stamp,
          completed_at: null,
          error: null,
          op_count: 0,
        })
        .execute();
      await db
        .updateTable("audiobook_acquisition_intents")
        .set({ status: "journaled", plan_id: plan })
        .where("grab_id", "=", first)
        .execute();
      await expect(
        db
          .updateTable("audiobook_acquisition_intents")
          .set({ status: "journaled", plan_id: plan })
          .where("grab_id", "=", second)
          .execute()
      ).rejects.toThrow();
      await expect(db.deleteFrom("grabs").where("id", "=", first).execute()).rejects.toThrow();
      await expect(
        db.deleteFrom("import_plans").where("id", "=", plan).execute()
      ).rejects.toThrow();
      const before = await db
        .selectFrom("audiobook_acquisition_intents")
        .selectAll()
        .orderBy("grab_id")
        .execute();
      await expect(migration!.down!(db)).rejects.toThrow(/backup/i);
      expect(
        await db
          .selectFrom("audiobook_acquisition_intents")
          .selectAll()
          .orderBy("grab_id")
          .execute()
      ).toEqual(before);
      await db.deleteFrom("audiobook_acquisition_intents").execute();
      await migration!.down!(db);
      expect(await db.selectFrom("grabs").selectAll().orderBy("id").execute()).toEqual(legacy);
      await migration!.up(db);
    } finally {
      await ctx.cleanup();
    }
  });

for (const dialect of await testDialects())
  it.skipIf(dialect.name !== "sqlite")(
    "preserves a durable Audio intent committed on another connection during rollback admission",
    async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const main = (
        await sql<{ name: string; file: string }>`pragma database_list`.execute(db)
      ).rows.find((row) => row.name === "main")!;
      const second = createSqliteDb(main.file);
      try {
        const grab = randomUUID(),
          edition = randomUUID(),
          stamp = nowIso();
        await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id) values (${grab}, 'Concurrent Audio intent', ${`audiobook-edition:${edition}`}, 'pending', ${stamp}, ${randomUUID()})`.execute(
          db
        );
        const admission = new Set<unknown>();
        let committed = false;
        const observed = db.withPlugin({
          transformQuery(args) {
            if (
              args.node.kind === "RawNode" &&
              args.node.sqlFragments
                .join("")
                .includes("select 1 from audiobook_acquisition_intents limit 1")
            )
              admission.add(args.queryId);
            return args.node;
          },
          async transformResult(args) {
            if (admission.has(args.queryId) && !committed) {
              await second.db
                .insertInto("audiobook_acquisition_intents")
                .values({
                  grab_id: grab,
                  edition_identity_id: edition,
                  payload: "{}",
                  status: "pending",
                  plan_id: null,
                  representation_id: null,
                  created_at: stamp,
                  updated_at: stamp,
                  completed_at: null,
                })
                .execute();
              committed = true;
            }
            return args.result;
          },
        });
        await expect(
          migrations["0103_audiobook_acquisition_intents"]!.down!(observed)
        ).rejects.toThrow();
        expect(committed).toBe(true);
        expect(
          (await db.selectFrom("audiobook_acquisition_intents").select("grab_id").execute()).map(
            (row) => row.grab_id
          )
        ).toEqual([grab]);
      } finally {
        await second.destroy();
        await ctx.cleanup();
      }
    }
  );
