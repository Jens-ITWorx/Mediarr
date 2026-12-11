import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AcquisitionExclusionRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

for (const dialect of await testDialects()) {
  async function withApp(
    work: (fixture: {
      db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
      runtime: ReturnType<typeof createRuntime>;
      api: (
        method: "GET" | "POST",
        url: string,
        payload?: object
      ) => Promise<LightMyRequestResponse>;
    }) => Promise<void>,
    reads?: unknown[]
  ) {
    const ctx = await dialect.create();
    const db = reads ? ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => { reads.push(result.rows); return result; },
    }) : ctx.handle.db;
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-series-search-routes-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DB_DRIVER: ctx.handle.driver,
      MEDIARR_DB_POSTGRES_URL: "postgres://unused/fixture",
    });
    const runtime = createRuntime(db, { dataDir: dir, pollMs: 20, appConfig: config });
    const app = await buildApp({
      config,
      dbHandle: { ...ctx.handle, db },
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    try {
      await app.ready();
      await ensureDefaultPolicies(ctx.handle.db);
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((value) => value.name === "mediarr_session")!.value}`;
      await work({
        db,
        runtime,
        api: (method, url, payload) =>
          app.inject({
            method,
            url: `/api/v1${url}`,
            headers: { cookie },
            ...(payload ? { payload } : {}),
          }),
      });
    } finally {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  describe(`Whole-Series Add/search routes [${dialect.name}]`, () => {
    it("rolls back Add when Observe is enabled during final Add authorization", async () => {
      await withApp(async ({ db, runtime, api }) => {
        const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
        let checks = 0;
        vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (exec, op) => {
          const grant = await authorize(exec, op);
          if (op === "library.series.add" && ++checks === 2)
            await exec.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
              .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "1" })).execute();
          return grant;
        });
        const response = await api("POST", "/series", { title: "Last admission Observe", searchRequestId: randomUUID() });
        expect(response.statusCode, response.body).toBe(503);
        expect(await db.selectFrom("series").select("identity_id").execute()).toEqual([]);
        expect(await db.selectFrom("series_search_requests").select("id").execute()).toEqual([]);
        expect(await db.selectFrom("jobs").select("id").execute()).toEqual([]);
      });
    });

    it("retains Add but requires explicit search retry when paused at final Add authorization", async () => {
      await withApp(async ({ db, runtime, api }) => {
        const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
        let checks = 0;
        vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (exec, op) => {
          const grant = await authorize(exec, op);
          if (op === "library.series.add" && ++checks === 2)
            await exec.updateTable("app_settings").set({ value: "paused" }).where("key", "=", "runtime.mode").execute();
          return grant;
        });
        const requestId = randomUUID();
        const response = await api("POST", "/series", { title: "Last admission pause", searchRequestId: requestId });
        expect(response.statusCode).toBe(201);
        expect(response.json().seriesSearch.state).toBe("failed");
        expect(await db.selectFrom("series").select("identity_id").execute()).toHaveLength(1);
        expect(await db.selectFrom("series_search_requests").select("status").where("id", "=", requestId).execute())
          .toEqual([{ status: "failed" }]);
        expect(await db.selectFrom("jobs").select("id").where("type", "=", "series.search-recover").execute()).toEqual([]);
      });
    });

    it("refuses an oversized stored provider alias before driver hydration", async () => {
      const reads: unknown[] = [];
      const huge = "9".repeat(120_000);
      await withApp(async ({ db, api }) => {
        const added = (await api("POST", "/series", { title: "Bounded provider identity", tmdbId: "123" })).json();
        await db.updateTable("external_aliases").set({ value: huge }).where("identity_id", "=", added.id).execute();
        reads.length = 0;
        const response = await api("POST", `/series/${added.id}/search-requests`, { requestId: randomUUID() });
        expect(response.statusCode).toBe(409);
        expect(JSON.stringify(reads).includes(huge)).toBe(false);
        expect(await db.selectFrom("series_search_requests").select("id").execute()).toEqual([]);
        expect(await db.selectFrom("jobs").select("id").where("type", "=", "series.search-recover").execute()).toEqual([]);
      }, reads);
    });

    for (const fence of ["role", "observe", "paused"] as const)
      it(`rechecks Add/search after ${fence} changes during search preflight`, async () => {
        await withApp(async ({ db, runtime, api }) => {
          const authorize = runtime.mutationGuard.authorize.bind(runtime.mutationGuard);
          let flipped = false;
          vi.spyOn(runtime.mutationGuard, "authorize").mockImplementation(async (op, risk) => {
            const decision = await authorize(op, risk);
            if (op === "series.search" && decision.allowed && !flipped) {
              flipped = true;
              if (fence === "role") await db.updateTable("users").set({ role: "user" }).execute();
              else if (fence === "observe") await runtime.mode.setObserve(true);
              else await runtime.mode.set("paused");
            }
            return decision;
          });
          const response = await api("POST", "/series", { title: "Add admission race", searchRequestId: randomUUID() });
          expect(flipped).toBe(true);
          if (fence === "paused") {
            expect(response.statusCode).toBe(201);
            expect(response.json().seriesSearch.state).toBe("failed");
          } else {
            expect(response.statusCode).toBe(fence === "role" ? 403 : 503);
            expect(await db.selectFrom("series").select("identity_id").execute()).toEqual([]);
            expect(await db.selectFrom("series_search_requests").select("id").execute()).toEqual([]);
          }
          expect(await db.selectFrom("jobs").select("id").where("type", "=", "series.search-recover").execute()).toEqual([]);
        });
      });

    for (const action of ["start", "retry"] as const)
      for (const fence of ["role", "disabled", "observe"] as const)
        it(`refuses ${action} after ${fence} changes during admission`, async () => {
          await withApp(async ({ db, runtime, api }) => {
            const added = (await api("POST", "/series", { title: "Admission race" })).json();
            const requestId = randomUUID();
            let url = `/series/${added.id}/search-requests`;
            let payload: object = { requestId };
            if (action === "retry") {
              expect((await api("POST", url, payload)).statusCode).toBe(200);
              await db.updateTable("series_search_requests").set({ status: "failed" })
                .where("id", "=", requestId).execute();
              const row = await db.selectFrom("series_search_requests").select("updated_at")
                .where("id", "=", requestId).executeTakeFirstOrThrow();
              url += `/${requestId}/retry`;
              payload = { expectedUpdatedAt: row.updated_at };
            }
            const before = await db.selectFrom("series_search_requests").selectAll().execute();
            const jobs = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
            const authorize = runtime.effectBroker.authorize.bind(runtime.effectBroker);
            let flipped = false;
            vi.spyOn(runtime.effectBroker, "authorize").mockImplementation(async (effect, op) => {
              const grant = await authorize(effect, op);
              if (op === "series.search" && grant.granted && !flipped) {
                flipped = true;
                if (fence === "role") await db.updateTable("users").set({ role: "user" }).execute();
                else if (fence === "disabled") await db.updateTable("users").set({ disabled_at: nowIso() }).execute();
                else await runtime.mode.setObserve(true);
              }
              return grant;
            });
            const response = await api("POST", url, payload);
            expect(flipped).toBe(true);
            expect(response.statusCode).toBe(fence === "observe" ? 503 : 403);
            expect(await db.selectFrom("series_search_requests").selectAll().execute()).toEqual(before);
            expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(jobs);
          });
        });

    for (const fence of ["monitoring", "exclusion"] as const)
      it(`revalidates current ${fence} before executing a governed child search`, async () => {
        await withApp(async ({ db, runtime, api }) => {
          const policy = runtime.governor.policy();
          runtime.governor.setPolicy({
            ...policy,
            workloads: {
              ...policy.workloads,
              "new-release": { ...policy.workloads["new-release"], concurrency: 0 },
            },
          });
          const added = (
            await api("POST", "/series", {
              title: "Delayed child fixture",
              searchRequestId: randomUUID(),
              episodes: [{ season: 1, episode: 1, airDate: "2020-01-01" }],
            })
          ).json();
          await runtime.engine.start();
          let childId: string | undefined;
          for (let attempt = 0; attempt < 400; attempt++) {
            childId = (
              await db
                .selectFrom("series_search_targets")
                .select("job_id")
                .where("request_id", "=", added.seriesSearch.requestId)
                .executeTakeFirst()
            )?.job_id;
            if (childId) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(childId).toBeDefined();
          expect((await runtime.engine.get(childId!))?.status).toBe("queued");
          if (fence === "monitoring")
            await db
              .updateTable("series")
              .set({ monitored: 0 })
              .where("identity_id", "=", added.id)
              .execute();
          else
            await new AcquisitionExclusionRepository(db).record({
              scopeType: "item",
              resourceRef: `series:${added.id}`,
              title: "Held Series",
              reason: "Synthetic delayed exclusion",
            });
          runtime.governor.setPolicy(policy);
          for (let attempt = 0; attempt < 400; attempt++) {
            if ((await runtime.engine.get(childId!))?.status === "succeeded") break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          const child = await runtime.engine.get(childId!);
          expect(child?.status).toBe("succeeded");
          expect(JSON.parse(child!.result!)).toEqual({
            grabbed: false,
            suppressed: "Series search target is no longer current or wanted",
          });
          expect(await db.selectFrom("search_attempts").select("id").execute()).toEqual([]);
          expect(await db.selectFrom("series_search_targets").select("job_id").execute()).toEqual([
            { job_id: childId },
          ]);
        });
      });
    it("retains a denied Add/search identity across lost responses and requires an explicit authorized retry", async () => {
      await withApp(async ({ db, runtime, api }) => {
        await runtime.mode.set("paused");
        expect(await runtime.mode.get()).toBe("paused");
        const body = {
          title: "Denied manual search",
          searchRequestId: randomUUID(),
          episodes: [{ season: 1, episode: 1, airDate: "2020-01-01" }],
        };
        const first = await api("POST", "/series", body);
        expect(first.statusCode).toBe(201);
        const replay = await api("POST", "/series", body);
        expect(replay.statusCode).toBe(200);
        expect(replay.json().id).toBe(first.json().id);
        expect(await db.selectFrom("series").select("identity_id").execute()).toHaveLength(1);
        const request = await db
          .selectFrom("series_search_requests")
          .selectAll()
          .where("id", "=", body.searchRequestId)
          .executeTakeFirstOrThrow();
        expect(request.status).toBe("failed");
        expect(first.json().seriesSearch.reason).toMatch(/paused/i);
        expect(
          await db
            .selectFrom("jobs")
            .select("id")
            .where("type", "in", ["series.search", "series.search-recover", "acquire.search"])
            .execute()
        ).toEqual([]);
        await runtime.mode.set("normal");
        expect((await api("POST", "/series", body)).json().seriesSearch.state).toBe("failed");
        expect(
          await db
            .selectFrom("jobs")
            .select("id")
            .where("type", "=", "series.search-recover")
            .execute()
        ).toEqual([]);
        expect(
          (
            await api("POST", `/series/${first.json().id}/search-requests/${request.id}/retry`, {
              expectedUpdatedAt: request.updated_at,
            })
          ).statusCode
        ).toBe(200);
        expect(
          (
            await db
              .selectFrom("series_search_requests")
              .select("status")
              .where("id", "=", request.id)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("ready");
      });
    });

    it("preserves Add and its intent on failed admission and safely replays a lost-response request", async () => {
      await withApp(async ({ db, runtime, api }) => {
        const raw = runtime.engine.enqueue.bind(runtime.engine);
        const fault = vi
          .spyOn(runtime.engine, "enqueue")
          .mockImplementation(async (type, payload, options) => {
            if (type === "series.search-recover") throw new Error("Synthetic admission outage");
            return raw(type, payload, options);
          });
        const body = {
          title: "Synthetic manual Add",
          searchRequestId: randomUUID(),
          episodes: [{ season: 1, episode: 1, airDate: "2020-01-01" }],
        };
        const first = await api("POST", "/series", body);
        expect(first.statusCode).toBe(201);
        const added = first.json();
        expect(added.seriesSearch).toMatchObject({
          status: "scheduled",
          requestId: body.searchRequestId,
          state: "ready",
        });
        expect(await db.selectFrom("series_search_requests").select("id").execute()).toEqual([
          { id: body.searchRequestId },
        ]);
        expect(
          await db
            .selectFrom("jobs")
            .select("id")
            .where("type", "=", "series.search-recover")
            .execute()
        ).toEqual([]);
        fault.mockRestore();
        const replay = await api("POST", "/series", { ...body, monitored: false });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toMatchObject({ id: added.id, existed: true });
        expect(
          await db.selectFrom("series").select(["identity_id", "monitored"]).execute()
        ).toEqual([{ identity_id: added.id, monitored: 1 }]);
        expect(await db.selectFrom("episodes").select("identity_id").execute()).toHaveLength(1);
      });
    });

    it("searches a known provider identity without replacing its existing monitoring or metadata", async () => {
      await withApp(async ({ db, api }) => {
        const initial = await api("POST", "/series", {
          title: "Canonical existing",
          tmdbId: "654321",
          monitored: false,
          monitorMode: "none",
          seriesType: "anime",
        });
        expect(initial.statusCode).toBe(201);
        const before = await db.selectFrom("series").selectAll().execute();
        const requested = await api("POST", "/series", {
          title: "Must not replace",
          tmdbId: "654321",
          monitored: true,
          monitorMode: "all",
          seriesType: "standard",
          searchRequestId: randomUUID(),
        });
        expect(requested.statusCode).toBe(200);
        expect(requested.json()).toMatchObject({
          id: initial.json().id,
          existed: true,
          seriesSearch: { status: "scheduled", state: "pending" },
        });
        expect(await db.selectFrom("series").selectAll().execute()).toEqual(before);
      });
    });

    it("keeps active status visible across history paging and fences an explicit preparation retry", async () => {
      await withApp(async ({ db, api }) => {
        const added = (await api("POST", "/series", { title: "Search status fixture" })).json();
        const requested = await api("POST", `/series/${added.id}/search-requests`, {
          requestId: randomUUID(),
        });
        expect(requested.statusCode).toBe(200);
        const original = await db
          .selectFrom("series_search_requests")
          .selectAll()
          .executeTakeFirstOrThrow();
        for (let index = 0; index < 12; index++)
          await db
            .insertInto("series_search_requests")
            .values({
              ...original,
              id: randomUUID(),
              status: "failed",
              created_at: new Date(Date.now() + (index + 1) * 1000).toISOString(),
            })
            .execute();
        const status = await api("GET", `/series/${added.id}/search-requests`);
        expect(status.json().requests).toHaveLength(10);
        expect(status.json().requests[0].id).toBe(original.id);
        await db
          .updateTable("series_search_requests")
          .set({ status: "failed" })
          .where("id", "=", original.id)
          .execute();
        const path = `/series/${added.id}/search-requests/${original.id}/retry`;
        expect(
          (await api("POST", path, { expectedUpdatedAt: "2000-01-01T00:00:00.000Z" })).statusCode
        ).toBe(409);
        expect(
          (await api("POST", path, { expectedUpdatedAt: original.updated_at })).statusCode
        ).toBe(200);
        expect(
          (
            await db
              .selectFrom("series_search_requests")
              .select("status")
              .where("id", "=", original.id)
              .executeTakeFirst()
          )?.status
        ).toBe("ready");
      });
    });

    it("denies start/retry in Observe and suppresses a pre-admitted recovery at execution", async () => {
      await withApp(async ({ db, runtime, api }) => {
        const added = (
          await api("POST", "/series", {
            title: "Mode flip fixture",
            searchRequestId: randomUUID(),
            episodes: [{ season: 1, episode: 1, airDate: "2020-01-01" }],
          })
        ).json();
        const recovery = await db
          .selectFrom("jobs")
          .select("id")
          .where("type", "=", "series.search-recover")
          .executeTakeFirstOrThrow();
        await runtime.mode.setObserve(true);
        await runtime.engine.start();
        for (let attempt = 0; attempt < 400; attempt++) {
          if ((await runtime.engine.get(recovery.id))?.status === "succeeded") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const job = await runtime.engine.get(recovery.id);
        expect(job?.status).toBe("succeeded");
        expect(JSON.parse(job!.result!)).toMatchObject({ suppressed: true });
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "acquire.search").execute()
        ).toEqual([]);
        const status = await api("GET", `/series/${added.id}/search-requests`);
        expect(status.statusCode).toBe(200);
        expect(
          (await api("POST", `/series/${added.id}/search-requests`, { requestId: randomUUID() }))
            .statusCode
        ).toBe(503);
        expect(
          (
            await api(
              "POST",
              `/series/${added.id}/search-requests/${added.seriesSearch.requestId}/retry`,
              { expectedUpdatedAt: nowIso() }
            )
          ).statusCode
        ).toBe(503);
      });
    });
  });
}
