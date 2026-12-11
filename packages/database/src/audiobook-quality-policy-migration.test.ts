import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sql } from "kysely";
import { migrations } from "./migrate.js";
import { createSqliteDb, nowIso } from "./index.js";
import { testDialects } from "./testing.js";

const legacyColumns = [
  "id",
  "name",
  "items",
  "quality_groups",
  "cutoff",
  "upgrades_allowed",
  "min_format_score",
  "cutoff_format_score",
  "format_scores",
  "size_limits",
  "comic_policy", // independent later policy must survive this audio-only up/down cycle
  "created_at",
  "updated_at",
] as const;

describe.each(await testDialects())(
  "Audiobook profile policy migration [$name]",
  ({ create, name }) => {
    it("registers nullable bounded audio policy without changing legacy profiles or discarding policy on rollback", async () => {
      const ctx = await create();
      try {
        const db = ctx.handle.db;
        const migration = migrations["0102_audio_quality_policy"];
        expect(migration).toBeDefined();
        await migration!.down!(db);
        const id = randomUUID();
        const timestamp = nowIso();
        await db
          .insertInto("quality_profiles")
          .values({
            id,
            name: "Unchanged legacy profile",
            items: '["WEBDL-1080p"]',
            quality_groups: null,
            cutoff: "WEBDL-1080p",
            upgrades_allowed: 1,
            min_format_score: -10,
            cutoff_format_score: 50,
            format_scores: "{}",
            size_limits: "{}",
            created_at: timestamp,
            updated_at: timestamp,
          })
          .execute();
        const before = await db.selectFrom("quality_profiles").select(legacyColumns).execute();
        await migration!.up(db);
        expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual(
          before.map((row) => ({ ...row, audio_policy: null }))
        );
        for (const oversized of ["x".repeat(4097), "\u00e9".repeat(2049)]) {
          await expect(
            sql`update quality_profiles set audio_policy = ${oversized} where id = ${id}`.execute(
              db
            )
          ).rejects.toThrow();
          expect(await db.selectFrom("quality_profiles").select(legacyColumns).execute()).toEqual(
            before
          );
        }
        const policy = JSON.stringify({
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
        }).padEnd(4096, " ");
        await sql`update quality_profiles set audio_policy = ${policy} where id = ${id}`.execute(
          db
        );
        await expect(migration!.down!(db)).rejects.toThrow(/backup/i);
        expect(
          (
            await sql<{
              audio_policy: string;
            }>`select audio_policy from quality_profiles where id = ${id}`.execute(db)
          ).rows
        ).toEqual([{ audio_policy: policy }]);
        expect(await db.selectFrom("quality_profiles").select(legacyColumns).execute()).toEqual(
          before
        );
        await sql`update quality_profiles set audio_policy = null where id = ${id}`.execute(db);
        await migration!.down!(db);
        expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual(before);
        await migration!.up(db);
        expect(await db.selectFrom("quality_profiles").selectAll().execute()).toEqual(
          before.map((row) => ({ ...row, audio_policy: null }))
        );
      } finally {
        await ctx.cleanup();
      }
    });
    it.skipIf(name !== "sqlite")(
      "preserves an audio policy committed by another real connection between rollback admission and DDL",
      async () => {
        const ctx = await create();
        const db = ctx.handle.db;
        const files = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
        const second = createSqliteDb(files.rows.find((row) => row.name === "main")!.file);
        try {
          const id = randomUUID();
          const timestamp = nowIso();
          await db
            .insertInto("quality_profiles")
            .values({
              id,
              name: "Concurrent audio policy",
              items: '["WEBDL-1080p"]',
              quality_groups: null,
              cutoff: "WEBDL-1080p",
              upgrades_allowed: 1,
              min_format_score: 0,
              cutoff_format_score: null,
              format_scores: "{}",
              size_limits: "{}",
              created_at: timestamp,
              updated_at: timestamp,
            })
            .execute();
          const policy = JSON.stringify({ version: 1, target: { version: 1, tier: "lossy" } });
          const checks = new Set<unknown>();
          let interleaved = false;
          const observed = db.withPlugin({
            transformQuery(args) {
              if (
                args.node.kind === "RawNode" &&
                args.node.sqlFragments
                  .join("")
                  .includes("select 1 from quality_profiles where audio_policy is not null limit 1")
              )
                checks.add(args.queryId);
              return args.node;
            },
            async transformResult(args) {
              if (checks.has(args.queryId) && !interleaved) {
                await sql`update quality_profiles set audio_policy = ${policy} where id = ${id}`.execute(
                  second.db
                );
                interleaved = true;
              }
              return args.result;
            },
          });
          try {
            await migrations["0102_audio_quality_policy"]!.down!(observed);
          } catch {
            /* A stale SQLite snapshot must refuse DDL instead of losing the committed policy. */
          }
          expect(interleaved).toBe(true);
          const columns = await sql<{ name: string }>`pragma table_info(quality_profiles)`.execute(
            db
          );
          expect(columns.rows.some((column) => column.name === "audio_policy")).toBe(true);
          expect(
            (
              await db
                .selectFrom("quality_profiles")
                .select("audio_policy")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).audio_policy
          ).toBe(policy);
        } finally {
          await second.destroy();
          await ctx.cleanup();
        }
      }
    );
    it.skipIf(name !== "postgres").each(["repeatable read", "serializable"] as const)(
      "refuses downgrade from a stale owning %s snapshot without discarding a concurrent policy",
      async (isolation) => {
        const ctx = await create();
        const db = ctx.handle.db;
        try {
          const id = randomUUID();
          const stamp = nowIso();
          await db
            .insertInto("quality_profiles")
            .values({
              id,
              name: "Post-snapshot Audio policy",
              items: "[]",
              quality_groups: null,
              cutoff: "WEBDL-1080p",
              upgrades_allowed: 1,
              min_format_score: 0,
              cutoff_format_score: null,
              format_scores: "{}",
              size_limits: "{}",
              created_at: stamp,
              updated_at: stamp,
            })
            .execute();
          const policy = JSON.stringify({ version: 1, target: { version: 1, tier: "lossy" } });
          const rollback = new Error(
            "Restore schema after observing the original downgrade result"
          );
          let downSucceeded = false;
          let downError: unknown;
          let columnPresentBeforeRollback: boolean | undefined;
          let snapshotPolicy: string | null | undefined;
          let readerPid: number | undefined;
          let writerPid: number | undefined;
          try {
            await db
              .transaction()
              .setIsolationLevel(isolation)
              .execute(async (trx) => {
                await sql`set local statement_timeout = '5s'`.execute(trx);
                readerPid = (
                  await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
                ).rows[0]!.pid;
                snapshotPolicy = (
                  await trx
                    .selectFrom("quality_profiles")
                    .select("audio_policy")
                    .where("id", "=", id)
                    .executeTakeFirstOrThrow()
                ).audio_policy;
                // Await the second connection's commit before attempting the destructive DDL.
                await db
                  .transaction()
                  .setIsolationLevel("read committed")
                  .execute(async (writer) => {
                    await sql`set local statement_timeout = '5s'`.execute(writer);
                    writerPid = (
                      await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(writer)
                    ).rows[0]!.pid;
                    await writer
                      .updateTable("quality_profiles")
                      .set({ audio_policy: policy })
                      .where("id", "=", id)
                      .execute();
                  });
                try {
                  await migrations["0102_audio_quality_policy"]!.down!(trx);
                  downSucceeded = true;
                  const columns = await sql<{
                    column_name: string;
                  }>`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'quality_profiles'`.execute(
                    trx
                  );
                  columnPresentBeforeRollback = columns.rows.some(
                    (column) => column.column_name === "audio_policy"
                  );
                } catch (error) {
                  downError = error;
                }
                // No assertions inside this transaction: rolling DDL back must not become false proof.
                throw rollback;
              });
          } catch (error) {
            if (error !== rollback) throw error;
          }
          const retained = await db
            .selectFrom("quality_profiles")
            .select("audio_policy")
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          expect(snapshotPolicy).toBeNull();
          expect(readerPid).not.toBe(writerPid);
          expect({ downSucceeded, columnPresentBeforeRollback }).toEqual({
            downSucceeded: false,
            columnPresentBeforeRollback: undefined,
          });
          expect(downError).toBeInstanceOf(Error);
          expect(String(downError)).toMatch(/read committed/i);
          expect(retained.audio_policy).toBe(policy);
        } finally {
          await ctx.cleanup();
        }
      }
    );
    it.skipIf(name !== "postgres")(
      "uses explicit read committed for a root downgrade even when the connection defaults to repeatable read",
      async () => {
        const ctx = await create();
        try {
          let isolation: string | undefined;
          await ctx.handle.db.connection().execute(async (connection) => {
            const driverConnection = await connection
              .getExecutor()
              .provideConnection(async (driver) => driver);
            await sql`set default_transaction_isolation = 'repeatable read'`.execute(connection);
            try {
              const admissionQueries = new Set<unknown>();
              const observed = connection.withPlugin({
                transformQuery(args) {
                  if (
                    args.node.kind === "RawNode" &&
                    args.node.sqlFragments
                      .join("")
                      .includes(
                        "select 1 from quality_profiles where audio_policy is not null limit 1"
                      )
                  )
                    admissionQueries.add(args.queryId);
                  return args.node;
                },
                async transformResult(args) {
                  if (admissionQueries.has(args.queryId)) {
                    // The owning transaction holds the provider; inspect its already-pinned driver
                    // after the admission query completes, without reacquiring that provider.
                    isolation = (
                      await driverConnection.executeQuery<{ isolation: string }>(
                        sql`select current_setting('transaction_isolation') as isolation`.compile(
                          connection
                        )
                      )
                    ).rows[0]!.isolation;
                  }
                  return args.result;
                },
              });
              await migrations["0102_audio_quality_policy"]!.down!(observed);
            } finally {
              await sql`reset default_transaction_isolation`.execute(connection);
            }
          });
          expect(isolation).toBe("read committed");
        } finally {
          await ctx.cleanup();
        }
      }
    );
  }
);
