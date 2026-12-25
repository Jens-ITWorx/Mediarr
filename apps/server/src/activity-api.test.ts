import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let temp: string;
let cookie: string;
let jobId: string;

beforeAll(async () => {
  temp = mkdtempSync(path.join(tmpdir(), "mediarr-activity-api-"));
  ctx = await createSqliteTestDb();
  runtime = createRuntime(ctx.handle.db);
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: temp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(temp, "no-web"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "activity-api-test" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  jobId = await runtime.engine.enqueue(
    "acquire.search",
    {},
    { resourceRef: "movie:test-activity", correlationId: "activity-api-correlation" }
  );
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(temp, { recursive: true, force: true });
});

describe("Activity API", () => {
  it("serves bounded active and detail responses through the public contract", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/activity/active?domain=movie&limit=20",
      headers: { cookie },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      page: { limit: 20, hasMore: false },
      items: [{ id: `job:${jobId}`, phase: "QUEUED", entityRef: "movie:test-activity" }],
    });
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/activity/${encodeURIComponent(`job:${jobId}`)}`,
      headers: { cookie },
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().activity.item.jobRef).toBe(jobId);
    expect(JSON.stringify(detail.json())).not.toContain("payload");
  });

  it("counts each tab under the same filters as its list (OP012/OP014)", async () => {
    const counts = await app.inject({ method: "GET", url: "/api/v1/activity/counts?domain=movie", headers: { cookie } });
    expect(counts.statusCode, counts.body).toBe(200);
    expect(counts.json().active).toEqual({ count: 1, more: false });
    const none = await app.inject({ method: "GET", url: "/api/v1/activity/counts?domain=book", headers: { cookie } });
    expect(none.json().active).toEqual({ count: 0, more: false });
  });

  it("serves the five stations to a signed-in reader only", async () => {
    const url = "/api/v1/activity/stations";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const stations = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(stations.statusCode, stations.body).toBe(200);
    expect(stations.json().stations.map((entry: { id: string }) => entry.id)).toEqual([
      "wanted",
      "choice",
      "download",
      "import",
      "subtitles",
    ]);
  });

  it("keeps the underlying command server-side EFFECT_DENIED in SHADOW_OBSERVE", async () => {
    await runtime.mode.setObserve(true);
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/activity/active",
      headers: { cookie },
    });
    expect(
      list.json().items[0].actions.find((action: { kind: string }) => action.kind === "CANCEL")
    ).toMatchObject({ enabled: false });
    const denied = await app.inject({
      method: "POST",
      url: `/api/v1/jobs/${jobId}/cancel`,
      headers: { cookie },
    });
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
  });

  it("requires authentication", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/activity/active" })).statusCode).toBe(
      401
    );
  });
});
