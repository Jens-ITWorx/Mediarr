import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { HttpRequester } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * yt-dlp update routes (master TODO 317): admin status, the auto-update toggle (default ON) and
 * Update now, which enqueues the durable job and is refused under Observe/deny-all.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const requested: string[] = [];
const offline: HttpRequester = {
  async request(url) {
    requested.push(String(url));
    throw new Error("offline fixture");
  },
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ytdlp-routes-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
    directMediaHttp: offline,
  });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("yt-dlp update routes", () => {
  it("reports status with auto-update on by default and the bundled binary active", async () => {
    const status = await app.inject({ method: "GET", url: "/api/v1/creators/extractor/updates", headers: { cookie } });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ autoUpdate: true, activeSource: "bundled", lastResult: null, blocked: null });
    const anonymous = await app.inject({ method: "GET", url: "/api/v1/creators/extractor/updates" });
    expect(anonymous.statusCode).toBe(401);
  });

  it("toggles auto-update and enqueues Update now as the durable job", async () => {
    const off = await app.inject({
      method: "PUT",
      url: "/api/v1/creators/extractor/updates/settings",
      headers: { cookie },
      payload: { autoUpdate: false },
    });
    expect(off.statusCode).toBe(200);
    const status = await app.inject({ method: "GET", url: "/api/v1/creators/extractor/updates", headers: { cookie } });
    expect(status.json().autoUpdate).toBe(false);

    const run = await app.inject({ method: "POST", url: "/api/v1/creators/extractor/updates/run", headers: { cookie } });
    expect(run.statusCode).toBe(200);
    const job = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["type", "payload"])
      .where("id", "=", run.json().jobId)
      .executeTakeFirstOrThrow();
    expect(job.type).toBe("creator.ytdlp-update");
    expect(JSON.parse(job.payload)).toEqual({ manual: true });

    // the handler records the failure and keeps the bundled binary
    const result = await runtime.ytdlpUpdates.runUpdate({ manual: true });
    expect(result.result).toBe("failed");
    expect(requested).toEqual(["https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"]);
    const after = await app.inject({ method: "GET", url: "/api/v1/creators/extractor/updates", headers: { cookie } });
    expect(after.json()).toMatchObject({ lastResult: "failed", lastError: "offline fixture", activeSource: "bundled" });
  });

  it("blocks Update now under Observe/deny-all and surfaces it in the status", async () => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    const status = await app.inject({ method: "GET", url: "/api/v1/creators/extractor/updates", headers: { cookie } });
    expect(status.json().blocked).toMatch(/side effects denied/);
    const run = await app.inject({ method: "POST", url: "/api/v1/creators/extractor/updates/run", headers: { cookie } });
    expect(run.statusCode).toBe(503);
    const toggle = await app.inject({
      method: "PUT",
      url: "/api/v1/creators/extractor/updates/settings",
      headers: { cookie },
      payload: { autoUpdate: true },
    });
    expect(toggle.statusCode).toBe(503);
  });
});
