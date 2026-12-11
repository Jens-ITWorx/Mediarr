import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** P0F slice 2 — the Prowlarr comparison route runs under Observe and stores a secret-free report. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let donor: Server;
let donorUrl: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-prowlarr-"));
  donor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.headers["x-api-key"] !== "prowlarr-key") {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    switch (url.pathname) {
      case "/api/v1/system/status":
        return res.end(JSON.stringify({ version: "2.1.3" }));
      case "/api/v1/indexer":
        return res.end(
          JSON.stringify([
            {
              id: 1,
              name: "1337x",
              enable: true,
              protocol: "torrent",
              privacy: "public",
              priority: 25,
              tags: [],
              capabilities: { categories: [] },
              supportsSearch: true,
            },
            {
              id: 2,
              name: "Other",
              enable: true,
              protocol: "torrent",
              privacy: "private",
              priority: 25,
              tags: [],
              capabilities: { categories: [] },
              supportsSearch: true,
            },
          ])
        );
      case "/api/v1/indexerstatus":
      case "/api/v1/appprofile":
      case "/api/v1/tag":
        return res.end("[]");
      default:
        res.statusCode = 404;
        return res.end();
    }
  });
  await new Promise<void>((r) => donor.listen(0, "127.0.0.1", r));
  const addr = donor.address();
  donorUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: config });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  // a Mediarr indexer that is Prowlarr endpoint #1 (as the Sonarr migration produced)
  await app.inject({
    method: "PUT",
    url: "/api/v1/operations/mode",
    headers: { cookie },
    payload: { mode: "normal" },
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/indexers",
    headers: { cookie },
    payload: {
      name: "1337x (Prowlarr)",
      protocol: "torznab",
      url: `${donorUrl}/1/api`,
      apiKey: "x",
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  await app.inject({
    method: "PUT",
    url: "/api/v1/operations/mode",
    headers: { cookie },
    payload: { mode: "deny_all" },
  });
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((r) => donor.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

describe("Prowlarr comparison route", () => {
  it("compares under DENY_ALL, stores an indexers-preview report and leaks no key", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/migration/prowlarr/reconcile",
      headers: { cookie },
      payload: { url: donorUrl, apiKey: "prowlarr-key" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      reportId: string;
      report: {
        counts: Record<string, number>;
        matched: { name: string; mediarrState: string | null }[];
        missingInMediarr: { name: string }[];
      };
    };
    expect(body.report.counts).toMatchObject({
      prowlarr: 2,
      mediarr: 1,
      matched: 1,
      missingInMediarr: 1,
      extraInMediarr: 0,
    });
    expect(body.report.matched[0]).toMatchObject({ name: "1337x", mediarrState: "untested" });
    expect(body.report.missingInMediarr[0]!.name).toBe("Other");
    expect(res.body).not.toContain("prowlarr-key");
    const stored = await dbCtx.handle.db
      .selectFrom("migration_reports")
      .select(["mode", "source_app", "plan"])
      .where("id", "=", body.reportId)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ mode: "indexers-preview", source_app: "prowlarr" });
    expect(stored.plan).not.toContain("prowlarr-key");
  });

  it("ST120: takes over a reviewed Prowlarr-only indexer, refused under DENY_ALL and never twice", async () => {
    const compared = await app.inject({
      method: "POST",
      url: "/api/v1/migration/prowlarr/reconcile",
      headers: { cookie },
      payload: { url: donorUrl, apiKey: "prowlarr-key" },
    });
    const reportId = (compared.json() as { reportId: string }).reportId;
    const takeover = (prowlarrIds: number[], id = reportId) =>
      app.inject({
        method: "POST",
        url: "/api/v1/migration/prowlarr/takeover",
        headers: { cookie },
        payload: { reportId: id, url: donorUrl, apiKey: "prowlarr-key", prowlarrIds },
      });
    // the Observe profile (deny all side effects) refuses the apply centrally
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: new Date().toISOString() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    const denied = await takeover([2]);
    expect([403, 503]).toContain(denied.statusCode);
    expect(await dbCtx.handle.db.selectFrom("indexers").select("id").execute()).toHaveLength(1);
    await dbCtx.handle.db
      .updateTable("app_settings")
      .set({ value: "0" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();

    await app.inject({
      method: "PUT",
      url: "/api/v1/operations/mode",
      headers: { cookie },
      payload: { mode: "normal" },
    });
    // an indexer that was not part of the reviewed comparison is refused
    expect((await takeover([1, 2])).statusCode).toBe(409);
    const applied = await takeover([2]);
    expect(applied.statusCode, applied.body).toBe(200);
    const result = applied.json() as { reportId: string; created: { name: string }[]; refused: unknown[] };
    expect(result.created.map((item) => item.name)).toEqual(["Other (Prowlarr)"]);
    expect(applied.body).not.toContain("prowlarr-key");
    const row = await dbCtx.handle.db
      .selectFrom("indexers")
      .select(["name", "protocol", "url", "api_key", "enabled"])
      .where("name", "=", "Other (Prowlarr)")
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ protocol: "torznab", url: `${donorUrl}/2/api`, enabled: 1 });
    const stored = await dbCtx.handle.db
      .selectFrom("migration_reports")
      .select(["mode", "plan", "result"])
      .where("id", "=", result.reportId)
      .executeTakeFirstOrThrow();
    expect(stored.mode).toBe("indexers-apply");
    expect(`${stored.plan}${stored.result}`).not.toContain("prowlarr-key");
    // the same reviewed report cannot create it twice: the live re-plan sees it already exists
    const again = await takeover([2]);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ created: [], refused: [{ prowlarrId: 2, reason: "already_in_mediarr" }] });
    await app.inject({
      method: "PUT",
      url: "/api/v1/operations/mode",
      headers: { cookie },
      payload: { mode: "deny_all" },
    });
  });
});
