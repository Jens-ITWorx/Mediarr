import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { ReadingProgressClient } from "@mediarr/integrations";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("saves reader connections only with current admin/mode/CAS and preserves sealed credentials across redacted edits", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-reader-config-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory }), runtime = createRuntime(db, { dataDir: directory, appConfig: config, masterKey: "42".repeat(32) });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-reader-config-password" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(x => x.name === "mediarr_session")!.value}` }, body = { kind: "komga", name: "Reader fixture", enabled: true, settings: { url: "https://reader.invalid", apiKey: "fixture-only-credential", userId: "reader", pathMappings: [{ mediarrPath: "/media/comics", serverPath: "/books" }] } };
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "POST", url: "/api/v1/integrations", headers, payload: body })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const created = await app.inject({ method: "POST", url: "/api/v1/integrations", headers, payload: body }); expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const list = await app.inject({ method: "GET", url: "/api/v1/integrations", headers }); expect(list.statusCode, list.body).toBe(200);
    const row = list.json().integrations.find((entry: { id: string }) => entry.id === id);
    expect(row.revision).toBe(created.json().revision); expect(list.body).not.toContain("fixture-only-credential");
    const edit = { name: "Edited reader", settings: row.settings, expectedRevision: row.revision };
    const saved = await app.inject({ method: "PUT", url: `/api/v1/integrations/${id}`, headers, payload: edit }); expect(saved.statusCode, saved.body).toBe(200); expect(saved.json().revision).not.toBe(row.revision);
    const raw = await db.selectFrom("integrations").select("settings").where("id", "=", id).executeTakeFirstOrThrow();
    expect(raw.settings).not.toContain("fixture-only-credential"); expect(runtime.secretBox!.decryptFields(JSON.parse(raw.settings)).apiKey).toBe("fixture-only-credential");
    expect((await app.inject({ method: "PUT", url: `/api/v1/integrations/${id}`, headers, payload: edit })).statusCode).toBe(409);
    expect((await app.inject({ method: "PUT", url: `/api/v1/integrations/${id}`, headers, payload: { name: "No CAS" } })).statusCode).toBe(409);
    // Existing integrations retain their public request/acknowledgement contract while sharing
    // the current-authority transaction fence used by the new configurations.
    const legacy = await app.inject({ method: "POST", url: "/api/v1/integrations", headers, payload: { kind: "tdarr", name: "Legacy fixture", enabled: false, settings: { url: "https://tdarr.invalid", apiKey: "legacy-fixture-only" } } });
    expect(legacy.statusCode, legacy.body).toBe(201);
    expect(Object.keys(legacy.json())).toEqual(["id"]);
    const legacyEdit = await app.inject({ method: "PUT", url: `/api/v1/integrations/${legacy.json().id}`, headers, payload: { name: "Edited legacy", settings: { url: "https://tdarr.invalid", apiKey: "•••" } } });
    expect(legacyEdit.statusCode, legacyEdit.body).toBe(200); expect(legacyEdit.json()).toEqual({ ok: true });
    const legacyRaw = await db.selectFrom("integrations").select("settings").where("id", "=", legacy.json().id).executeTakeFirstOrThrow();
    expect(runtime.secretBox!.decryptFields(JSON.parse(legacyRaw.settings)).apiKey).toBe("legacy-fixture-only");
    await db.updateTable("users").set({ role: "user" }).where("id", "=", setup.json().user.id).execute();
    expect((await app.inject({ method: "GET", url: "/api/v1/integrations", headers })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: `/api/v1/integrations/${id}`, headers, payload: { ...edit, expectedRevision: saved.json().revision } })).statusCode).toBe(403);
    expect((await db.selectFrom("integrations").select("name").where("id", "=", id).executeTakeFirstOrThrow()).name).toBe("Edited reader");
  } finally { await app.close(); await ctx.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

it("discards reader test observations when the actor, mode or exact configuration changes during the provider read", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-reader-test-fence-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory }), runtime = createRuntime(db, { dataDir: directory, appConfig: config, masterKey: "42".repeat(32) });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
  const provider = vi.spyOn(ReadingProgressClient.prototype, "test");
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-reader-test-password" } });
    const actorId = setup.json().user.id as string;
    const headers = { cookie: `mediarr_session=${setup.cookies.find(x => x.name === "mediarr_session")!.value}` };
    await runtime.mode.setObserve(false);
    const created = await app.inject({ method: "POST", url: "/api/v1/integrations", headers, payload: { kind: "komga", name: "Reader fixture", enabled: true, settings: { url: "https://reader.invalid", apiKey: "fixture-only", userId: "reader" } } });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    for (const drift of ["config", "actor", "mode"] as const) {
      provider.mockImplementationOnce(async () => {
        if (drift === "config") await db.updateTable("integrations").set({ name: "Changed during read" }).where("id", "=", id).execute();
        if (drift === "actor") await db.updateTable("users").set({ role: "user" }).where("id", "=", actorId).execute();
        if (drift === "mode") await runtime.mode.setObserve(true);
        return { ok: true, checkedAt: new Date().toISOString(), detail: "account-diagnostic-must-not-escape" };
      });
      const response = await app.inject({ method: "POST", url: `/api/v1/integrations/${id}/test`, headers });
      expect(response.statusCode, response.body).toBe(drift === "config" ? 409 : drift === "actor" ? 403 : 503);
      expect(response.body).not.toContain("account-diagnostic-must-not-escape");
      const stored = await db.selectFrom("integrations").select(["last_health", "last_health_at"]).where("id", "=", id).executeTakeFirstOrThrow();
      expect(stored.last_health).toBeNull(); expect(stored.last_health_at).toBeNull();
      await db.updateTable("users").set({ role: "admin" }).where("id", "=", actorId).execute();
      await runtime.mode.setObserve(false);
    }
    expect(provider).toHaveBeenCalledTimes(3);
  } finally { provider.mockRestore(); await app.close(); await ctx.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);
