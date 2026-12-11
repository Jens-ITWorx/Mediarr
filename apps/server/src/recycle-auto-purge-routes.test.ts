import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

// S2 — the owner switch for the scheduled recycle purge: default ON/30 days, admin-only, PUT gated.
it("serves the recycle auto-purge setting (default off) and gates its writes", async () => {
  const ctx = await createSqliteTestDb();
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-recycle-auto-purge-"));
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "synthetic-recycle-auto-purge" },
    });
    expect(setup.statusCode).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const url = "/api/v1/storage/recycle-auto-purge";
    const denyAll = (value: "0" | "1") =>
      ctx.handle.db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value, updated_at: nowIso() })
        .onConflict((c) => c.column("key").doUpdateSet({ value }))
        .execute();

    expect((await app.inject({ url })).statusCode).toBe(401);
    const initial = await app.inject({ url, headers: { cookie } });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ enabled: true, days: 30 });

    await denyAll("1");
    const denied = await app.inject({
      method: "PUT",
      url,
      headers: { cookie },
      payload: { enabled: false, days: 30 },
    });
    expect(denied.statusCode).toBeGreaterThanOrEqual(400);
    expect((await app.inject({ url, headers: { cookie } })).json()).toEqual({
      enabled: true,
      days: 30,
    });

    await denyAll("0");
    const invalid = await app.inject({
      method: "PUT",
      url,
      headers: { cookie },
      payload: { enabled: true, days: 0 },
    });
    expect(invalid.statusCode).toBe(400);
    const saved = await app.inject({
      method: "PUT",
      url,
      headers: { cookie },
      payload: { enabled: false, days: 60 },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ enabled: false, days: 60 });
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
