import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { JobEngine } from "./engine.js";
import { setTimeout as sleep } from "node:timers/promises";

for (const dialect of await testDialects()) {
  describe(`transactional job registration [${dialect.name}]`, () => {
    it("rolls back job admission with the owning intent transaction", async () => {
      const ctx = await dialect.create();
      const engine = new JobEngine(ctx.handle.db);
      try {
        await expect(
          ctx.handle.db.transaction().execute(async (trx) => {
            await engine.enqueueInTransaction(trx, "synthetic", { marker: "rollback" });
            throw new Error("Synthetic intent failure");
          })
        ).rejects.toThrow("Synthetic intent failure");
        expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("registers a discoverable job and reuses its active key inside one transaction", async () => {
      const ctx = await dialect.create();
      const engine = new JobEngine(ctx.handle.db);
      try {
        const result = await ctx.handle.db.transaction().execute(async (trx) => {
          const first = await engine.enqueueInTransaction(
            trx,
            "synthetic",
            { marker: "commit" },
            {
              idempotencyKey: "synthetic-intent",
              resourceRef: "series:fixture",
              correlationId: "fixture",
            }
          );
          const second = await engine.enqueueInTransaction(trx, "synthetic", null, {
            idempotencyKey: "synthetic-intent",
          });
          return { first, second };
        });
        expect(result.first.disposition).toBe("queued");
        expect(result.second).toEqual({ id: result.first.id, disposition: "reused" });
        expect(await engine.get(result.first.id)).toMatchObject({
          status: "queued",
          resource_ref: "series:fixture",
          correlation_id: "fixture",
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("rejects a non-transaction executor", async () => {
      const ctx = await dialect.create();
      const engine = new JobEngine(ctx.handle.db);
      try {
        await expect(engine.enqueueInTransaction(ctx.handle.db, "synthetic", null)).rejects.toThrow(
          /transaction/i
        );
        expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["cancelled", "superseded", "expired", "expires-before-commit"])(
      "does not commit child registration under a %s parent fence",
      async (failure) => {
        const ctx = await dialect.create();
        const db = ctx.handle.db;
        const engine = new JobEngine(db, { pollMs: 20, leaseMs: 30_000 });
        let refused: unknown;
        let finished = false;
        try {
          engine.registerHandler("parent", async (job) => {
            if (failure !== "expires-before-commit")
              await db
                .updateTable("jobs")
                .set(
                  failure === "cancelled"
                    ? { cancel_requested: 1 }
                    : failure === "superseded"
                      ? { execution_generation: 999 }
                      : { lease_expires_at: "2000-01-01T00:00:00.000Z" }
                )
                .where("id", "=", job.jobId)
                .execute();
            try {
              await job.withActiveTransaction!(async (trx) => {
                await engine.enqueueInTransaction(trx, "child", null);
                if (failure === "expires-before-commit")
                  await trx
                    .updateTable("jobs")
                    .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
                    .where("id", "=", job.jobId)
                    .execute();
              });
            } catch (error) {
              refused = error;
            } finally {
              finished = true;
            }
            return null;
          });
          await engine.enqueue("parent", null);
          await engine.start();
          for (let attempt = 0; attempt < 400 && !finished; attempt++) await sleep(20);
          expect(finished).toBe(true);
          expect(refused).toBeInstanceOf(Error);
          expect(
            await db.selectFrom("jobs").select("id").where("type", "=", "child").execute()
          ).toEqual([]);
        } finally {
          await engine.stop();
          await ctx.cleanup();
        }
      }
    );
  });
}
