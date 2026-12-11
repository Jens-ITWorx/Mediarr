import Fastify from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { Observatory } from "@mediarr/indexers";
import { AdultRepository } from "@mediarr/adult";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { PeriodicalRepository } from "@mediarr/periodicals";
import { setAdultEnabled } from "./services/adultScope.js";
import { registerOpsRoutes } from "./routes/ops.js";

describe.each(await testDialects())("onboarding stored readiness [$name]", ({ create }) => {
  let context: TestDbContext;
  let handle: TestDbContext["handle"];
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  beforeAll(async () => {
    context = await create();
    handle = context.handle;
    app.decorateRequest("sessionUser", null);
    app.addHook("onRequest", async (req) => {
      req.sessionUser = {
        id: "owned-admin", username: "owned", role: req.headers["x-fixture-role"] === "user" ? "user" : "admin",
        ...(req.headers["x-fixture-adult"] === "yes" ? { permissions: ["adult"] } : {}),
      };
    });
    registerOpsRoutes(
      app,
      handle.db,
      loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: ".tmp/onboarding-readiness" })
    );
    await app.ready();
  });
  afterAll(async () => {
    try {
      await app.close();
    } finally {
      await context?.cleanup();
    }
  });

  it("reports enabled stored health separately from configuration without testing connections", async () => {
    const stamp = nowIso();
    for (const [id, enabled] of [
      ["untested", 1],
      ["healthy", 1],
      ["failed", 1],
      ["disabled", 0],
      ["old", 1],
    ] as const) {
      await handle.db
        .insertInto("indexers")
        .values({
          id,
          name: id,
          protocol: "torznab",
          enabled,
          priority: 0,
          url: "http://127.0.0.1:1/never-contact",
          api_key: "private-provider-key",
          categories: "[]",
          definition_id: null,
          settings: "{}",
          request_delay_ms: null,
          rate_limit_per_hour: null,
          query_limit_per_day: null,
          grab_limit_per_day: null,
          minimum_seeders: null,
          seed_ratio: null,
          seed_time_minutes: null,
          pack_seed_time_minutes: null,
          proxy: null,
          created_at: stamp,
          updated_at: stamp,
        })
        .execute();
      await handle.db
        .insertInto("download_clients")
        .values({
          id,
          name: id,
          kind: "qbittorrent",
          enabled,
          priority: 0,
          host: "127.0.0.1",
          port: 1,
          use_ssl: 0,
          url_base: null,
          username: null,
          password: "private-client-password",
          api_key: null,
          category: null,
          settings: "{}",
          created_at: stamp,
          updated_at: stamp,
        })
        .execute();
    }
    const obs = new Observatory(handle.db);
    for (const id of ["healthy", "disabled"]) await obs.recordTest(id, { ok: true, durationMs: 1 });
    await obs.recordTest("failed", { ok: false, durationMs: 1, error: "private-provider-key" });
    await obs.recordTest("old", { ok: true, durationMs: 1 });
    await handle.db
      .updateTable("indexer_events")
      .set({ occurred_at: "2000-01-01T00:00:00.000Z" })
      .where("indexer_id", "=", "old")
      .execute();
    expect((await obs.summarize(["old"])).get("old")).toMatchObject({
      state: "untested", evidenceAt: null,
    });
    for (const [id, state] of [
      ["healthy", "healthy"],
      ["disabled", "healthy"],
      ["failed", "failed"],
      ["old", "healthy"],
    ] as const)
      await handle.db
        .insertInto("download_client_health")
        .values({
          client_id: id,
          state,
          version: null,
          last_test_at: id === "old" ? "2000-01-01T00:00:00.000Z" : stamp,
          last_ok_at: null,
          last_error: "private-client-password",
          job_count: null,
          updated_at: stamp,
        })
        .execute();
    const before = await handle.db.selectFrom("indexer_events").selectAll().execute();
    const response = await app.inject({ method: "GET", url: "/system/onboarding" });
    expect(response.statusCode).toBe(200);
    expect(response.json().steps).toMatchObject({ indexers: 5, downloadClients: 5 });
    expect(response.json().readiness).toMatchObject({
      indexers: { configured: 5, enabled: 4, usable: 1, untested: 1, failed: 1, stale: 1 },
      downloadClients: { configured: 5, enabled: 4, usable: 1, untested: 1, failed: 1, stale: 1 },
    });
    expect(response.json().readiness.indexers.lastEvidenceAt).toBeTruthy();
    expect(response.json().readiness.downloadClients.lastEvidenceAt).toBe(stamp);
    expect(response.body).not.toMatch(/private-provider-key|private-client-password|never-contact/);
    expect(await handle.db.selectFrom("indexer_events").selectAll().execute()).toEqual(before);
  });

  it("counts additional library domains and preserves the explicit Adult permission boundary", async () => {
    const read = (headers: Record<string, string> = {}) =>
      app.inject({ method: "GET", url: "/system/onboarding", headers });
    const libraryItems = (body: { json(): { steps: { libraryItems: number } } }) => body.json().steps.libraryItems;
    const before = await read();
    expect(before.statusCode).toBe(200);
    await new PeriodicalRepository(handle.db).createPublication({
      feedUrl: "https://fixture.invalid/periodical-rss", monitored: true,
      meta: { title: "Test periodical", publisher: null, description: null, language: null },
    });
    const audiobooks = new AudiobookRepository(handle.db);
    const author = await audiobooks.findOrCreateAuthor({ name: "Test audiobook author" });
    const workIdentityId = await audiobooks.findOrCreateWork(author, { title: "Test audiobook work" });
    await audiobooks.createEdition({ workIdentityId });
    const withPublicItems = await read();
    expect(libraryItems(withPublicItems)).toBe(libraryItems(before) + 3);
    await new AdultRepository(handle.db).createItem({ kind: "scene", title: "Private setup witness" });
    const authorised = { "x-fixture-adult": "yes" };
    expect(libraryItems(await read(authorised))).toBe(libraryItems(withPublicItems));
    await setAdultEnabled(handle.db, true);
    expect((await read()).json()).toEqual(withPublicItems.json());
    const visible = await read(authorised);
    expect(libraryItems(visible)).toBe(libraryItems(withPublicItems) + 1);
    expect(visible.headers["cache-control"]).toContain("no-store");
    expect(visible.body).not.toContain("Private setup witness");
    expect((await read({ ...authorised, "x-fixture-role": "user" })).statusCode).toBe(403);
  });
});
