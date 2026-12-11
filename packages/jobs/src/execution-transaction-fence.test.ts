import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { JobEngine, type JobContext } from "./engine.js";
import { ResourceGovernor } from "./governor.js";

describe.each(await testDialects())(
  "transaction-current execution fence [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    async function withExecution(run: (job: JobContext) => Promise<void>) {
      const governor = new ResourceGovernor(
        ctx.handle.db,
        { global: { maxConcurrent: 1, reservedInteractive: 0 } },
        60_000,
        name
      );
      const engine = new JobEngine(ctx.handle.db, { governor, leaseMs: 60_000, pollMs: 10 });
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready!: (job: JobContext) => void;
      const context = new Promise<JobContext>((resolve) => {
        ready = resolve;
      });
      engine.registerHandler("fixture.transaction-fence", async (job) => {
        ready(job);
        await hold;
      });
      await engine.enqueue("fixture.transaction-fence", {}, { maxAttempts: 1 });
      try {
        await engine.start();
        await run(await context);
      } finally {
        release();
        await engine.stop();
      }
    }

    async function boundedCheck(
      job: JobContext,
      trx: Parameters<NonNullable<JobContext["assertActive"]>>[0]
    ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          job.assertActive!(trx),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("transaction fence used the blocked base connection")),
              1_000
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    it("checks a current execution on the caller's transaction without a base-connection deadlock", async () => {
      await withExecution(async (job) => {
        await ctx.handle.db.transaction().execute(async (trx) => {
          await boundedCheck(job, trx);
          await trx
            .updateTable("jobs")
            .set({ phase: "admitted" })
            .where("id", "=", job.jobId)
            .execute();
        });
        expect(
          (
            await ctx.handle.db
              .selectFrom("jobs")
              .select("phase")
              .where("id", "=", job.jobId)
              .executeTakeFirstOrThrow()
          ).phase
        ).toBe("admitted");
      });
    });

    it("checks job expiry after a resource-lock wait before admitting the caller write", async () => {
      await withExecution(async (job) => {
        const now = Date.now();
        let waited = false;
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(now);
        try {
          await expect(
            ctx.handle.db.transaction().execute(async (trx) => {
              await trx
                .updateTable("jobs")
                .set({
                  lease_expires_at: new Date(now + 1_000).toISOString(),
                  phase: "must roll back",
                })
                .where("id", "=", job.jobId)
                .execute();
              await trx
                .updateTable("resource_leases")
                .set({ expires_at: new Date(now + 60_000).toISOString() })
                .where("job_id", "=", job.jobId)
                .execute();
              const delayed = trx.withPlugin({
                transformQuery({ node }) {
                  if (
                    node.kind === "UpdateQueryNode" &&
                    JSON.stringify(node).includes('"resource_leases"')
                  ) {
                    waited = true;
                    vi.setSystemTime(now + 2_000);
                  }
                  return node;
                },
                async transformResult({ result }) {
                  return result;
                },
              });
              await boundedCheck(job, delayed);
            })
          ).rejects.toThrow("Job execution");
          expect(waited).toBe(true);
          expect(
            (
              await ctx.handle.db
                .selectFrom("jobs")
                .select("phase")
                .where("id", "=", job.jobId)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    for (const change of [
      "cancel",
      "generation",
      "job-expiry",
      "resource-expiry",
      "resource-release",
    ] as const) {
      it(`refuses transaction-current ${change} and rolls back the surrounding metadata`, async () => {
        await withExecution(async (job) => {
          await expect(
            ctx.handle.db.transaction().execute(async (trx) => {
              await trx
                .updateTable("jobs")
                .set({ phase: "must roll back" })
                .where("id", "=", job.jobId)
                .execute();
              if (change === "cancel")
                await trx
                  .updateTable("jobs")
                  .set({ cancel_requested: 1 })
                  .where("id", "=", job.jobId)
                  .execute();
              if (change === "generation")
                await trx
                  .updateTable("jobs")
                  .set((eb) => ({ execution_generation: eb("execution_generation", "+", 1) }))
                  .where("id", "=", job.jobId)
                  .execute();
              if (change === "job-expiry")
                await trx
                  .updateTable("jobs")
                  .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
                  .where("id", "=", job.jobId)
                  .execute();
              if (change === "resource-expiry")
                await trx
                  .updateTable("resource_leases")
                  .set({ expires_at: "2000-01-01T00:00:00.000Z" })
                  .where("job_id", "=", job.jobId)
                  .execute();
              if (change === "resource-release")
                await trx
                  .updateTable("resource_leases")
                  .set({ released_at: new Date().toISOString() })
                  .where("job_id", "=", job.jobId)
                  .execute();
              await boundedCheck(job, trx);
            })
          ).rejects.toThrow(/Job execution|Job resource lease/);
          expect(
            (
              await ctx.handle.db
                .selectFrom("jobs")
                .select("phase")
                .where("id", "=", job.jobId)
                .executeTakeFirstOrThrow()
            ).phase
          ).toBeNull();
        });
      });
    }
  }
);
