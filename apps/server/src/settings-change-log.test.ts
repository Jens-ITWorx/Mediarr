import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { classifySettingsChange, fieldNames } from "./services/settingsChangeLog.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("settings change classification (ST003)", () => {
  it("records settings areas and ignores reads, tests, previews and activity", () => {
    expect(classifySettingsChange("PUT", "/api/v1/indexers/:id")).toEqual({ area: "indexers", action: "changed" });
    expect(classifySettingsChange("POST", "/api/v1/indexers")).toEqual({ area: "indexers", action: "added" });
    expect(classifySettingsChange("DELETE", "/api/v1/download-clients/:id")).toEqual({
      area: "download-clients",
      action: "removed",
    });
    expect(classifySettingsChange("POST", "/api/v1/download-clients/:id/credentials")).toEqual({
      area: "download-clients",
      action: "applied",
    });
    expect(classifySettingsChange("PUT", "/api/v1/operations/observe")).toEqual({ area: "runtime", action: "changed" });
    expect(classifySettingsChange("POST", "/api/v1/policy/profiles/:id/archive")).toEqual({
      area: "profiles",
      action: "applied",
    });
    for (const [method, route] of [
      ["GET", "/api/v1/indexers"],
      ["POST", "/api/v1/indexers/:id/test"],
      ["POST", "/api/v1/indexers/test-all"],
      ["POST", "/api/v1/policy/simulate"],
      ["POST", "/api/v1/config/import/preview"],
      ["POST", "/api/v1/download-clients/observe"],
      ["POST", "/api/v1/download-clients/adoption/apply"],
      ["PUT", "/api/v1/download-clients/:id/jobs/:externalId/category"],
      ["POST", "/api/v1/notifications/targets/:id/test"],
      ["POST", "/api/v1/library/movies"],
    ] as const)
      expect(classifySettingsChange(method, route), `${method} ${route}`).toBeNull();
  });

  it("keeps field names only, bounded, and never values", () => {
    expect(fieldNames({ password: "hunter2", apiKey: "abc", host: "x" })).toEqual(["apiKey", "host", "password"]);
    expect(fieldNames(["a"])).toEqual([]);
    expect(fieldNames(null)).toEqual([]);
    expect(fieldNames(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, i])))).toHaveLength(40);
  });
});

describe("GET /settings/history (ST003)", () => {
  it("records a successful change centrally, skips refused ones, and serves admins only", async () => {
    const ctx = await createSqliteTestDb();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-settings-history-"));
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: config.dataDir });
    const app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-web") });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    });

    expect((await app.inject({ method: "GET", url: "/api/v1/settings/history" })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;

    const observe = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: true },
    });
    expect(observe.statusCode, observe.body).toBe(200);
    // Under Observe a settings mutation is refused (503) and must not appear as a change.
    const refused = await app.inject({
      method: "POST",
      url: "/api/v1/root-folders",
      headers: { cookie },
      payload: { path: "/media/movies", domain: "movie" },
    });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);

    const history = await app.inject({ method: "GET", url: "/api/v1/settings/history", headers: { cookie } });
    expect(history.statusCode, history.body).toBe(200);
    const body = history.json() as { entries: { area: string; action: string; fields: string[]; actor: { username: string } | null }[]; next: string | null };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      area: "runtime",
      action: "changed",
      fields: ["enabled"],
      actor: { username: "admin" },
    });
    expect(JSON.stringify(body)).not.toContain("correct-horse-battery");

    const filtered = await app.inject({ method: "GET", url: "/api/v1/settings/history?area=indexers", headers: { cookie } });
    expect((filtered.json() as { entries: unknown[] }).entries).toEqual([]);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/settings/history?cursor=bogus", headers: { cookie } })).statusCode
    ).toBe(400);
  }, 60_000);
});
