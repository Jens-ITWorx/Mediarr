import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { EffectCapability } from "@mediarr/effects";
import { capabilityTable } from "@mediarr/download-clients";
import type {
  AddDownloadInput,
  AddDownloadResult,
  ClientConfig,
  ClientJob,
  DownloadClientAdapter,
} from "@mediarr/download-clients";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { openSettings } from "./services/secret-fields.js";
import { createUser } from "./services/users.js";

class FakeAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", {
    supportsPause: true,
    supportsRemove: true,
    supportsCategories: true,
    supportsSetPriority: true,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
  });
  testedConfig: ClientConfig | null = null;
  throwOnTest = false;

  async testConnection(config: ClientConfig) {
    this.testedConfig = config;
    if (this.throwOnTest) {
      throw new Error(
        `request failed: http://${config.host}:${config.port}?api_key=${config.apiKey}&password=${config.password}`
      );
    }
    return { ok: true, version: "fake-1.0" };
  }

  async add(
    _cap: EffectCapability,
    _config: ClientConfig,
    _input: AddDownloadInput
  ): Promise<AddDownloadResult> {
    return { externalId: "fake" };
  }

  async getJobs(_config: ClientConfig): Promise<ClientJob[]> {
    return [];
  }

  priorityCalls: { externalId: string; priority: "top" | "normal" }[] = [];
  async setPriority(_cap: EffectCapability, _config: ClientConfig, externalId: string, priority: "top" | "normal") {
    this.priorityCalls.push({ externalId, priority });
  }
}

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let fakeAdapter: FakeAdapter;
let tmp: string;
let cookie: string;
let viewerCookie: string;
let createdId: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-download-clients-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    masterKey: "download-client-api-master-key-32!!",
  });
  fakeAdapter = new FakeAdapter();
  runtime.clientRegistry.register(fakeAdapter);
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
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  await createUser(dbCtx.handle.db, {
    username: "viewer",
    password: "correct-horse-viewer",
    role: "user",
  });
  const viewerLogin = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: "correct-horse-viewer" },
  });
  viewerCookie = `mediarr_session=${viewerLogin.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("download clients API", () => {
  it("requires admin access even for redacted configuration readback", async () => {
    const unauthenticated = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients",
    });
    expect(unauthenticated.statusCode).toBe(401);
    const viewer = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients",
      headers: { cookie: viewerCookie },
    });
    expect(viewer.statusCode).toBe(403);
  });

  it("advertises registered adapter capabilities", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const supported = response
      .json<{ supportedKinds: { kind: string; protocol: string; capabilities: unknown }[] }>()
      .supportedKinds.find((entry) => entry.kind === "fake");
    expect(supported).toMatchObject({ kind: "fake", protocol: "torrent" });
    expect(supported?.capabilities).toMatchObject({ supportsPause: true, supportsRemove: true });
    expect(
      response.json<{ supportedKinds: { kind: string; protocol: string }[] }>().supportedKinds
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "aria2", protocol: "torrent" })])
    );
  });

  it("reports a configured Usenet blackhole protocol while retaining the legacy torrent default", async () => {
    const ids: string[] = [];
    for (const protocol of ["usenet", null]) {
      const created = await app.inject({ method: "POST", url: "/api/v1/download-clients", headers: { cookie },
        payload: { kind: "blackhole", name: `Protocol fixture ${protocol ?? "legacy"}`, enabled: false,
          settings: { watchDir: "/synthetic/watch", outputDir: "/synthetic/completed", ...(protocol ? { protocol } : {}) } } });
      expect(created.statusCode, created.body).toBe(201);
      ids.push(created.json<{ id: string }>().id);
    }
    const listed = await app.inject({ method: "GET", url: "/api/v1/download-clients", headers: { cookie } });
    expect(listed.statusCode).toBe(200);
    const clients = listed.json<{ clients: { id: string; protocol: string; capabilities: { protocol: string } }[] }>().clients;
    expect(clients.find((entry) => entry.id === ids[0])).toMatchObject({ protocol: "usenet", capabilities: { protocol: "usenet" } });
    expect(clients.find((entry) => entry.id === ids[1])).toMatchObject({ protocol: "torrent", capabilities: { protocol: "torrent" } });
  });

  it("stores qBittorrent classification consent and aria2 RPC settings through the same configuration API", async () => {
    const qbit = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        name: "qBit classification fixture",
        kind: "qbittorrent",
        enabled: false,
        host: "fixture",
        port: 8080,
        settings: { tags: "mediarr, automation", createMissingCategories: true },
      },
    });
    expect(qbit.statusCode).toBe(201);
    const id = qbit.json<{ id: string }>().id;
    const patched = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${id}`,
      headers: { cookie },
      payload: { name: "Renamed qBit" },
    });
    expect(patched.statusCode).toBe(200);
    const row = await dbCtx.handle.db
      .selectFrom("download_clients")
      .select("settings")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.settings)).toMatchObject({
      tags: "mediarr, automation",
      createMissingCategories: true,
    });
    // An explicit null clears an optional setting; an omitted key keeps it.
    const settingsOf = async () =>
      JSON.parse(
        (await dbCtx.handle.db.selectFrom("download_clients").select("settings").where("id", "=", id).executeTakeFirstOrThrow()).settings
      ) as Record<string, unknown>;
    const withCategory = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${id}`,
      headers: { cookie },
      payload: { settings: { importedCategory: "mediarr-imported" } },
    });
    expect(withCategory.statusCode, withCategory.body).toBe(200);
    expect(await settingsOf()).toMatchObject({ importedCategory: "mediarr-imported", tags: "mediarr, automation" });
    const cleared = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${id}`,
      headers: { cookie },
      payload: { settings: { tags: "mediarr, automation", importedCategory: null } },
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    const afterClear = await settingsOf();
    expect(afterClear).not.toHaveProperty("importedCategory");
    expect(afterClear).toMatchObject({ tags: "mediarr, automation", createMissingCategories: true });
    const invalid = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${id}`,
      headers: { cookie },
      payload: { settings: { createMissingCategories: "yes" } },
    });
    expect(invalid.statusCode).toBe(400);
    const aria = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        name: "aria2 fixture",
        kind: "aria2",
        enabled: false,
        host: "fixture",
        port: 6800,
        apiKey: "ARIA-RPC-SECRET",
        settings: { downloadDir: "/downloads" },
      },
    });
    expect(aria.statusCode).toBe(201);
    expect(aria.body).not.toContain("ARIA-RPC-SECRET");
    const ariaRow = await dbCtx.handle.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", aria.json<{ id: string }>().id)
      .executeTakeFirstOrThrow();
    expect(ariaRow.api_key).not.toBe("ARIA-RPC-SECRET");
    expect(JSON.parse(ariaRow.settings)).toMatchObject({ downloadDir: "/downloads" });
    const flood = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        name: "Flood fixture",
        kind: "flood",
        enabled: false,
        host: "fixture",
        port: 3000,
        username: "admin",
        password: "FLOOD-SECRET",
        settings: { downloadDir: "/downloads" },
      },
    });
    expect(flood.statusCode).toBe(201);
    expect(flood.body).not.toContain("FLOOD-SECRET");
    const floodId = flood.json<{ id: string }>().id;
    const floodRow = await dbCtx.handle.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", floodId)
      .executeTakeFirstOrThrow();
    expect(floodRow.password).not.toBe("FLOOD-SECRET");
    expect(JSON.parse(floodRow.settings)).toMatchObject({ downloadDir: "/downloads" });
    await app.inject({
      method: "DELETE",
      url: `/api/v1/download-clients/${floodId}`,
      headers: { cookie },
    });
    await app.inject({
      method: "DELETE",
      url: `/api/v1/download-clients/${id}`,
      headers: { cookie },
    });
    await app.inject({
      method: "DELETE",
      url: `/api/v1/download-clients/${ariaRow.id}`,
      headers: { cookie },
    });
  });

  it("creates encrypted clients and never returns secrets or ciphertext", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        kind: "fake",
        name: "Fake",
        host: "fake.local",
        port: 8080,
        username: "admin",
        password: "PASSWORD-SECRET",
        apiKey: "API-SECRET",
        settings: {
          label: "movies",
          token: "SETTINGS-SECRET",
          pathMappings: [{ remotePrefix: "/downloads", localPrefix: path.join(tmp, "downloads") }],
        },
      },
    });
    expect(response.statusCode).toBe(201);
    createdId = response.json<{ id: string }>().id;

    const row = await dbCtx.handle.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", createdId)
      .executeTakeFirstOrThrow();
    expect(row.password).toContain("enc:v1:");
    expect(row.api_key).toContain("enc:v1:");
    expect(row.settings).toContain("enc:v1:");
    expect(JSON.stringify(row)).not.toContain("PASSWORD-SECRET");
    expect(JSON.stringify(row)).not.toContain("API-SECRET");
    expect(row.settings).not.toContain("SETTINGS-SECRET");

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients",
      headers: { cookie },
    });
    const dto = list
      .json<{
        clients: {
          id: string;
          protocol: string;
          hasPassword: boolean;
          hasApiKey: boolean;
          settings: Record<string, unknown>;
        }[];
      }>()
      .clients.find((entry) => entry.id === createdId);
    expect(dto).toMatchObject({ protocol: "torrent", hasPassword: true, hasApiKey: true });
    expect(dto?.settings.token).toBe("•••");
    expect(list.body).not.toContain("PASSWORD-SECRET");
    expect(list.body).not.toContain("API-SECRET");
    expect(list.body).not.toContain("SETTINGS-SECRET");
    expect(list.body).not.toContain("enc:v1:");
  });

  it("sanitizes credentials embedded in legacy URL-valued settings on readback", async () => {
    const id = "legacy-url-client";
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("download_clients")
      .values({
        id,
        name: "Legacy URL client",
        kind: "fake",
        enabled: 1,
        priority: 0,
        host: "fake.local",
        port: 8080,
        use_ssl: 0,
        url_base: "/api?token=CLIENT_URL_BASE_TOKEN",
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: JSON.stringify({
          callbackUrl:
            "https://legacy:CLIENT_CALLBACK_PASSWORD@callback.invalid/path?apikey=CLIENT_CALLBACK_KEY",
        }),
        created_at: now,
        updated_at: now,
      })
      .execute();
    try {
      const list = await app.inject({
        method: "GET",
        url: "/api/v1/download-clients",
        headers: { cookie },
      });
      const dto = list
        .json<{
          clients: { id: string; urlBase: string | null; settings: Record<string, unknown> }[];
        }>()
        .clients.find((item) => item.id === id)!;
      expect(JSON.stringify(dto)).not.toContain("CLIENT_URL_BASE_TOKEN");
      expect(JSON.stringify(dto)).not.toContain("CLIENT_CALLBACK_PASSWORD");
      expect(JSON.stringify(dto)).not.toContain("CLIENT_CALLBACK_KEY");
      expect(JSON.stringify(dto)).toContain("callback.invalid/path");
    } finally {
      await dbCtx.handle.db.deleteFrom("download_clients").where("id", "=", id).execute();
    }
  });

  it("preserves omitted and redacted secrets and supports explicit clearing", async () => {
    const before = await dbCtx.handle.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", createdId)
      .executeTakeFirstOrThrow();
    const update = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${createdId}`,
      headers: { cookie },
      payload: { priority: 20, settings: { label: "series", token: "•••" } },
    });
    expect(update.statusCode).toBe(200);

    const after = await dbCtx.handle.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", createdId)
      .executeTakeFirstOrThrow();
    expect(after.password).toBe(before.password);
    expect(after.api_key).toBe(before.api_key);
    expect(after.priority).toBe(20);
    expect(openSettings(after.settings, runtime.secretBox)).toEqual({
      label: "series",
      token: "SETTINGS-SECRET",
      pathMappings: [{ remotePrefix: "/downloads", localPrefix: path.join(tmp, "downloads") }],
    });

    const clear = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${createdId}`,
      headers: { cookie },
      payload: { password: "", apiKey: null },
    });
    expect(clear.statusCode).toBe(200);
    const cleared = await dbCtx.handle.db
      .selectFrom("download_clients")
      .select(["password", "api_key"])
      .where("id", "=", createdId)
      .executeTakeFirstOrThrow();
    expect(cleared).toEqual({ password: null, api_key: null });
  });

  it("tests a client with decrypted credentials", async () => {
    const update = await app.inject({
      method: "PUT",
      url: `/api/v1/download-clients/${createdId}`,
      headers: { cookie },
      payload: {
        password: "PASSWORD-FRESH",
        apiKey: "API-FRESH",
        settings: { token: "SETTINGS-FRESH" },
      },
    });
    expect(update.statusCode).toBe(200);

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/download-clients/${createdId}/test`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    // TODO 181: a real test reports what it measured — latency and when — alongside the verdict
    expect(response.json()).toMatchObject({
      ok: true,
      version: "fake-1.0",
      latencyMs: expect.any(Number),
      testedAt: expect.any(String),
    });
    expect(fakeAdapter.testedConfig).toMatchObject({
      password: "PASSWORD-FRESH",
      apiKey: "API-FRESH",
      settings: { label: "series", token: "SETTINGS-FRESH" },
    });
  });

  it("scrubs credentials from adapter failures and stays fail-closed in Observe", async () => {
    fakeAdapter.throwOnTest = true;
    const failed = await app.inject({
      method: "POST",
      url: `/api/v1/download-clients/${createdId}/test`,
      headers: { cookie },
    });
    fakeAdapter.throwOnTest = false;
    expect(failed.statusCode).toBe(200);
    expect(failed.json().ok).toBe(false);
    expect(failed.body).not.toContain("PASSWORD-FRESH");
    expect(failed.body).not.toContain("API-FRESH");
    expect(failed.body).toContain("[REDACTED]");

    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })
      )
      .execute();
    try {
      const denied = await app.inject({
        method: "POST",
        url: `/api/v1/download-clients/${createdId}/test`,
        headers: { cookie },
      });
      expect(denied.statusCode).toBe(503);
      expect(denied.json().code).toBe("EFFECT_DENIED");
    } finally {
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    }
  });

  it("rejects invalid configurations and reports missing clients", async () => {
    const blackhole = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: { kind: "blackhole", name: "Broken blackhole", settings: {} },
    });
    expect(blackhole.statusCode).toBe(400);

    const validBlackhole = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        kind: "blackhole",
        name: "Watch folder",
        settings: { watchDir: "/downloads/watch", outputDir: "/downloads/completed" },
      },
    });
    expect(validBlackhole.statusCode).toBe(201);
    await app.inject({
      method: "DELETE",
      url: `/api/v1/download-clients/${validBlackhole.json<{ id: string }>().id}`,
      headers: { cookie },
    });

    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: { kind: "missing", name: "Unknown", host: "unknown", port: 1 },
    });
    expect(unknown.statusCode).toBe(400);

    const nested = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        kind: "fake",
        name: "Nested settings",
        host: "fake.local",
        port: 8080,
        settings: { auth: { password: "must-not-be-accepted" } },
      },
    });
    expect(nested.statusCode).toBe(400);

    const mapped = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        kind: "fake",
        name: "Mapped client",
        host: "fake.local",
        port: 8080,
        settings: {
          pathMappings: [{ remotePrefix: "/downloads", localPrefix: path.join(tmp, "downloads") }],
        },
      },
    });
    expect(mapped.statusCode).toBe(201);
    const mappedRow = await dbCtx.handle.db
      .selectFrom("download_clients")
      .select("settings")
      .where("id", "=", mapped.json<{ id: string }>().id)
      .executeTakeFirstOrThrow();
    expect(openSettings(mappedRow.settings, runtime.secretBox).pathMappings).toEqual([
      { remotePrefix: "/downloads", localPrefix: path.join(tmp, "downloads") },
    ]);

    const malformedMapping = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        kind: "fake",
        name: "Malformed mapping",
        host: "fake.local",
        port: 8080,
        settings: {
          pathMappings: [{ remotePrefix: "", localPrefix: path.join(tmp, "downloads") }],
        },
      },
    });
    expect(malformedMapping.statusCode).toBe(400);

    const missing = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/not-there/test",
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("keeps the verdict of the last path check for the client list (OP056)", async () => {
    const list = async () =>
      (
        await app.inject({ method: "GET", url: "/api/v1/download-clients", headers: { cookie } })
      ).json<{ clients: { id: string; lastPathCheck: unknown }[] }>().clients.find((c) => c.id === createdId);
    expect((await list())?.lastPathCheck).toBeNull();
    const check = await app.inject({
      method: "GET",
      url: `/api/v1/download-clients/${createdId}/path-validation`,
      headers: { cookie },
    });
    expect(check.statusCode, check.body).toBe(200);
    expect((await list())?.lastPathCheck).toEqual({
      verdict: check.json<{ verdict: string }>().verdict,
      badFolders: 0,
      badMappings: expect.any(Number),
      checkedAt: expect.any(String),
    });
  });

  it("moves one queued job to the top only outside Observe (OP028)", async () => {
    const send = () =>
      app.inject({
        method: "POST",
        url: `/api/v1/download-clients/${createdId}/jobs/abc123/priority`,
        headers: { cookie },
        payload: { priority: "top" },
      });
    await runtime.mode.setObserve(true);
    expect((await send()).statusCode).toBe(503);
    expect(fakeAdapter.priorityCalls).toEqual([]);
    await runtime.mode.setObserve(false);
    const moved = await send();
    expect(moved.statusCode, moved.body).toBe(200);
    expect(fakeAdapter.priorityCalls).toEqual([{ externalId: "abc123", priority: "top" }]);
    const bad = await app.inject({
      method: "POST",
      url: `/api/v1/download-clients/${createdId}/jobs/abc123/priority`,
      headers: { cookie },
      payload: { priority: "bottom" },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("deletes a configured client", async () => {
    const remove = await app.inject({
      method: "DELETE",
      url: `/api/v1/download-clients/${createdId}`,
      headers: { cookie },
    });
    expect(remove.statusCode).toBe(200);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients",
      headers: { cookie },
    });
    expect(list.json<{ clients: { id: string }[] }>().clients).not.toContainEqual(
      expect.objectContaining({ id: createdId })
    );
  });
});
