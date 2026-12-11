import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { issueToken, validateToken } from "./services/tokens.js";

/** Master TODO 322 — Admin / Operator / Viewer roles and reviewed account management. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let admin: string;
const ADMIN_PASSWORD = "correct-horse-battery";

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rbac-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  admin = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: ADMIN_PASSWORD },
    })
  );
});

afterAll(async () => {
  await app.close();
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function login(username: string, password: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  expect(res.statusCode).toBe(200);
  return cookieOf(res);
}

describe("roles", () => {
  it("creates operator and viewer accounts with the admin's password re-proven", async () => {
    const create = (username: string, role: string, adminPassword = ADMIN_PASSWORD) =>
      app.inject({
        method: "POST",
        url: "/api/v1/admin/users",
        headers: { cookie: admin },
        payload: { username, password: "operator-password-1", role, adminPassword },
      });
    // Reproof failure refuses this action; the already valid session remains usable.
    expect((await create("op", "operator", "wrong-password")).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/v1/auth/session", headers: { cookie: admin } })).statusCode).toBe(200);
    // A bad primary login is still unauthenticated, unlike a failed action reproof.
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "wrong-password" } })).statusCode).toBe(401);
    expect((await create("op", "operator")).statusCode).toBe(201);
    expect((await create("viewer", "user")).statusCode).toBe(201);
    expect((await create("op", "user")).statusCode).toBe(409);
  });

  it("lets an operator control jobs but not configuration or security; a viewer only reads", async () => {
    const operator = await login("op", "operator-password-1");
    const viewer = await login("viewer", "operator-password-1");
    const job = await runtime.engine.enqueue(
      "sessions.cleanup",
      {},
      { runAt: new Date(Date.now() + 3_600_000).toISOString() }
    );
    const cancel = (cookie: string) =>
      app.inject({ method: "POST", url: `/api/v1/jobs/${job}/cancel`, headers: { cookie } });
    expect((await cancel(viewer)).statusCode).toBe(403);
    expect([200, 202, 204, 409]).toContain((await cancel(operator)).statusCode);
    // configuration and security stay admin-only
    const config = await app.inject({
      method: "PUT",
      url: "/api/v1/extensions/mediarr.notifications/enabled",
      headers: { cookie: operator },
      payload: { enabled: false },
    });
    expect(config.statusCode).toBe(403);
    const users = await app.inject({
      method: "GET",
      url: "/api/v1/admin/users",
      headers: { cookie: operator },
    });
    expect(users.statusCode).toBe(403);
    // everyone can read
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/jobs", headers: { cookie: viewer } }))
        .statusCode
    ).toBe(200);
  });

  it("changes a role (ending the target's sessions) and never demotes or disables the last admin", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/admin/users",
      headers: { cookie: admin },
    });
    const byName = Object.fromEntries(
      list
        .json<{ users: { id: string; username: string; role: string }[] }>()
        .users.map((u) => [u.username, u])
    );
    expect(byName.op!.role).toBe("operator");
    const put = (id: string, what: "role" | "disabled", value: unknown) =>
      app.inject({
        method: "PUT",
        url: `/api/v1/admin/users/${id}/${what}`,
        headers: { cookie: admin },
        payload: { [what]: value, adminPassword: ADMIN_PASSWORD },
      });
    expect((await put(byName.admin!.id, "role", "operator")).statusCode).toBe(409);
    expect((await put(byName.admin!.id, "disabled", true)).statusCode).toBe(409);
    const operator = await login("op", "operator-password-1");
    const demoted = await put(byName.op!.id, "role", "user");
    expect(demoted.json()).toMatchObject({ role: "user" });
    expect(demoted.json<{ sessionsRevoked: number }>().sessionsRevoked).toBeGreaterThanOrEqual(1);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/jobs", headers: { cookie: operator } }))
        .statusCode
    ).toBe(401);
    // a viewer cannot issue tokens, so a token owned by one never validates (D7)
    const viewerToken = await issueToken(dbCtx.handle.db, {
      userId: byName.viewer!.id,
      name: "viewer feed",
      scopes: ["calendar-feed"],
    });
    expect(await validateToken(dbCtx.handle.db, viewerToken.raw, "calendar-feed")).toBeNull();

    // D7: promote, issue a compat token, demote -> the token is revoked with the demotion
    expect((await put(byName.viewer!.id, "role", "admin")).json()).toMatchObject({
      role: "admin",
      tokensRevoked: 0,
    });
    const compat = await issueToken(dbCtx.handle.db, {
      userId: byName.viewer!.id,
      name: "viewer compat",
      scopes: ["compat:radarr"],
    });
    const compatStatus = () =>
      app.inject({
        method: "GET",
        url: "/compat/radarr/api/v3/system/status",
        headers: { "x-api-key": compat.raw },
      });
    expect((await compatStatus()).statusCode).toBe(200);
    const demotedViewer = await put(byName.viewer!.id, "role", "user");
    // both the compat token and the earlier feed token carry scopes a viewer may not issue
    expect(demotedViewer.json()).toMatchObject({ role: "user", tokensRevoked: 2 });
    expect((await compatStatus()).statusCode).toBe(401);
    const revokedRow = await dbCtx.handle.db
      .selectFrom("api_tokens")
      .select("revoked_at")
      .where("id", "=", compat.id)
      .executeTakeFirstOrThrow();
    expect(revokedRow.revoked_at).not.toBeNull();

    // validateToken re-checks the owner's role even for a token the demotion did not revoke
    expect((await put(byName.viewer!.id, "role", "admin")).statusCode).toBe(200);
    const token = await issueToken(dbCtx.handle.db, {
      userId: byName.viewer!.id,
      name: "viewer feed",
      scopes: ["calendar-feed"],
    });
    expect(await validateToken(dbCtx.handle.db, token.raw, "calendar-feed")).not.toBeNull();
    await dbCtx.handle.db
      .updateTable("users")
      .set({ role: "operator" })
      .where("id", "=", byName.viewer!.id)
      .execute();
    expect(await validateToken(dbCtx.handle.db, token.raw, "calendar-feed")).toBeNull();
    await dbCtx.handle.db
      .updateTable("users")
      .set({ role: "admin" })
      .where("id", "=", byName.viewer!.id)
      .execute();
    expect(await validateToken(dbCtx.handle.db, token.raw, "calendar-feed")).not.toBeNull();
    expect((await put(byName.viewer!.id, "disabled", true)).statusCode).toBe(200);
    // a disabled account's tokens stop with it
    expect(await validateToken(dbCtx.handle.db, token.raw, "calendar-feed")).toBeNull();
    const blocked = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "operator-password-1" },
    });
    expect(blocked.statusCode).not.toBe(200);
  });
});
