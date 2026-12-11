import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { AdapterRegistry, QBittorrentAdapter } from "@mediarr/download-clients";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { observeDownloadClients } from "./services/downloadObservation.js";
import { clientStorageBinding, reportedClientStorage } from "./services/clientReportedStorage.js";

const ctx = await createSqliteTestDb(), db = ctx.handle.db;
const directory = mkdtempSync(path.join(tmpdir(), "mediarr-client-space-")), clientId = randomUUID();
const runtime = createRuntime(db, { dataDir: directory });
const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
let cookie: string, requests = 0, unavailable = false;
const adapter = new QBittorrentAdapter({ request: async (raw: string | URL): Promise<SafeResponse> => {
  requests++; const url = String(raw), login = url.includes("/login"), version = url.includes("/version"), preferences = url.includes("/preferences");
  if (unavailable && url.includes("getFreeSpaceAtPath")) throw new Error("fixture endpoint unavailable");
  const value = preferences ? { save_path: "/remote/private/complete", temp_path_enabled: true, temp_path: "/remote/private/incomplete", mail_notification_password: "never-expose" } : [];
  const text = login ? "Ok." : version ? "5.2.0" : url.includes("getFreeSpaceAtPath") ? "1024" : JSON.stringify(value);
  return { statusCode: 200, headers: login ? { "set-cookie": "SID=fixture" } : {}, body: Buffer.from(text), url, text: () => text, json: () => value };
} } as unknown as SafeHttpClient);
const registry = new AdapterRegistry(); registry.register(adapter);
async function observe() { await observeDownloadClients(db, registry, undefined, { safeMessage: () => "fixture error" }); }
async function stored() { return db.selectFrom("download_clients").selectAll().where("id", "=", clientId).executeTakeFirstOrThrow(); }
async function project() { return reportedClientStorage(await stored(), await db.selectFrom("download_client_health").selectAll().where("client_id", "=", clientId).executeTakeFirst(), undefined, true); }
beforeAll(async () => {
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "space-admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}`;
  const at = nowIso();
  await db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "qbittorrent", enabled: 1, priority: 0, host: "fixture.example", port: 8080,
    use_ssl: 0, url_base: null, username: "fixture", password: null, api_key: null, category: null, settings: '{"customToken":"keep-me"}', created_at: at, updated_at: at }).execute();
});
afterAll(async () => { await app.close(); await runtime.stop(); await ctx.cleanup(); rmSync(directory, { recursive: true, force: true }); });

it("records upstream capacity only, exposes free-only low warnings without paths, and refuses stale/unhealthy/config-drift proof", async () => {
  await observe(); const row = await stored(), health = await db.selectFrom("download_client_health").selectAll().where("client_id", "=", clientId).executeTakeFirstOrThrow();
  expect(await project()).toMatchObject({ state: "reported", folders: [{ role: "default-save", freeBytes: 1024, totalBytes: null, state: "low" }, { role: "incomplete", state: "low" }] });
  expect(health.storage_evidence).not.toContain("remote/private"); expect(health.storage_evidence).not.toContain("never-expose");
  expect(reportedClientStorage(row, health, undefined, false).reason).toBe("unsupported");
  expect(reportedClientStorage(row, { ...health, state: "failed" }, undefined, true).reason).toBe("client-unhealthy");
  expect(reportedClientStorage({ ...row, host: "changed.example" }, health, undefined, true).reason).toBe("configuration-changed");
  const old = JSON.parse(health.storage_evidence!); old.observedAt = "2020-01-01T00:00:00.000Z";
  expect(reportedClientStorage(row, { ...health, storage_evidence: JSON.stringify(old) }, undefined, true).reason).toBe("stale");
  unavailable = true; await observe(); expect(await project()).toMatchObject({ state: "unknown", reason: "read-failed", folders: [] });
  unavailable = false;
});

it("uses cached authenticated GET and current-admin/Observe/CAS threshold saves without losing other settings", async () => {
  // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
  await runtime.mode.setObserve(true);
  await observe(); const before = requests;
  const legacy = { ...await stored(), id: randomUUID(), name: "Legacy fixture", kind: "removed-legacy-client", enabled: 0 };
  await db.insertInto("download_clients").values(legacy).execute();
  const headers = { cookie }, url = `/api/v1/download-clients/${clientId}/storage-warning`;
  const response = await app.inject({ url: "/api/v1/download-clients", headers });
  expect(response.statusCode, response.body).toBe(200); expect(requests).toBe(before);
  const storage = response.json().clients.find((row: { id: string }) => row.id === clientId).reportedStorage;
  expect(storage).toMatchObject({ state: "reported", warning: { minFreeBytes: 20 * 1024 ** 3, enabled: true } });
  expect(response.json().clients.find((row: { id: string }) => row.id === legacy.id).reportedStorage).toMatchObject({ state: "unknown", reason: "unsupported" });
  expect(JSON.stringify(storage)).not.toContain("remote/private"); expect(JSON.stringify(storage)).not.toContain("configBinding");
  const payload = { minFreeBytes: 0, expectedRevision: storage.warning.revision };
  expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(503);
  await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
  const saved = await app.inject({ method: "PUT", url, headers, payload }); expect(saved.statusCode, saved.body).toBe(200);
  expect(JSON.parse((await stored()).settings)).toEqual({ customToken: "keep-me", downloadSpaceMinFreeBytes: 0 });
  expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(409);
  await observe(); expect(await project()).toMatchObject({ warning: { enabled: false }, folders: [{ state: "disabled" }, { state: "disabled" }] });
  const generic = await app.inject({ method: "PUT", url: `/api/v1/download-clients/${clientId}`, headers, payload: { settings: { downloadSpaceMinFreeBytes: 0,
    pathMappings: [{ remotePrefix: "/remote", localPrefix: directory }] } } });
  expect(generic.statusCode, generic.body).toBe(200);
  expect(JSON.parse((await stored()).settings).customToken).toBe("keep-me");
  const latest = await stored(); expect(clientStorageBinding(latest)).not.toBe("");
  await db.updateTable("users").set({ role: "user" }).where("username", "=", "space-admin").execute();
  expect((await app.inject({ method: "PUT", url, headers, payload: { minFreeBytes: 512, expectedRevision: latest.updated_at } })).statusCode).toBe(403);
}, 60_000);
