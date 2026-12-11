import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-repair-api-")),
  ctx = await createSqliteTestDb(),
  runtime = createRuntime(ctx.handle.db, { dataDir: tmp });
const app = await buildApp({
  config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
  dbHandle: ctx.handle,
  runtime,
  webDistDir: path.join(tmp, "no-web"),
});
let cookie: string;
beforeAll(async () => {
  await app.ready();
  const r = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${r.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
const req = (method: "POST" | "GET", url: string, payload?: object) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });

it("repairs through authenticated preview, rejects stale replay and keeps Observe read-only", async () => {
  const saved = await req("POST", "/policy/formats/apply", {
    formats: [
      { name: "Repair fixture", spec: { conditions: [{ type: "title", patterns: ["OLD"] }] } },
    ],
    expectedVersion: 0,
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const formatId = (await req("GET", "/policy/formats")).json().formats[0].id;
  const body = {
    formatId,
    sourceApp: "radarr",
    donorFormat: {
      name: "Repair fixture",
      specifications: [{ implementation: "ReleaseTitleSpecification", fields: { value: "NEW" } }],
    },
  };
  const unauthorized = await app.inject({
    method: "POST",
    url: "/api/v1/migration/formats/repair/preview",
    payload: body,
  });
  expect(unauthorized.statusCode).toBe(401);
  const preview = await req("POST", "/migration/formats/repair/preview", body);
  expect(preview.statusCode, preview.body).toBe(200);
  const applyBody = { ...body, previewHash: preview.json().previewHash, reviewed: true };
  expect(
    (await req("POST", "/migration/formats/repair/apply", { ...applyBody, reviewed: false }))
      .statusCode
  ).toBe(400);
  const applied = await req("POST", "/migration/formats/repair/apply", applyBody);
  expect(applied.statusCode, applied.body).toBe(200);
  expect((await req("POST", "/migration/formats/repair/apply", applyBody)).statusCode).toBe(409);
  const enter = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/observe",
    headers: { cookie },
    payload: { enabled: true },
  });
  expect(enter.statusCode, enter.body).toBe(200);
  const observed = await req("POST", "/migration/formats/repair/preview", body);
  expect(observed.statusCode, observed.body).toBe(200);
  const denied = await req("POST", "/migration/formats/repair/apply", {
    ...body,
    previewHash: observed.json().previewHash,
    reviewed: true,
  });
  expect(denied.statusCode).toBe(503);
  expect((await req("GET", "/policy/formats")).json().formats[0].id).toBe(formatId);
});
