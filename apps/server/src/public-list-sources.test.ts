import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("ST065 exposes an actual public-watchlist source, validates native URLs and seals application credentials", async () => {
  const ctx = await createSqliteTestDb();
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-public-list-source-"));
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, masterKey: "41".repeat(32) });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir,
    MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "public-list-source-fixture-password" } });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = { cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}` };
    await runtime.mode.setObserve(false);
    const listed = await app.inject({ url: "/api/v1/import-lists", headers });
    expect(listed.json().supportedKinds).toContain("letterboxd-watchlist");
    expect(listed.json().supportedKinds).not.toContain("imdb");
    for (const invalid of [{ domain: "series", url: "https://letterboxd.com/member/watchlist/" },
      { domain: "movie", url: "https://letterboxd.com/member/rss/" },
      { domain: "movie", url: "https://letterboxd.com/member/watchlist/?page=2" }]) {
      const response = await app.inject({ method: "POST", url: "/api/v1/import-lists", headers,
        payload: { name: "Invalid source", kind: "letterboxd-watchlist", enabled: false, ...invalid } });
      expect(response.statusCode, response.body).toBe(400);
    }
    const created = await app.inject({ method: "POST", url: "/api/v1/import-lists", headers,
      payload: { name: "Public watchlist", kind: "letterboxd-watchlist", domain: "movie",
        url: "https://letterboxd.com/member/watchlist/", enabled: false } });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const changed = await app.inject({ method: "PUT", url: `/api/v1/import-lists/${id}`, headers,
      payload: { url: "https://letterboxd.com/member/rss/" } });
    expect(changed.statusCode, changed.body).toBe(400);
    const saved = await app.inject({ method: "PUT", url: "/api/v1/metadata/providers/letterboxd/credentials",
      headers, payload: { secrets: { LETTERBOXD_CLIENT_ID: "fixture-app", LETTERBOXD_CLIENT_SECRET: "public-list-canary-secret" } } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.body).not.toContain("public-list-canary-secret");
    const row = await ctx.handle.db.selectFrom("metadata_provider_credentials").select("secrets")
      .where("provider", "=", "letterboxd").executeTakeFirstOrThrow();
    expect(row.secrets).not.toContain("public-list-canary-secret");
    expect(await runtime.metadataCredentials.resolve("letterboxd", "LETTERBOXD_CLIENT_SECRET")).toBe("public-list-canary-secret");
    const preview = await app.inject({ url: `/api/v1/import-lists/${id}/preview`, headers });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(await ctx.handle.db.selectFrom("list_items").selectAll().execute()).toEqual([]);
    await runtime.mode.setObserve(true);
    const held = await app.inject({ method: "POST", url: "/api/v1/import-lists", headers,
      payload: { name: "Held source", kind: "letterboxd-watchlist", domain: "movie",
        url: "https://letterboxd.com/member/watchlist/", enabled: false } });
    expect(held.statusCode, held.body).toBe(503);
  } finally {
    await app.close();
    await runtime.engine.stop();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
