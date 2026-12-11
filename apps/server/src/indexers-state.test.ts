import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * P0F — the indexer list reports semantic states from evidence: a freshly added indexer is
 * `untested`; a connection test (single or Test All) records evidence and flips the state to
 * `healthy` or `degraded`; a switched-off indexer is `disabled`. Filters and sorts are server-side.
 */
const CAPS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<caps><searching><search available="yes" supportedParams="q"/></searching>
<categories><category id="2000" name="Movies"/></categories></caps>`;

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-idxstate-"));
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/broken")) {
      res.statusCode = 503;
      return res.end("upstream down");
    }
    res.setHeader("content-type", "application/xml");
    if (url.pathname === "/empty/rss") return res.end("<rss version='2.0'><channel><title>Empty feed</title></channel></rss>");
    if (url.pathname === "/html/rss") return res.end("<html><title>Login</title></html>");
    res.end(CAPS_XML);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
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
  // connection tests reach the indexer → gated under Observe; this suite runs in normal mode
  const mode = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/mode",
    headers: { cookie },
    payload: { mode: "normal" },
  });
  expect(mode.statusCode).toBe(200);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

const api = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
  const options: InjectOptions = { method, url: `/api/v1${url}`, headers: { cookie } };
  if (payload !== undefined) options.payload = payload as Record<string, unknown>;
  return app.inject(options);
};

interface Row {
  id: string;
  name: string;
  enabled: boolean;
  state: string;
  lastSuccessAt: string | null;
  lastError: string | null;
  searches24h: number;
}

describe("indexer semantic states (route)", () => {
  it("new indexers are untested; tests record evidence; disabled is reported as such", async () => {
    const good = (
      await api("POST", "/indexers", {
        name: "Good",
        protocol: "torznab",
        url: `${baseUrl}/good/api`,
      })
    ).json() as { id: string };
    const broken = (
      await api("POST", "/indexers", {
        name: "Broken",
        protocol: "torznab",
        url: `${baseUrl}/broken/api`,
      })
    ).json() as { id: string };
    const off = (
      await api("POST", "/indexers", {
        name: "Off",
        protocol: "torznab",
        url: `${baseUrl}/off/api`,
      })
    ).json() as { id: string };
    await dbCtx.handle.db
      .updateTable("indexers")
      .set({ enabled: 0 })
      .where("id", "=", off.id)
      .execute();

    let list = (await api("GET", "/indexers")).json() as {
      indexers: Row[];
      total: number;
      counts: Record<string, number>;
    };
    expect(list.total).toBe(3);
    expect(Object.fromEntries(list.indexers.map((i) => [i.name, i.state]))).toEqual({
      Good: "untested",
      Broken: "untested",
      Off: "disabled",
    });
    expect(list.counts).toEqual({ untested: 2, disabled: 1 });

    // single test → evidence
    const ok = await api("POST", `/indexers/${good.id}/test`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ok).toBe(true);
    const fail = await api("POST", `/indexers/${broken.id}/test`);
    expect(fail.json().ok).toBe(false);

    list = (await api("GET", "/indexers?sort=state")).json() as {
      indexers: Row[];
      total: number;
      counts: Record<string, number>;
    };
    const byName = Object.fromEntries(list.indexers.map((i) => [i.name, i]));
    expect(byName.Good).toMatchObject({ state: "healthy" });
    expect(byName.Good!.lastSuccessAt).not.toBeNull();
    expect(byName.Broken).toMatchObject({ state: "degraded" });
    expect(byName.Broken!.lastError).toMatch(/503|upstream/);
    expect(byName.Off).toMatchObject({ state: "disabled" });
    // sort=state puts the worst first, healthy last
    expect(list.indexers.map((i) => i.name)).toEqual(["Broken", "Off", "Good"]);

    const health = (await api("GET", `/indexers/${good.id}/health`)).json();
    expect(health).toMatchObject({ state: "healthy", lastTestOk: true });
    expect(health.lastTestAt).not.toBeNull();

    // filter is server-side
    const onlyDegraded = (await api("GET", "/indexers?state=degraded")).json() as {
      indexers: Row[];
    };
    expect(onlyDegraded.indexers.map((i) => i.name)).toEqual(["Broken"]);
  });

  it("Test All tests every enabled indexer, records each outcome and summarizes", async () => {
    const before = await dbCtx.handle.db
      .selectFrom("indexer_events")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("kind", "=", "test")
      .executeTakeFirstOrThrow();
    const res = await api("POST", "/indexers/test-all", { concurrency: 2 });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      tested: number;
      passed: number;
      failed: number;
      results: { name: string; ok: boolean; message?: string }[];
    };
    expect(body).toMatchObject({ tested: 2, passed: 1, failed: 1 });
    expect(body.results.map((r) => [r.name, r.ok])).toEqual([
      ["Broken", false],
      ["Good", true],
    ]);
    const after = await dbCtx.handle.db
      .selectFrom("indexer_events")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("kind", "=", "test")
      .executeTakeFirstOrThrow();
    expect(Number(after.n) - Number(before.n)).toBe(2); // the disabled indexer is not tested
  });

  it("proves RSS through a real search and distinguishes empty results from feed failures", async () => {
    for (const [kind, complete] of [["empty", true], ["broken", false], ["html", false]] as const) {
      const { id } = (await api("POST", "/indexers", {
        name: kind + " RSS", protocol: "rss", url: `${baseUrl}/${kind}/rss`,
      })).json() as { id: string };
      expect((await api("POST", `/indexers/${id}/test`)).json()).toMatchObject({ ok: false, requiresSearchTest: true });
      expect((await api("GET", `/indexers/${id}/health`)).json()).toMatchObject({ state: "untested" });
      const result = await api("POST", `/indexers/${id}/search-test`, { q: "Example" });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ complete, total: 0, error: complete ? null : expect.any(String) });
    }
  });
});
