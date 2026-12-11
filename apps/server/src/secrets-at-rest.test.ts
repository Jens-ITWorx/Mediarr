import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { openColumn } from "./services/secret-fields.js";

/**
 * R6 — encryption at rest. Credentials configured through the app (integration tokens, notification
 * webhook URLs, indexer API keys, download-client passwords) must be stored as ciphertext, never
 * echoed by the API, and transparently decrypted only when an adapter needs them.
 */
const MASTER_KEY = "secrets-at-rest-master-key-32-chars-min!!";
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-secrets-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, masterKey: MASTER_KEY });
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
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("integration settings", () => {
  it("stores the token encrypted and never echoes it", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/integrations",
      headers: { cookie },
      payload: {
        kind: "plex",
        name: "Plex",
        settings: { url: "http://plex:32400", token: "PLEX-SECRET-TOKEN" },
      },
    });
    expect(create.statusCode).toBe(201);

    const row = await dbCtx.handle.db
      .selectFrom("integrations")
      .select(["settings"])
      .where("name", "=", "Plex")
      .executeTakeFirstOrThrow();
    expect(row.settings).toContain("enc:v1:"); // token sealed at rest
    expect(row.settings).not.toContain("PLEX-SECRET-TOKEN");
    expect(row.settings).toContain("http://plex:32400"); // non-secret field stays plaintext

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/integrations",
      headers: { cookie },
    });
    const dto = (
      list.json() as { integrations: { name: string; settings: Record<string, string> }[] }
    ).integrations.find((i) => i.name === "Plex")!;
    expect(dto.settings.token).toBe("•••"); // redacted, never ciphertext or plaintext
    expect(JSON.stringify(dto)).not.toContain("PLEX-SECRET-TOKEN");
    expect(JSON.stringify(dto)).not.toContain("enc:v1:");
  });

  it("sanitizes credentials embedded inside a legacy non-secret URL field on readback", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/integrations",
      headers: { cookie },
      payload: {
        kind: "plex",
        name: "Legacy URL credentials",
        settings: {
          url: "https://legacy:INTEGRATION_URL_PASSWORD@plex.invalid/library?token=INTEGRATION_URL_TOKEN",
        },
      },
    });
    expect(create.statusCode).toBe(201);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/integrations",
      headers: { cookie },
    });
    const dto = list
      .json<{ integrations: { name: string; settings: Record<string, string> }[] }>()
      .integrations.find((item) => item.name === "Legacy URL credentials")!;
    expect(dto.settings.url).toContain("plex.invalid/library");
    expect(JSON.stringify(dto)).not.toContain("INTEGRATION_URL_PASSWORD");
    expect(JSON.stringify(dto)).not.toContain("INTEGRATION_URL_TOKEN");
  });
});

describe("notification webhook URL", () => {
  it("treats the webhook URL as a secret (encrypted + redacted)", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
      payload: {
        kind: "discord",
        name: "Ops",
        settings: { url: "https://discord.com/api/webhooks/123/SECRET-HOOK" },
        events: ["*"],
      },
    });
    expect(create.statusCode).toBe(201);

    const row = await dbCtx.handle.db
      .selectFrom("notification_targets")
      .select(["settings"])
      .where("name", "=", "Ops")
      .executeTakeFirstOrThrow();
    expect(row.settings).toContain("enc:v1:");
    expect(row.settings).not.toContain("SECRET-HOOK");

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
    });
    const dto = (
      list.json() as { targets: { name: string; settings: Record<string, string> }[] }
    ).targets.find((t) => t.name === "Ops")!;
    expect(dto.settings.url).toBe("•••");
  });
});

describe("indexer api key", () => {
  it("seals the api_key column and hands the plaintext to the search client", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/indexers",
      headers: { cookie },
      payload: {
        name: "SecretNab",
        protocol: "torznab",
        url: "http://nab:9117/api",
        apiKey: "NAB-API-KEY-XYZ",
      },
    });
    expect(create.statusCode).toBe(200);

    const row = await dbCtx.handle.db
      .selectFrom("indexers")
      .selectAll()
      .where("name", "=", "SecretNab")
      .executeTakeFirstOrThrow();
    expect(row.api_key).not.toBeNull();
    expect(row.api_key).toContain("enc:v1:");
    expect(row.api_key).not.toContain("NAB-API-KEY-XYZ");

    // the stored ciphertext decrypts to the original plaintext the search-client builder consumes
    expect(openColumn(row.api_key, runtime.secretBox)).toBe("NAB-API-KEY-XYZ");
    await expect(runtime.indexerServices.clientFor(row)).resolves.toBeDefined();

    // readback never echoes the key
    const list = await app.inject({ method: "GET", url: "/api/v1/indexers", headers: { cookie } });
    expect(list.body).not.toContain("NAB-API-KEY-XYZ");
    expect(list.body).not.toContain("enc:v1:");
  });

  it("does not echo credentials embedded in an indexer URL", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/indexers",
      headers: { cookie },
      payload: {
        name: "Legacy URL Nab",
        protocol: "torznab",
        url: "https://legacy:INDEXER_URL_PASSWORD@nab.invalid/api?apikey=INDEXER_URL_KEY",
      },
    });
    expect(create.statusCode).toBe(200);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/indexers",
      headers: { cookie },
    });
    const dto = list
      .json<{ indexers: { name: string; url: string }[] }>()
      .indexers.find((item) => item.name === "Legacy URL Nab")!;
    expect(dto.url).toContain("nab.invalid/api");
    expect(dto.url).not.toContain("INDEXER_URL_PASSWORD");
    expect(dto.url).not.toContain("INDEXER_URL_KEY");
  });
});

describe("download-client password", () => {
  it("decrypts through the client router for the adapter", async () => {
    // stored the way the app/migration seals it: password encrypted at rest
    const sealed = runtime.secretBox!.encrypt("qbit-pass-secret");
    expect(sealed).toContain("enc:v1:");
    await dbCtx.handle.db
      .insertInto("download_clients")
      .values({
        id: randomUUID(),
        name: "qbit",
        kind: "qbittorrent",
        enabled: 1,
        priority: 10,
        host: "qbit",
        port: 8080,
        use_ssl: 0,
        url_base: null,
        username: "admin",
        password: sealed,
        api_key: null,
        category: "mediarr",
        settings: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();

    const routed = await runtime.clientRouter.route("torrent");
    expect(routed?.config.password).toBe("qbit-pass-secret"); // decrypted for the adapter
  });
});
