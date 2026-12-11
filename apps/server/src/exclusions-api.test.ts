import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let userCookie: string;

function cookieFrom(response: { cookies: { name: string; value: string }[] }): string {
  const cookie = response.cookies.find((entry) => entry.name === "mediarr_session");
  if (!cookie) throw new Error("session cookie missing");
  return `mediarr_session=${cookie.value}`;
}

async function login(username: string, password: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  expect(response.statusCode, response.body).toBe(200);
  return cookieFrom(response);
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-exclusions-api-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery-admin" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = cookieFrom(setup);
  await createUser(dbCtx.handle.db, {
    username: "normal-user",
    password: "correct-horse-battery-user",
    role: "user",
  });
  userCookie = await login("normal-user", "correct-horse-battery-user");
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("acquisition exclusions API", () => {
  it("keeps configuration admin-only and exposes exact scope/audit data", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/exclusions" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/exclusions", headers: { cookie: userCookie } }))
        .statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/exclusions",
          headers: { cookie: userCookie },
          payload: {
            scopeType: "global",
            title: "Global",
            reason: "not for normal users",
          },
        })
      ).statusCode
    ).toBe(403);

    const global = await app.inject({
      method: "POST",
      url: "/api/v1/exclusions",
      headers: { cookie: adminCookie },
      payload: {
        scopeType: "global",
        title: "Global intake pause",
        reason: "reviewing the queue",
        detail: "resume after the audit",
      },
    });
    expect(global.statusCode, global.body).toBe(201);
    const globalId = global.json().exclusion.id as string;

    const item = await app.inject({
      method: "POST",
      url: "/api/v1/exclusions",
      headers: { cookie: adminCookie },
      payload: {
        scopeType: "item",
        resourceRef: "movie:movie-1",
        title: "Movie 1",
        reason: "already owned elsewhere",
      },
    });
    expect(item.statusCode, item.body).toBe(201);

    const representation = await app.inject({
      method: "POST",
      url: "/api/v1/exclusions",
      headers: { cookie: adminCookie },
      payload: {
        scopeType: "representation",
        resourceRef: "movie:movie-1",
        representationSlot: "2160p",
        title: "Movie 1 UHD",
        reason: "UHD storage retired",
      },
    });
    expect(representation.statusCode, representation.body).toBe(201);

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/exclusions",
      headers: { cookie: adminCookie },
      payload: {
        scopeType: "item",
        resourceRef: "movie:movie-1",
        representationSlot: "2160p",
        title: "Invalid",
        reason: "use representation scope",
      },
    });
    expect(invalid.statusCode).toBe(400);

    const active = await app.inject({
      method: "GET",
      url: "/api/v1/exclusions",
      headers: { cookie: adminCookie },
    });
    expect(active.statusCode, active.body).toBe(200);
    expect(active.json().exclusions).toHaveLength(3);
    expect(active.json().exclusions.map((row: { scopeType: string }) => row.scopeType)).toEqual(
      expect.arrayContaining(["global", "item", "representation"])
    );

    const cleared = await app.inject({
      method: "POST",
      url: `/api/v1/exclusions/${globalId}/clear`,
      headers: { cookie: adminCookie },
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toEqual({ id: globalId, cleared: true });
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/v1/exclusions/${globalId}`,
          headers: { cookie: adminCookie },
        })
      ).statusCode
    ).toBe(404);

    const audit = await app.inject({
      method: "GET",
      url: "/api/v1/exclusions?includeCleared=true",
      headers: { cookie: adminCookie },
    });
    expect(audit.statusCode, audit.body).toBe(200);
    expect(
      audit.json().exclusions.find((row: { id: string }) => row.id === globalId).clearedBy
    ).toEqual(expect.any(String));
    const events = await app.inject({
      method: "GET",
      url: "/api/v1/events?type=acquisition.exclusion.created&limit=10",
      headers: { cookie: adminCookie },
    });
    expect(events.statusCode, events.body).toBe(200);
    expect(events.json().events).toHaveLength(3);
  });
});
