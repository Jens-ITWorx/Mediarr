import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type DownloadClientObservedJobsTable, type Selectable } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { registerDownloadClientRoutes } from "./routes/downloadClients.js";
import type { Runtime } from "./services/runtime.js";

const now = "2026-10-09T12:00:00.000Z";
type QueueResponse = {
  jobs: { id: string; sizeBytes: number | null }[];
  total: number;
  counts: {
    byClient: Record<string, number>;
    byState: Record<string, number>;
    byOwnership: Record<string, number>;
  };
};

for (const dialect of await testDialects())
  describe(`observed download size sorting [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let app: ReturnType<typeof Fastify>;

    beforeEach(async () => {
      ctx = await dialect.create();
      app = Fastify();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      const runtime = new Proxy({} as Runtime, {
        get(_target, property) {
          throw new Error(`Observed listing must not access runtime.${String(property)}`);
        },
      });
      registerDownloadClientRoutes(app, ctx.handle.db, runtime);
      await app.ready();
      for (const id of ["enabled", "other", "disabled"]) {
        await ctx.handle.db
          .insertInto("download_clients")
          .values({
            id,
            name: id,
            kind: "deluge",
            enabled: id === "disabled" ? 0 : 1,
            priority: 0,
            host: "fixture.invalid",
            port: 8112,
            use_ssl: 0,
            url_base: null,
            username: null,
            password: null,
            api_key: null,
            category: null,
            settings: "{}",
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
    });

    afterEach(async () => {
      await app.close();
      await ctx.cleanup();
    });

    async function job(
      id: string,
      size: number | null,
      extra: Partial<Selectable<DownloadClientObservedJobsTable>> = {}
    ) {
      await ctx.handle.db
        .insertInto("download_client_observed_jobs")
        .values({
          id,
          client_id: "enabled",
          external_id: id,
          name: id,
          size_bytes: size,
          state: "downloading",
          progress: 0.5,
          seeding: 0,
          ownership: "donor",
          downloaded_bytes: null,
          uploaded_bytes: null,
          ratio: null,
          category: null,
          tags: null,
          save_path: null,
          content_path: null,
          error_message: null,
          grab_id: null,
          first_seen_at: now,
          last_seen_at: now,
          gone_at: null,
          ...extra,
        })
        .execute();
    }

    async function list(query = ""): Promise<QueueResponse> {
      const response = await app.inject({
        method: "GET",
        url: `/download-clients/observed${query}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json() as QueueResponse;
    }

    for (const order of ["asc", "desc"] as const) {
      it(`sorts numeric bytes ${order}, retaining zero and putting null/negative sizes last by name/id`, async () => {
        await job("unknown-b", null, { name: "Unknown" });
        await job("unknown-a", -1, { name: "Unknown" });
        await job("unknown-z", -99, { name: "Alpha unknown" });
        await job("hundred", 100);
        await job("zero", 0);
        await job("ten-z", 10, { name: "Alpha" });
        await job("ten-b", 10, { name: "Tie" });
        await job("ten-a", 10, { name: "Tie" });
        await job("large", 8_000_000_000);
        const tens = ["ten-z", "ten-a", "ten-b"];
        const known =
          order === "asc"
            ? ["zero", ...tens, "hundred", "large"]
            : ["large", "hundred", ...tens, "zero"];
        const result = await list(`?sort=size&order=${order}`);
        expect(result.jobs.map((row) => row.id)).toEqual([
          ...known,
          "unknown-z",
          "unknown-a",
          "unknown-b",
        ]);
        expect(result.jobs.find((row) => row.id === "large")?.sizeBytes).toBe(8_000_000_000);
        expect(result.total).toBe(9);
      });

      it(`orders before limit/offset across 200-row pages ${order}`, async () => {
        for (let i = 204; i >= 0; i--) {
          await job(`job-${String(i).padStart(3, "0")}`, i, {
            last_seen_at: new Date(Date.parse(now) - i * 1000).toISOString(),
          });
        }
        const first = await list(`?sort=size&order=${order}&limit=200&offset=0`);
        const second = await list(`?sort=size&order=${order}&limit=200&offset=200`);
        expect(first.jobs).toHaveLength(200);
        expect(second.jobs).toHaveLength(5);
        expect(first.total).toBe(205);
        expect(second.total).toBe(205);
        const expected = Array.from({ length: 205 }, (_, i) => i);
        if (order === "desc") expected.reverse();
        expect([...first.jobs, ...second.jobs].map((row) => row.sizeBytes)).toEqual(expected);
        expect((await list(`?sort=size&order=${order}&limit=200&offset=205`)).jobs).toEqual([]);
      });
    }

    it("defaults to recent descending and honors explicit recent ascending with stable ties", async () => {
      await job("new-b", 0, { name: "Same" });
      await job("old", 100, { last_seen_at: "2026-10-08T12:00:00.000Z" });
      await job("new-a", 50, { name: "Same" });
      await job("new-z", 200, { name: "Alpha" });
      expect((await list()).jobs.map((row) => row.id)).toEqual(["new-z", "new-a", "new-b", "old"]);
      expect((await list("?sort=recent&order=asc")).jobs.map((row) => row.id)).toEqual([
        "old",
        "new-z",
        "new-a",
        "new-b",
      ]);
      expect((await list("?sort=size")).jobs.map((row) => row.id)).toEqual([
        "new-z",
        "old",
        "new-a",
        "new-b",
      ]);
    });

    it("preserves filters, global live counts and explicit gone history without writes or runtime calls", async () => {
      await job("small", 10);
      await job("large", 80);
      await job("paused", 90, { state: "paused" });
      await job("owned", 100, { ownership: "mediarr" });
      await job("other-client", 200, { client_id: "other" });
      await job("gone", 300, { gone_at: now });
      await job("disabled-job", 400, { client_id: "disabled" });
      const snapshot = async () => ({
        jobs: await ctx.handle.db
          .selectFrom("download_client_observed_jobs")
          .selectAll()
          .orderBy("id")
          .execute(),
        clients: await ctx.handle.db
          .selectFrom("download_clients")
          .selectAll()
          .orderBy("id")
          .execute(),
        health: await ctx.handle.db.selectFrom("download_client_health").selectAll().execute(),
      });
      const before = await snapshot();
      if (dialect.name === "sqlite") await sql`pragma query_only = on`.execute(ctx.handle.db);
      try {
        const result = await list(
          "?sort=size&order=desc&clientId=enabled&state=downloading&ownership=donor&limit=1&offset=1"
        );
        expect(result.jobs.map((row) => row.id)).toEqual(["small"]);
        expect(result.total).toBe(2);
        expect(result.counts).toEqual({
          byClient: { enabled: 4, other: 1 },
          byState: { downloading: 4, paused: 1 },
          byOwnership: { donor: 4, mediarr: 1 },
        });
        const live = await list("?sort=size&order=desc");
        expect(live.total).toBe(5);
        expect(live.jobs.map((row) => row.id)).not.toContain("gone");
        expect(live.jobs.map((row) => row.id)).not.toContain("disabled-job");
        const history = await list("?sort=size&includeGone=true");
        expect(history.total).toBe(7);
        expect(history.jobs.slice(0, 2).map((row) => row.id)).toEqual(["disabled-job", "gone"]);
        expect(history.counts).toEqual(result.counts);
        expect(await snapshot()).toEqual(before);
      } finally {
        if (dialect.name === "sqlite") await sql`pragma query_only = off`.execute(ctx.handle.db);
      }
    });

    it.each(["sort=title", "order=sideways", "limit=501", "offset=-1"])(
      "rejects invalid query %s",
      async (query) => {
        const response = await app.inject({
          method: "GET",
          url: `/download-clients/observed?${query}`,
        });
        expect(response.statusCode).toBe(400);
      }
    );
  });
