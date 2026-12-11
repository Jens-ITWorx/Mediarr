import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import {
  canonicalJson,
  signReleasePushHmac,
} from "./services/releasePushHmac.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { issueToken } from "./services/tokens.js";

const HMAC_SECRET = "release-push-hmac-test-secret-value-0123456789";
const APP_SECRET = "application-secret-key-for-release-push-tests-012345";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let token: string;

const dune = { source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-X" };
const arrival = { title: "Arrival 2016 2160p WEB-DL-X" };

function signedHeaders(body: unknown, key: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return {
    authorization: `Bearer ${token}`,
    "x-idempotency-key": key,
    "x-mediarr-timestamp": timestamp,
    "x-mediarr-signature": signReleasePushHmac(HMAC_SECRET, timestamp, key, body),
  };
}

async function seedMovie(title: string, year: number): Promise<void> {
  const now = nowIso();
  const id = randomUUID();
  await dbCtx.handle.db.insertInto("media_identities").values({ id, kind: "movie", created_at: now, updated_at: now }).execute();
  await dbCtx.handle.db.insertInto("movies").values({ identity_id: id, title, sort_title: title.toLowerCase(), year, status: "released", monitored: 1, monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now }).execute();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rp-hmac-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_SECRET_KEY: APP_SECRET,
    MEDIARR_RELEASE_PUSH_HMAC_MODE: "required",
    MEDIARR_RELEASE_PUSH_HMAC_SECRET: HMAC_SECRET,
    MEDIARR_RELEASE_PUSH_HMAC_MAX_SKEW_SECONDS: "300",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 1000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();

  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const userId = (await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
  token = (await issueToken(dbCtx.handle.db, { userId, name: "signed-autobrr", scopes: ["release-push"] })).raw;
  await seedMovie("Dune", 2021);
  await seedMovie("Arrival", 2016);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Release Push HMAC configuration", () => {
  it("is disabled by default and fails closed when required without a secret", () => {
    const defaults = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_SECRET_KEY: APP_SECRET });
    expect(defaults.releasePushHmac).toMatchObject({ mode: "off", secret: null, maxSkewSeconds: 300 });
    expect(() => loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_SECRET_KEY: APP_SECRET, MEDIARR_RELEASE_PUSH_HMAC_MODE: "required" })).toThrow(ConfigError);
    expect(() => loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_SECRET_KEY: APP_SECRET, MEDIARR_RELEASE_PUSH_HMAC_MODE: "required" })).toThrow(/requires MEDIARR_RELEASE_PUSH_HMAC_SECRET/);
  });

  it("canonicalizes nested object keys while preserving array order", () => {
    expect(canonicalJson({ z: 1, a: { d: 4, b: 2 }, list: [{ y: 2, x: 1 }, 3] })).toBe('{"a":{"b":2,"d":4},"list":[{"x":1,"y":2},3],"z":1}');
  });
});

describe("required Release Push HMAC ingress", () => {
  it("still requires the existing scoped bearer token", async () => {
    const headers = signedHeaders(dune, "no-token");
    const { authorization: _authorization, ...withoutToken } = headers;
    const res = await app.inject({ method: "POST", url: "/release-push", headers: withoutToken, payload: dune });
    expect(res.statusCode).toBe(401);
  });

  it("rejects unsigned or incomplete signed requests generically", async () => {
    const unsigned = await app.inject({ method: "POST", url: "/release-push", headers: { authorization: `Bearer ${token}` }, payload: dune });
    expect(unsigned.statusCode).toBe(401);
    expect(unsigned.body).not.toContain(HMAC_SECRET);

    const timestamp = String(Math.floor(Date.now() / 1000));
    const missingKey = await app.inject({
      method: "POST",
      url: "/release-push",
      headers: {
        authorization: `Bearer ${token}`,
        "x-mediarr-timestamp": timestamp,
        "x-mediarr-signature": signReleasePushHmac(HMAC_SECRET, timestamp, "expected-key", dune),
      },
      payload: dune,
    });
    expect(missingKey.statusCode).toBe(401);
  });

  it("rejects stale timestamps and body/idempotency tampering", async () => {
    const stale = String(Math.floor(Date.now() / 1000) - 301);
    expect((await app.inject({ method: "POST", url: "/release-push", headers: signedHeaders(dune, "stale", stale), payload: dune })).statusCode).toBe(401);

    const signed = signedHeaders(dune, "tamper-body");
    const tamperedBody = { ...dune, title: "Dune 2021 1080p BluRay-X" };
    expect((await app.inject({ method: "POST", url: "/release-push", headers: signed, payload: tamperedBody })).statusCode).toBe(401);

    const keyHeaders = signedHeaders(dune, "original-key");
    keyHeaders["x-idempotency-key"] = "changed-key";
    expect((await app.inject({ method: "POST", url: "/release-push", headers: keyHeaders, payload: dune })).statusCode).toBe(401);
  });

  it("accepts a valid signature and replays the signed idempotency key without a second effect", async () => {
    const headers = signedHeaders(dune, "signed-live-1");
    const first = await app.inject({ method: "POST", url: "/release-push", headers, payload: dune });
    expect(first.statusCode).toBe(202);
    expect(first.json().accepted).toBe(true);

    const replay = await app.inject({ method: "POST", url: "/release-push", headers, payload: dune });
    expect(replay.statusCode).toBe(202);
    expect(replay.json().replay).toBe(true);
    expect(replay.json().eventId).toBe(first.json().eventId);
  });

  it("requires HMAC on dry-run too, but does not consume the signed idempotency key", async () => {
    const unsigned = await app.inject({ method: "POST", url: "/release-push/test", headers: { authorization: `Bearer ${token}` }, payload: arrival });
    expect(unsigned.statusCode).toBe(401);

    const headers = signedHeaders(arrival, "signed-dry-1");
    const dry = await app.inject({ method: "POST", url: "/release-push/test", headers, payload: arrival });
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toMatchObject({ dryRun: true, wouldAcquire: true, acquisition: null });

    const live = await app.inject({ method: "POST", url: "/release-push", headers, payload: arrival });
    expect(live.statusCode).toBe(202);
    expect(live.json().replay).not.toBe(true);
  });

  it("exposes only secret-free authenticated security diagnostics", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/release-push/security", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.hmac).toMatchObject({
      mode: "required",
      configured: true,
      algorithm: "HMAC-SHA256",
      signatureHeader: "x-mediarr-signature",
      timestampHeader: "x-mediarr-timestamp",
      idempotencyHeader: "x-idempotency-key",
      maxSkewSeconds: 300,
    });
    expect(body.hmac).not.toHaveProperty("secret");
    expect(JSON.stringify(body)).not.toContain(HMAC_SECRET);
  });
});
