import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { lockQualityProfileReferences, sql } from "@mediarr/database";
import { BookRepository, withRepresentationWrite } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { qualityProfileNumericIdsFor } from "./services/compat.js";

for (const dialect of await testDialects()) {
  describe(`Composite profile lock order [${dialect.name}]`, () => {
    it.skipIf(dialect.name !== "postgres").each(["book", "numeric"] as const)(
      "%s admits before taking profile rows held by composite persona activation",
      async (writer) => {
        const ctx = await dialect.create();
        const db = ctx.handle.db;
        let release!: () => void;
        let ready!: () => void;
        let entered!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const locked = new Promise<void>((resolve) => {
          ready = resolve;
        });
        const competing = new Promise<void>((resolve) => {
          entered = resolve;
        });
        try {
          await db
            .insertInto("quality_profiles")
            .values(
              ["quality-a", "quality-z"].map((id) => ({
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
              }))
            )
            .execute();
          const books = new BookRepository(db);
          const work = await books.addWork(await books.createAuthor({ name: "Admission author" }), {
            title: "Admission work",
          });
          let firstPid = 0;
          let secondPid = 0;
          // Compat holds configuration and the requested profile before realizing its persona slot.
          const first = withRepresentationWrite(db, async (trx) => {
            firstPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
              .rows[0]!.pid;
            await lockQualityProfileReferences(trx, ["quality-z"]);
            ready();
            await hold;
            await lockQualityProfileReferences(trx, ["quality-a"]);
          }).then(
            () => null,
            (error: unknown) => {
              ready();
              return error;
            }
          );
          await locked;
          const second = db
            .transaction()
            .execute(async (trx) => {
              secondPid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx))
                .rows[0]!.pid;
              entered();
              if (writer === "book")
                await new BookMonitoringService(trx).setTargets(work, [
                  { format: "epub", qualityProfileId: "quality-a" },
                  { format: "pdf", qualityProfileId: "quality-z" },
                ]);
              else await qualityProfileNumericIdsFor(trx, ["quality-a", "quality-z"]);
            })
            .then(
              () => null,
              (error: unknown) => {
                entered();
                return error;
              }
            );
          await competing;
          let observed = false;
          let observationError: unknown;
          try {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const result = await sql<{
                blocked: boolean;
              }>`select ${firstPid} = any(pg_blocking_pids(${secondPid})) as blocked`.execute(db);
              if (result.rows[0]?.blocked) {
                observed = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          } catch (error) {
            observationError = error;
          } finally {
            release();
          }
          const outcomes = await Promise.all([first, second]);
          if (observationError) throw observationError;
          expect(observed).toBe(true);
          expect(outcomes).toEqual([null, null]);
          if (writer === "book")
            expect(await new BookMonitoringService(db).targetsFor(work)).toHaveLength(2);
          else
            expect(await db.selectFrom("compat_numeric_ids").selectAll().execute()).toHaveLength(2);
        } finally {
          release();
          await ctx.cleanup();
        }
      }
    );
  });
}
