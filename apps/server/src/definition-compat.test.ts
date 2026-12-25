import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Per-definition Cardigann compatibility (ADR 0002): the admin status report and "test this
 * definition". The definitions are written by hand for Mediarr and run against a local mock site.
 */

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let site: http.Server;
let base: string;
const hits: string[] = [];

beforeAll(async () => {
  site = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    hits.push(url.pathname + url.search);
    if (url.pathname === "/search") {
      res.writeHead(200, { "content-type": "text/html" }).end(
        `<table><tr class="r"><td><a class="t" href="/d/1">Alpha.2026.1080p</a></td></tr>
         <tr class="r"><td><a class="t" href="/d/2">Beta.2026.720p</a></td></tr></table>`
      );
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => site.close(() => resolve())));

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-definition-compat-"));
  ctx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
  app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  expect(
    (await app.inject({ method: "PUT", url: "/api/v1/operations/mode", headers: { cookie }, payload: { mode: "normal" } }))
      .statusCode
  ).toBe(200);
});

afterEach(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const api = (method: "GET" | "POST", url: string, payload?: unknown) => {
  const options: InjectOptions = { method, url: `/api/v1${url}`, headers: { cookie } };
  if (payload !== undefined) options.payload = payload as Record<string, unknown>;
  return app.inject(options);
};

const READY = (links: string) => `id: compat-ready
name: Compat ready
type: public
links: [${links}]
caps:
  modes: {search: [q]}
search:
  paths:
    - path: "{{ if .Keywords }}search{{ else }}latest{{ end }}"
  inputs:
    q: "{{ .Keywords }}"
  rows: {selector: tr.r}
  fields:
    title: {selector: a.t}
    details: {selector: a.t, attribute: href}
    seeders: {selector: td.seeds, optional: true}
`;
const UNSUPPORTED = `id: compat-unsupported
name: Compat unsupported
type: public
links: [https://site.example/]
caps:
  modes: {search: [q]}
search:
  paths: [{path: /s}]
  rows: {selector: tr, dateheaders: {selector: th}}
  fields:
    title: {selector: a}
login:
  method: form
  path: /login
  captcha: {type: image, selector: img, input: code}
`;

describe("definition compatibility report", () => {
  it("reports ready, unsupported (features named) and invalid (schema errors) per definition", async () => {
    expect((await api("POST", "/indexers/definitions/import", { yaml: READY("https://site.example/") })).json())
      .toMatchObject({ valid: true });
    await api("POST", "/indexers/definitions/import", { yaml: UNSUPPORTED });
    await api("POST", "/indexers/definitions/import", { yaml: "id: compat-invalid\nname: Broken\n" });
    const rows = (await api("GET", "/indexers/definitions")).json() as {
      id: string; status: string; unsupported: string[]; errors: string[]; valid: boolean;
    }[];
    const byStatus = Object.fromEntries(rows.map((row) => [row.status, row]));
    expect(byStatus["ready"]).toMatchObject({ id: "compat-ready", valid: true, unsupported: [], errors: [] });
    expect(byStatus["unsupported"]!.valid).toBe(false);
    expect(byStatus["unsupported"]!.unsupported.join(" ")).toContain("search.rows.dateheaders");
    expect(byStatus["unsupported"]!.unsupported.join(" ")).toContain("login.captcha");
    expect(byStatus["invalid"]!.errors.length).toBeGreaterThan(0);
    expect(byStatus["invalid"]!.unsupported).toEqual([]);
  });

  it("tests a definition against a URL with settings and against an indexer that uses it", async () => {
    await api("POST", "/indexers/definitions/import", { yaml: READY(`${base}/`) });
    hits.length = 0;
    const byUrl = await api("POST", "/indexers/definitions/compat-ready/test", { url: `${base}/`, q: "alpha", settings: {} });
    expect(byUrl.statusCode, byUrl.body).toBe(200);
    expect(byUrl.json()).toMatchObject({
      status: "ready",
      ran: true,
      target: { kind: "url", origin: base },
      login: { required: false },
      requests: [{ purpose: "search", path: "/search", ok: true, statusCode: 200 }],
      rows: 2,
      releases: 2,
      titles: ["Alpha.2026.1080p", "Beta.2026.720p"],
      emptySelectors: ["search.fields.seeders"],
      error: null,
    });
    expect(hits).toEqual(["/search?q=alpha"]);

    const created = await api("POST", "/indexers", {
      name: "Compat site", protocol: "definition", definitionId: "compat-ready", url: `${base}/`,
    });
    expect(created.statusCode, created.body).toBe(200);
    const indexerId = (created.json() as { id: string }).id;
    const byIndexer = await api("POST", "/indexers/definitions/compat-ready/test", { indexerId });
    expect(byIndexer.json()).toMatchObject({
      ran: true,
      target: { kind: "indexer", indexerId, name: "Compat site" },
      requests: [{ path: "/latest", ok: false, statusCode: 404 }],
      rows: 0,
    });
    expect((byIndexer.json() as { error: string | null }).error).toBeTruthy();
    // the test went through the indexer's search budget ledger like any other search
    const events = await ctx.handle.db.selectFrom("indexer_events").select(["kind", "ok"]).where("indexer_id", "=", indexerId).execute();
    expect(events.map((event) => event.kind)).toContain("search");

    await ctx.handle.db.updateTable("indexers").set({ rate_limit_per_hour: 1 }).where("id", "=", indexerId).execute();
    const blocked = await api("POST", "/indexers/definitions/compat-ready/test", { indexerId });
    expect(blocked.json()).toMatchObject({ ran: false, skipped: { reason: expect.stringContaining("limit") } });
  });

  it("does not run an unsupported definition and rejects a mismatched or ambiguous target", async () => {
    await api("POST", "/indexers/definitions/import", { yaml: UNSUPPORTED });
    const notRun = await api("POST", "/indexers/definitions/compat-unsupported/test", { url: `${base}/` });
    expect(notRun.json()).toMatchObject({ status: "unsupported", ran: false, requests: [] });
    expect((await api("POST", "/indexers/definitions/compat-unsupported/test", {})).statusCode).toBe(400);
    expect(
      (await api("POST", "/indexers/definitions/compat-unsupported/test", { url: `${base}/`, indexerId: "x" })).statusCode
    ).toBe(400);
    expect((await api("POST", "/indexers/definitions/nope/test", { url: `${base}/` })).statusCode).toBe(404);
  });

  it("is refused under Observe (DENY_ALL) like other outbound indexer tests", async () => {
    await api("POST", "/indexers/definitions/import", { yaml: READY(`${base}/`) });
    await ctx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: "1" }))
      .execute();
    hits.length = 0;
    const refused = await api("POST", "/indexers/definitions/compat-ready/test", { url: `${base}/`, q: "alpha" });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().code).toBe("EFFECT_DENIED");
    expect(hits).toEqual([]);
  });
});
