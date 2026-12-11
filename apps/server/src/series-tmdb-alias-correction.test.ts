import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import { expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("previews through the configured TMDB provider and keeps Apply denied in Observe", async () => {
  const requests: string[] = [];
  const provider = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(path);
    const body = path.endsWith("/find/202") ? { tv_results: [{ id: 303 }] }
      : path.endsWith("/tv/303") ? { id: 303, name: "Reviewed series", seasons: [], external_ids: { tvdb_id: 202 } }
        : null;
    response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("TMDB_ENDPOINT", "http://127.0.0.1:" + (provider.address() as AddressInfo).port);
  vi.stubEnv("TMDB_API_KEY", "disposable-test-key");
  const context = await createSqliteTestDb();
  const dataDir = await mkdtemp(join(tmpdir(), "mediarr-alias-route-"));
  const db = context.handle.db;
  const runtime = createRuntime(db, { dataDir, appConfig: { allowPrivateHosts: ["127.0.0.1"] } });
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dataDir, MEDIARR_LOG_LEVEL: "error", MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
  const app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    const owner = await new SeriesRepository(db).create({ title: "Reviewed series" });
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(owner, { provider: "tmdb", namespace: "series", value: "101", confidence: 0.8 });
    await identities.setExternalAlias(owner, { provider: "tvdb", namespace: "series", value: "202" });
    await db.updateTable("app_settings").set({ value: "1" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const url = "/api/v1/series/" + owner + "/tmdb-alias-correction";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-correct-horse-battery" } });
    const headers = { cookie: "mediarr_session=" + setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value };
    const preview = await app.inject({ method: "GET", url, headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      currentTmdbId: "101", proposedTmdbId: "303", tvdbId: "202", canApply: true, blockedReason: null, fileLinkCount: 0,
    });
    expect(requests.map((path) => path.replace(/^\/3/, ""))).toEqual(["/find/202", "/tv/303"]);
    const payload = { evidenceRevision: preview.json().evidenceRevision };
    const denied = await app.inject({ method: "PUT", url, headers, payload });
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    expect(requests).toHaveLength(2);
    expect(await identities.findByExternalAlias("tmdb", "series", "101")).toEqual([owner]);
    await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const applied = await app.inject({ method: "PUT", url, headers, payload });
    expect(applied.statusCode).toBe(200);
    expect(await identities.findByExternalAlias("tmdb", "series", "303")).toEqual([owner]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  } finally {
    await runtime.stop();
    await app.close();
    await context.cleanup();
    await rm(dataDir, { force: true, recursive: true });
    await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
    vi.unstubAllEnvs();
  }
}, 60_000);
