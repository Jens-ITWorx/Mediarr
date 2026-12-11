import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { AUTHORIZED_ROLES, WAVE1_ROUTE_AUTHORIZATION, isRoleAuthorized } from "./plugins/auth.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let userCookie: string;
let userId: string;

async function login(username: string, password: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  expect(response.statusCode, response.body).toBe(200);
  return `mediarr_session=${response.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-authz-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  await ensureDefaultPolicies(dbCtx.handle.db);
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
  adminCookie = `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;

  const user = await createUser(dbCtx.handle.db, {
    username: "normal-user",
    password: "correct-horse-battery-user",
    role: "user",
  });
  userId = user.id;
  userCookie = await login("normal-user", "correct-horse-battery-user");
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Wave-1 authorization matrix", () => {
  it("keeps read/search available to authenticated users and every effect/control action admin-only", () => {
    expect(AUTHORIZED_ROLES).toEqual({
      READ_SEARCH: ["admin", "operator", "user"],
      ACQUIRE_MUTATE: ["admin", "operator"],
      JOB_CONTROL: ["admin", "operator"],
      ADMIN_CONFIGURATION: ["admin"],
      SECURITY_CONTROL: ["admin"],
    });
    expect(isRoleAuthorized("user", WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read)).toBe(true);
    expect(isRoleAuthorized("user", WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.acquire)).toBe(
      false
    );
    expect(isRoleAuthorized("user", WAVE1_ROUTE_AUTHORIZATION.jobs.cancel)).toBe(false);
    for (const action of [
      WAVE1_ROUTE_AUTHORIZATION.downloadClientControls,
      WAVE1_ROUTE_AUTHORIZATION.workbench,
      WAVE1_ROUTE_AUTHORIZATION.recoveryAndQuarantine,
      WAVE1_ROUTE_AUTHORIZATION.importLists,
      WAVE1_ROUTE_AUTHORIZATION.notificationRules,
      WAVE1_ROUTE_AUTHORIZATION.desiredState,
      WAVE1_ROUTE_AUTHORIZATION.updateChecks,
      WAVE1_ROUTE_AUTHORIZATION.adminMfaActions,
    ]) {
      expect(isRoleAuthorized("user", action), action).toBe(false);
      // an operator acquires and controls jobs, but never configures or touches security
      expect(isRoleAuthorized("operator", action), action).toBe(false);
      expect(isRoleAuthorized("admin", action), action).toBe(true);
    }
  });

  it("enforces unauthenticated / user / admin policy on representative read and search APIs", async () => {
    const unauthenticated = await app.inject({ method: "GET", url: "/api/v1/jobs" });
    expect(unauthenticated.statusCode).toBe(401);

    for (const cookie of [userCookie, adminCookie]) {
      const jobs = await app.inject({
        method: "GET",
        url: "/api/v1/jobs",
        headers: { cookie },
      });
      expect(jobs.statusCode, jobs.body).toBe(200);
      const decisions = await app.inject({
        method: "GET",
        url: "/api/v1/decisions?limit=1",
        headers: { cookie },
      });
      expect(decisions.statusCode, decisions.body).toBe(200);
    }
  });

  it("denies normal-user acquisition and job cancellation, while admin controls the job", async () => {
    const candidateBody = {
      resourceRef: "movie:missing",
      groupKey: "candidate:missing",
      attemptId: "838f7c3e-4d25-4f37-89e5-e2d4f3b6c852",
    };
    const deniedAcquire = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie: userCookie },
      payload: candidateBody,
    });
    expect(deniedAcquire.statusCode, deniedAcquire.body).toBe(403);

    // The admin passes authorization. No matching search attempt exists, so business logic returns
    // NOT_FOUND; critically it is not an authorization refusal.
    const adminAcquire = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie: adminCookie },
      payload: candidateBody,
    });
    expect(adminAcquire.statusCode).not.toBe(401);
    expect(adminAcquire.statusCode).not.toBe(403);

    const jobId = await runtime.engine.enqueue("sessions.cleanup", {});
    const deniedCancel = await app.inject({
      method: "POST",
      url: `/api/v1/jobs/${jobId}/cancel`,
      headers: { cookie: userCookie },
    });
    expect(deniedCancel.statusCode, deniedCancel.body).toBe(403);
    expect((await runtime.engine.get(jobId))?.status).toBe("queued");

    const adminCancel = await app.inject({
      method: "POST",
      url: `/api/v1/jobs/${jobId}/cancel`,
      headers: { cookie: adminCookie },
    });
    expect(adminCancel.statusCode, adminCancel.body).toBe(200);
    expect((await runtime.engine.get(jobId))?.status).toBe("cancelled");
  });

  it("keeps admin-operational read surfaces (backups, onboarding, migration reports) admin-only", async () => {
    for (const url of [
      "/api/v1/system/backups",
      "/api/v1/system/onboarding",
      "/api/v1/migration/reports",
    ]) {
      const asUser = await app.inject({ method: "GET", url, headers: { cookie: userCookie } });
      expect(asUser.statusCode, `${url} as user: ${asUser.body}`).toBe(403);
      const asAdmin = await app.inject({ method: "GET", url, headers: { cookie: adminCookie } });
      expect(asAdmin.statusCode, `${url} as admin: ${asAdmin.body}`).not.toBe(403);
    }
  });

  it("keeps Restore/Rebuild and representation-gap integrity reads admin-only", async () => {
    for (const url of [
      "/api/v1/workbench/restore-rebuild/preflight",
      "/api/v1/workbench/representation-gaps?limit=10",
    ]) {
      const asUser = await app.inject({
        method: "GET",
        url,
        headers: { cookie: userCookie },
      });
      expect(asUser.statusCode, `${url} as user: ${asUser.body}`).toBe(403);
      const asAdmin = await app.inject({
        method: "GET",
        url,
        headers: { cookie: adminCookie },
      });
      expect(asAdmin.statusCode, `${url} as admin: ${asAdmin.body}`).toBe(200);
      expect(asAdmin.body).not.toContain("/mnt/");
      expect(asAdmin.body).not.toContain("/library/");
    }
  });

  it("keeps configuration and security control admin-only", async () => {
    const userConfig = await app.inject({
      method: "GET",
      url: "/api/v1/policy/sources",
      headers: { cookie: userCookie },
    });
    expect(userConfig.statusCode, userConfig.body).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/policy/sources",
          headers: { cookie: adminCookie },
        })
      ).statusCode
    ).toBe(200);

    const userSecurity = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${userId}/sessions/revoke`,
      headers: { cookie: userCookie },
    });
    expect(userSecurity.statusCode, userSecurity.body).toBe(403);
    const adminSecurity = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${userId}/sessions/revoke`,
      headers: { cookie: adminCookie },
    });
    expect(adminSecurity.statusCode, adminSecurity.body).toBe(200);
  });

  it("applies DENY_ALL independently after role authorization", async () => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })
      )
      .execute();
    try {
      const denied = await app.inject({
        method: "POST",
        url: "/api/v1/search/acquire-candidate",
        headers: { cookie: adminCookie },
        payload: {
          resourceRef: "movie:missing",
          groupKey: "candidate:missing",
          attemptId: "838f7c3e-4d25-4f37-89e5-e2d4f3b6c852",
        },
      });
      expect(denied.statusCode, denied.body).toBe(503);
      expect(denied.json().code).toBe("EFFECT_DENIED");
    } finally {
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    }
  });
});
