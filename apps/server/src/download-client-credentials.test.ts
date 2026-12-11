import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { openColumn } from "./services/secret-fields.js";
import { isExempt } from "./plugins/effectGuard.js";

it("repairs only existing-client credentials under Observe without granting effects or leaking secrets", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-credentials-"));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const id = randomUUID();
    const now = nowIso();
    await db
      .insertInto("download_clients")
      .values({
        id,
        name: "Fixture",
        kind: "deluge",
        enabled: 1,
        priority: 0,
        host: "fixture.invalid",
        port: 8112,
        use_ssl: 0,
        url_base: null,
        username: "old-user",
        password: null,
        api_key: null,
        category: "fixture",
        settings: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await runtime.mode.setObserve(true);
    const enqueue = vi.spyOn(runtime.engine, "enqueue");
    const adapter = runtime.clientRegistry.get("deluge");
    const connection = vi.spyOn(adapter, "testConnection");
    const url = `/api/v1/download-clients/${id}/credentials`;
    const post = (payload: object, auth = cookie) =>
      app.inject({ method: "POST", url, headers: { cookie: auth }, payload });
    expect(
      (await post({ password: " secret with spaces ", apiKey: "api-secret" })).statusCode
    ).toBe(200);
    const row = await db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.username).toBe("old-user");
    expect(row.password).not.toContain("secret with spaces");
    expect(openColumn(row.password, runtime.secretBox)).toBe(" secret with spaces ");
    expect(openColumn(row.api_key, runtime.secretBox)).toBe("api-secret");
    expect((await post({ username: "new-user", apiKey: null })).statusCode).toBe(200);
    const updated = await db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(updated.password).toBe(row.password);
    expect(updated.api_key).toBeNull();
    expect(updated.host).toBe("fixture.invalid");
    for (const payload of [
      {},
      { host: "elsewhere" },
      { password: "x", enabled: false },
      { settings: {} },
      { username: "x".repeat(257) },
      { password: "x".repeat(4097) },
    ])
      expect((await post(payload)).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/download-clients/${randomUUID()}/credentials`,
          headers: { cookie },
          payload: { password: "x" },
        })
      ).statusCode
    ).toBe(404);
    await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    expect(
      (
        await post(
          { password: "x" },
          `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/download-clients/${id}`,
          headers: { cookie },
          payload: { password: "x" },
        })
      ).statusCode
    ).toBe(503);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/download-clients/${id}/test`,
          headers: { cookie },
        })
      ).statusCode
    ).toBe(503);
    expect(
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("1");
    expect(enqueue).not.toHaveBeenCalled();
    expect(connection).not.toHaveBeenCalled();
    const events = await runtime.events.list({ type: "download_client.credentials.updated" });
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain("secret with spaces");
    expect(JSON.stringify(events)).not.toContain("api-secret");
    expect(isExempt("/api/v1/download-clients/not-a-uuid/credentials")).toBe(false);
    expect(isExempt(`${url}/extra`)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    const target = await realpath(dir);
    expect(path.dirname(target).toLowerCase()).toBe((await realpath(tmpdir())).toLowerCase());
    expect(path.basename(target)).toMatch(/^mediarr-credentials-/);
    await rm(target, { recursive: true, force: true });
  }
});
