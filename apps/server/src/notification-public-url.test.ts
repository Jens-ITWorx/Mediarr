import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { normalizeNotificationPublicUrl, notificationLinkBase } from "./services/notificationPublicUrl.js";

/** ST124: an address for links in messages, set in the UI; it never changes sign-in or exposure. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-notification-url-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("ST124 public address for notification links", () => {
  it("accepts only a plain http(s) address", () => {
    expect(normalizeNotificationPublicUrl("https://media.example.org/")).toBe("https://media.example.org");
    expect(normalizeNotificationPublicUrl("https://media.example.org/mediarr/")).toBe("https://media.example.org/mediarr");
    expect(normalizeNotificationPublicUrl("ftp://media.example.org")).toBeNull();
    expect(normalizeNotificationPublicUrl("https://user:pw@media.example.org")).toBeNull();
    expect(normalizeNotificationPublicUrl("https://media.example.org/?x=1")).toBeNull();
    expect(normalizeNotificationPublicUrl("not a url")).toBeNull();
  });

  it("stores, clears and prefers the setting over the deployment address", async () => {
    const put = (value: string | null) =>
      app.inject({ method: "PUT", url: "/api/v1/notifications/public-url", headers: { cookie }, payload: { value } });
    expect((await app.inject({ method: "GET", url: "/api/v1/notifications/public-url", headers: { cookie } })).json()).toMatchObject({ value: null });
    expect((await put("https://user:pw@x.example")).statusCode).toBe(400);
    const saved = await put("https://media.example.org/");
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ value: "https://media.example.org" });
    expect(await notificationLinkBase(dbCtx.handle.db, "http://deploy.example")).toBe("https://media.example.org");
    expect((await put("")).json()).toMatchObject({ value: null });
    expect(await notificationLinkBase(dbCtx.handle.db, "http://deploy.example")).toBe("http://deploy.example");
    expect(await notificationLinkBase(dbCtx.handle.db, null)).toBeNull();
  });
});
