import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** SN025/SN033/SN059/SN075: per-account shell choices ride along on the session read. */
describe("shell preferences per account", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;

  const setDenyAll = async (on: boolean) => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: new Date().toISOString() })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: on ? "1" : "0" }))
      .execute();
  };

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-shell-prefs-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
    app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  });

  afterAll(async () => {
    await app.close();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("saves shortcut keys, menu order and seen cards and returns them on the session", async () => {
    await setDenyAll(false);
    const before = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
    expect(before.json().preferences.shell).toBeNull();
    // SN075: the account was just created, so the short tour may be offered
    expect(before.json().preferences.newAccount).toBe(true);
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/account/shell-preferences",
      headers: { cookie },
      payload: { shortcuts: { "g m": "g f" }, navOrder: ["/audiobooks", "/movies", "/movies"], tourDone: true, whatsNewSeen: "2026-11" },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().shell).toEqual({ shortcuts: { "g m": "g f" }, navOrder: ["/audiobooks", "/movies"], tourDone: true, whatsNewSeen: "2026-11" });
    const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
    expect(session.json().preferences.shell.navOrder).toEqual(["/audiobooks", "/movies"]);
  });

  it("rejects malformed keys and paths", async () => {
    for (const payload of [{ shortcuts: { "ctrl+x": "g f" } }, { navOrder: ["https://evil"] }, { other: 1 }]) {
      const bad = await app.inject({ method: "PUT", url: "/api/v1/account/shell-preferences", headers: { cookie }, payload });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it("stays guarded under Observe and keeps what was stored", async () => {
    await setDenyAll(true);
    const refused = await app.inject({ method: "PUT", url: "/api/v1/account/shell-preferences", headers: { cookie }, payload: { tourDone: false } });
    expect(refused.statusCode).toBe(503);
    const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
    expect(session.json().preferences.shell.tourDone).toBe(true);
    await setDenyAll(false);
  });
});
