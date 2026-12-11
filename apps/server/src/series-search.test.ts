import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { SeriesRepository, RepresentationProfileRepository } from "@mediarr/domain";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import { createSeriesSearchService, registerSeriesSearchIntent } from "./services/seriesSearch.js";
import { ensureDefaultPolicies } from "./services/policy.js";

async function waitFor(condition: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error("Synthetic Series search did not finish");
}

async function fixture(db: Db, count = 1, tmdbId: string | null = null) {
  return db.transaction().execute(async (trx) => {
    const repository = new SeriesRepository(trx);
    const id = await repository.create({ title: "Synthetic durable search" });
    await repository.addSeason(id, 1);
    for (let index = 0; index < count; index++)
      await repository.addEpisode(id, {
        seasonNumber: 1,
        episodeNumber: index + 1,
        airDate: "2020-01-01",
      });
    const request = await registerSeriesSearchIntent(trx, {
      id: randomUUID(),
      seriesIdentityId: id,
      tmdbId,
      correlationId: "synthetic-series-search",
    });
    return { id, request };
  });
}

for (const dialect of await testDialects()) {
  describe(`durable Whole-Series search [${dialect.name}]`, () => {
    for (const column of ["error", "status", "scan_cursor"] as const)
      it(`refuses oversized intent ${column} before driver hydration`, async () => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const added = await fixture(db, 0, "123");
          const huge = "unused".repeat(20_000);
          await db.updateTable("series_search_requests").set({ [column]: huge })
            .where("id", "=", added.request.id).execute();
          const before = await db.selectFrom("series_search_requests").select("updated_at")
            .where("id", "=", added.request.id).executeTakeFirstOrThrow();
          const reads: unknown[] = [];
          const observed = db.withPlugin({
            transformQuery: ({ node }) => node,
            transformResult: async ({ result }) => { reads.push(result.rows); return result; },
          });
          const service = createSeriesSearchService({ db: observed, engine: new JobEngine(db), authorize: async () => {} });
          const job: JobContext = {
            jobId: randomUUID(), correlationId: "bounded-intent", payload: null,
            signal: new AbortController().signal,
            withActiveTransaction: (work) => observed.transaction().execute(work),
            setProgress: async () => {}, setPhase: async () => {}, enqueueChild: async () => "unused",
          };
          if (column === "status")
            expect(await service.recover(job)).toEqual({ inspected: 0, scheduled: 0 });
          else await expect(service.recover(job)).rejects.toThrow("Stored Series search evidence requires review");
          expect(JSON.stringify(reads).includes(huge)).toBe(false);
          expect(await db.selectFrom("series_search_requests").select("updated_at")
            .where("id", "=", added.request.id).executeTakeFirstOrThrow()).toEqual(before);
          expect(await db.selectFrom("jobs").select("id").execute()).toEqual([]);
          expect(await db.selectFrom("series_search_requests").select("id")
            .where("id", "=", added.request.id).where(column, "=", huge as never).execute()).toHaveLength(1);
        } finally { await ctx.cleanup(); }
      });

    for (const variant of ["status", "result", "type", "resource"] as const)
      it(`refuses ${variant} evidence from an invalid follow-up job`, async () => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          await ensureDefaultPolicies(db);
          const added = await fixture(db, 0, "123");
          const engine = new JobEngine(db);
          const id = await engine.enqueue(variant === "type" ? "acquire.search" : variant === "status" ? "series.search" : "series.sync-episodes", null, {
            resourceRef: variant === "resource" ? `series:${randomUUID()}` : `series:${added.id}`,
          });
          const huge = "unused".repeat(20_000);
          await db.updateTable("jobs").set({
            status: variant === "status" ? "unexpected" as "succeeded" : "succeeded",
            result: JSON.stringify({ seasons: 0, episodesAdded: 0, ...(variant === "result" ? { unused: huge } : {}) }),
          }).where("id", "=", id).execute();
          await db.updateTable("series_search_requests").set({
            status: variant === "status" ? "searching" : "syncing",
            job_id: variant === "status" ? id : null,
            sync_job_id: variant === "status" ? null : id,
          }).where("id", "=", added.request.id).execute();
          const reads: unknown[] = [];
          const observed = db.withPlugin({
            transformQuery: ({ node }) => node,
            transformResult: async ({ result }) => { reads.push(result.rows); return result; },
          });
          const service = createSeriesSearchService({ db: observed, engine, authorize: async () => {} });
          const job: JobContext = {
            jobId: randomUUID(), correlationId: "invalid-evidence", payload: null,
            signal: new AbortController().signal,
            withActiveTransaction: (work) => observed.transaction().execute(work),
            setProgress: async () => {}, setPhase: async () => {}, enqueueChild: async () => "unused",
          };
          await service.recover(job);
          const row = await db.selectFrom("series_search_requests").select(["status", "error"])
            .where("id", "=", added.request.id).executeTakeFirstOrThrow();
          expect(row.status).toBe("failed");
          expect(await db.selectFrom("jobs").select("id").execute()).toEqual([{ id }]);
          if (variant === "result") expect(JSON.stringify(reads).includes(huge)).toBe(false);
        } finally { await ctx.cleanup(); }
      });

    for (const operation of ["pending", "unavailable", "empty-dispatch"] as const)
      for (const phase of ["before", "after"] as const)
        it(`rolls back ${operation} when acquisition is denied ${phase} transaction work`, async () => {
          const ctx = await dialect.create();
          try {
            const db = ctx.handle.db;
            await ensureDefaultPolicies(db);
            const added = await fixture(db, 0, operation === "pending" ? "123" : null);
            const jobId = randomUUID();
            if (operation !== "pending") await db.updateTable("series_search_requests")
              .set({ status: "searching", job_id: jobId })
              .where("id", "=", added.request.id).execute();
            const before = await db.selectFrom("series_search_requests").selectAll().execute();
            const jobs = await db.selectFrom("jobs").selectAll().execute();
            let inside = false, checks = 0;
            const service = createSeriesSearchService({ db, engine: new JobEngine(db), authorize: async (exec) => {
              if (inside && (!exec || ++checks === (phase === "before" ? 1 : 2)))
                throw new Error("Synthetic current acquisition denial");
            } });
            const job: JobContext = {
              jobId, correlationId: "admission-race", payload: { requestId: added.request.id },
              signal: new AbortController().signal,
              withActiveTransaction: (work) => db.transaction().execute(async (trx) => {
                inside = true;
                try { return await work(trx); } finally { inside = false; }
              }),
              setProgress: async () => {}, setPhase: async () => {}, enqueueChild: async () => "unused",
            };
            await expect(operation === "empty-dispatch" ? service.dispatch(job) : service.recover(job))
              .rejects.toThrow("Synthetic current acquisition denial");
            expect(await db.selectFrom("series_search_requests").selectAll().execute()).toEqual(before);
            expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
          } finally { await ctx.cleanup(); }
        });

    for (const result of [{ suppressed: true }, { skipped: "series removed" }, null])
      it(`does not treat a successful job without sync evidence as metadata readiness (${JSON.stringify(result)})`, async () => {
        const ctx = await dialect.create();
        const db = ctx.handle.db;
        const engine = new JobEngine(db, { pollMs: 20 });
        try {
          await ensureDefaultPolicies(db);
          const added = await fixture(db, 1, "123");
          const service = createSeriesSearchService({ db, engine, authorize: async () => {} });
          engine.registerHandler("series.search-recover", service.recover);
          engine.registerHandler("series.search", service.dispatch);
          engine.registerHandler("series.sync-episodes", async () => result);
          engine.registerHandler("acquire.search", async () => ({ synthetic: true }));
          const first = await engine.enqueue("series.search-recover", null);
          await engine.start();
          await waitFor(async () => (await engine.get(first))?.status === "succeeded");
          const request = await db
            .selectFrom("series_search_requests")
            .selectAll()
            .where("id", "=", added.request.id)
            .executeTakeFirstOrThrow();
          await waitFor(
            async () => (await engine.get(request.sync_job_id!))?.status === "succeeded"
          );
          const recovery = await engine.enqueue("series.search-recover", null);
          await waitFor(async () => (await engine.get(recovery))?.status === "succeeded");
          const current = await db
            .selectFrom("series_search_requests")
            .selectAll()
            .where("id", "=", added.request.id)
            .executeTakeFirstOrThrow();
          expect(current.status).toBe("failed");
          expect(current.error).toMatch(/sync.*evidence/i);
          expect(await db.selectFrom("series_search_targets").selectAll().execute()).toEqual([]);
        } finally {
          await engine.stop();
          await ctx.cleanup();
        }
      });
    it("commits or rolls back canonical Add and its follow-up intent together", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await expect(
          db.transaction().execute(async (trx) => {
            const id = await new SeriesRepository(trx).create({ title: "Rolled-back Add" });
            await registerSeriesSearchIntent(trx, {
              id: randomUUID(),
              seriesIdentityId: id,
              tmdbId: "123",
              correlationId: "rollback",
            });
            throw new Error("Synthetic Add commit failure");
          })
        ).rejects.toThrow("Synthetic Add commit failure");
        expect(await db.selectFrom("series").selectAll().execute()).toEqual([]);
        expect(await db.selectFrom("series_search_requests").selectAll().execute()).toEqual([]);
        const added = await fixture(db);
        expect(await db.selectFrom("series_search_requests").selectAll().execute()).toEqual([
          added.request,
        ]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("reuses an active request without rewriting the existing canonical Series", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const added = await fixture(db);
        const before = await db.selectFrom("series").selectAll().execute();
        const reused = await db.transaction().execute((trx) =>
          registerSeriesSearchIntent(trx, {
            id: randomUUID(),
            seriesIdentityId: added.id,
            tmdbId: "999",
            correlationId: "retry",
          })
        );
        expect(reused).toEqual(added.request);
        expect(await db.selectFrom("series").selectAll().execute()).toEqual(before);
        const other = await fixture(db);
        await expect(
          db.transaction().execute((trx) =>
            registerSeriesSearchIntent(trx, {
              id: added.request.id,
              seriesIdentityId: other.id,
              tmdbId: null,
              correlationId: "conflict",
            })
          )
        ).rejects.toThrow(/another Series/);
      } finally {
        await ctx.cleanup();
      }
    });

    it("waits for durable sync success before registering scoped acquisition children", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const engine = new JobEngine(db, { pollMs: 20, leaseMs: 30_000 });
      try {
        await ensureDefaultPolicies(db);
        const added = await fixture(db, 0, "123");
        const service = createSeriesSearchService({ db, engine, authorize: async () => {} });
        engine.registerHandler("series.search-recover", service.recover);
        engine.registerHandler("series.search", service.dispatch);
        engine.registerHandler("series.sync-episodes", async () => {
          await new SeriesRepository(db).addEpisode(added.id, {
            seasonNumber: 1,
            episodeNumber: 1,
            airDate: "2020-01-01",
          });
          return { seasons: 1, episodesAdded: 1 };
        });
        const child = vi.fn(async (_job: JobContext) => ({ synthetic: true }));
        engine.registerHandler("acquire.search", child);
        await engine.start();
        const first = await engine.enqueue("series.search-recover", null);
        await waitFor(async () => (await engine.get(first))?.status === "succeeded");
        const syncing = await db
          .selectFrom("series_search_requests")
          .selectAll()
          .where("id", "=", added.request.id)
          .executeTakeFirstOrThrow();
        expect(syncing.status).toBe("syncing");
        expect(syncing.sync_job_id).toBeTruthy();
        expect(child).not.toHaveBeenCalled();
        await waitFor(async () => (await engine.get(syncing.sync_job_id!))?.status === "succeeded");
        await engine.enqueue("series.search-recover", null);
        await waitFor(
          async () =>
            (
              await db
                .selectFrom("series_search_requests")
                .select("status")
                .where("id", "=", added.request.id)
                .executeTakeFirst()
            )?.status === "completed"
        );
        await waitFor(async () => child.mock.calls.length === 1);
        const payload = child.mock.calls[0]![0]?.payload;
        expect(payload).toMatchObject({ seriesSearchRequestId: added.request.id });
      } finally {
        await engine.stop();
        await ctx.cleanup();
      }
    });

    it("dispatches more than fifty missing slots with atomic continuation and completed-child ledger", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const engine = new JobEngine(db, { pollMs: 10, leaseMs: 30_000 });
      try {
        await ensureDefaultPolicies(db);
        await new RepresentationProfileRepository(db).create({
          name: "Required sibling targets",
          domain: "series",
          isDefault: true,
          slots: ["default", "uhd"].map((key) => ({
            key,
            label: key,
            clientTag: key,
            qualityProfileId: null,
            rootFolderId: null,
            required: true,
          })),
        });
        const added = await fixture(db, 53);
        const unrelated = await new SeriesRepository(db).create({ title: "Unrelated" });
        await new SeriesRepository(db).addEpisode(unrelated, {
          seasonNumber: 1,
          episodeNumber: 1,
          airDate: "2020-01-01",
        });
        const service = createSeriesSearchService({ db, engine, authorize: async () => {} });
        engine.registerHandler("series.search-recover", service.recover);
        engine.registerHandler("series.search", service.dispatch);
        engine.registerHandler("acquire.search", async () => ({ synthetic: true }));
        await engine.enqueue("series.search-recover", null);
        await engine.start();
        await waitFor(
          async () =>
            (
              await db
                .selectFrom("series_search_requests")
                .select("status")
                .where("id", "=", added.request.id)
                .executeTakeFirst()
            )?.status === "completed"
        );
        const targets = await db.selectFrom("series_search_targets").selectAll().execute();
        expect(targets).toHaveLength(106);
        expect(new Set(targets.map((target) => target.cursor_key)).size).toBe(106);
        const children = await db
          .selectFrom("jobs")
          .selectAll()
          .where("type", "=", "acquire.search")
          .execute();
        expect(children).toHaveLength(106);
        expect(children.every((child) => child.correlation_id === "synthetic-series-search")).toBe(
          true
        );
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "series.search").execute()
        ).toHaveLength(3);
        await engine.stop();
        // Losing all child job history must not lose the durable registration ledger.
        await db.deleteFrom("jobs").where("type", "=", "acquire.search").execute();
        await db
          .updateTable("series_search_requests")
          .set({ status: "ready", scan_cursor: null, job_id: null })
          .where("id", "=", added.request.id)
          .execute();
        await engine.enqueue("series.search-recover", null);
        await engine.start();
        await waitFor(
          async () =>
            (
              await db
                .selectFrom("series_search_requests")
                .select("status")
                .where("id", "=", added.request.id)
                .executeTakeFirst()
            )?.status === "completed"
        );
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "acquire.search").execute()
        ).toEqual([]);
        expect(await db.selectFrom("series_search_targets").selectAll().execute()).toEqual(targets);
      } finally {
        await engine.stop();
        await ctx.cleanup();
      }
    });

    it("rolls back partial child admission and resumes without duplicates after a synthetic fault", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const engine = new JobEngine(db, { pollMs: 20, leaseMs: 30_000 });
      try {
        await ensureDefaultPolicies(db);
        const added = await fixture(db, 15);
        const service = createSeriesSearchService({ db, engine, authorize: async () => {} });
        engine.registerHandler("series.search-recover", service.recover);
        engine.registerHandler("series.search", service.dispatch);
        const raw = engine.enqueueInTransaction.bind(engine);
        let observations = 0;
        vi.spyOn(engine, "enqueueInTransaction").mockImplementation(
          async (trx, type, payload, options) => {
            if (type === "acquire.search" && ++observations === 6)
              throw new Error("Synthetic mid-page fault");
            return raw(trx, type, payload, options);
          }
        );
        const recovery = await engine.enqueue("series.search-recover", null);
        await engine.start();
        await waitFor(async () => (await engine.get(recovery))?.status === "succeeded");
        await waitFor(async () => observations >= 6);
        expect(await db.selectFrom("series_search_targets").selectAll().execute()).toEqual([]);
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "acquire.search").execute()
        ).toEqual([]);
        await waitFor(
          async () =>
            (
              await db
                .selectFrom("series_search_requests")
                .select("status")
                .where("id", "=", added.request.id)
                .executeTakeFirst()
            )?.status === "completed"
        );
        expect(await db.selectFrom("series_search_targets").selectAll().execute()).toHaveLength(15);
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "acquire.search").execute()
        ).toHaveLength(15);
      } finally {
        await engine.stop();
        await ctx.cleanup();
      }
    });

    it("keeps Add and its intent when admission fails, and creates no acquisition job under denial", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      const engine = new JobEngine(db, { pollMs: 20 });
      try {
        const added = await fixture(db);
        const service = createSeriesSearchService({
          db,
          engine,
          authorize: async () => {
            throw new Error("Synthetic Observe denial");
          },
        });
        engine.registerHandler("series.search-recover", service.recover);
        const recovery = await engine.enqueue("series.search-recover", null, { maxAttempts: 1 });
        await engine.start();
        await waitFor(async () => (await engine.get(recovery))?.status === "failed");
        expect(await db.selectFrom("series").select("identity_id").execute()).toEqual([
          { identity_id: added.id },
        ]);
        expect(await db.selectFrom("series_search_requests").selectAll().execute()).toEqual([
          added.request,
        ]);
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "acquire.search").execute()
        ).toEqual([]);
      } finally {
        await engine.stop();
        await ctx.cleanup();
      }
    });
  });
}
