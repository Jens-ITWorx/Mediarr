import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MediaServerClient } from "@mediarr/integrations";
import { buildApp } from "../app.js";
import { createRuntime } from "../services/runtime.js";

it("reviews the actual Plex account without saving, then preserves explicit account binding through legacy edits and refuses stale/revoked writes", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db;
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-plex-account-"));
  const runtime = createRuntime(db, { dataDir: directory });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "none") });
  const native = vi.spyOn(MediaServerClient.prototype, "musicAccount").mockResolvedValue("7");
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "Test-password-123!" } });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = { cookie: `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` };
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    const id = randomUUID(), at = nowIso(), url = `/api/v1/integrations/${id}`;
    await db.insertInto("integrations").values({ id, kind: "plex", name: "Plex", enabled: 1, settings: JSON.stringify({ url: "https://plex.example", token: "fixture-secret", pathMappings: [] }), last_health: null, last_health_at: null, created_at: at, updated_at: at }).execute();
    const original = await app.inject({ url: `${url}/music-account`, headers });
    expect(original.statusCode, original.body).toBe(200); expect(original.json().accountId).toBeNull();
    const revision = original.json().revision as string;
    const preview = await app.inject({ method: "POST", url: `${url}/music-account/preview`, headers, payload: { expectedRevision: revision } });
    expect(preview.statusCode, preview.body).toBe(200); expect(preview.json()).toEqual({ revision, accountId: "7" });
    expect(JSON.parse((await db.selectFrom("integrations").select("settings").where("id", "=", id).executeTakeFirstOrThrow()).settings).userId).toBeUndefined();
    expect((await app.inject({ method: "PUT", url: `${url}/music-account`, headers, payload: { expectedRevision: revision, accountId: "7" } })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const saved = await app.inject({ method: "PUT", url: `${url}/music-account`, headers, payload: { expectedRevision: revision, accountId: "7" } });
    expect(saved.statusCode, saved.body).toBe(200); expect(saved.json().revision).not.toBe(revision);
    expect((await app.inject({ method: "PUT", url: `${url}/music-account`, headers, payload: { expectedRevision: revision, accountId: null } })).statusCode).toBe(409);
    const legacy = await app.inject({ method: "PUT", url, headers, payload: { settings: { url: "https://plex.example", token: "•••", pathMappings: [] } } });
    expect(legacy.statusCode, legacy.body).toBe(200);
    const current = JSON.parse((await db.selectFrom("integrations").select("settings").where("id", "=", id).executeTakeFirstOrThrow()).settings);
    expect(current).toMatchObject({ userId: "7", token: "fixture-secret" }); expect(current.mediarrMusicAccountRevision).toBeTruthy();
    expect((await app.inject({ method: "PUT", url, headers, payload: { settings: { userId: "8" } } })).statusCode).toBe(400);
    native.mockImplementationOnce(async () => { await db.updateTable("users").set({ disabled_at: nowIso() }).execute(); return "7"; });
    const fresh = await app.inject({ url: `${url}/music-account`, headers });
    const revoked = await app.inject({ method: "POST", url: `${url}/music-account/preview`, headers, payload: { expectedRevision: fresh.json().revision } });
    expect(revoked.statusCode, revoked.body).toBe(403);
    expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  } finally { native.mockRestore(); await app.close(); await runtime.stop(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
});
