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
import { MfaService } from "./services/mfa.js";
import { stepFor, totpCodeForStep } from "./services/totp.js";

/**
 * Account security (§9–§12).
 *
 * The properties under test are the ones that decide whether this surface HELPS an attacker or
 * stops one: a password change must prove the current password and end other sessions; a session id
 * must be useless as a credential and unusable across accounts; an admin MFA reset must destroy the
 * old factor completely (not bypass it) and must not be reachable from a merely-borrowed admin tab.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let userCookie: string;
let userId: string;

const ADMIN_PASSWORD = "correct-horse-battery-admin";
const USER_PASSWORD = "correct-horse-battery-user";

async function login(username: string, password: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  expect(res.statusCode).toBe(200);
  return `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-account-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    masterKey: "account-security-master-key-32-c!",
  });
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
    payload: { username: "admin", password: ADMIN_PASSWORD },
  });
  adminCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  const user = await createUser(dbCtx.handle.db, {
    username: "operator",
    password: USER_PASSWORD,
    role: "user",
  });
  userId = user.id;
  userCookie = await login("operator", USER_PASSWORD);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("account security", () => {
  it("keeps a valid session after password typos and shares the reproof limit across account and OIDC routes", async () => {
    const password = "dedicated-reproof-password-71";
    const reproofUser = await createUser(dbCtx.handle.db, {
      username: "reproof-user",
      password,
      role: "user",
    });
    const cookie = await login("reproof-user", password);
    for (let attempt = 0; attempt < 5; attempt++) {
      const account = attempt % 2 === 0;
      const res = await app.inject({
        method: "POST",
        url: account ? "/api/v1/account/password" : "/api/v1/auth/oidc/link",
        headers: { cookie },
        payload: account
          ? { currentPassword: "wrong", newPassword: "different-reproof-password-72" }
          : { password: "wrong" },
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().code).toBe("INVALID_CREDENTIALS");
    }
    const locked = await app.inject({
      method: "POST",
      url: "/api/v1/account/password",
      headers: { cookie },
      payload: { currentPassword: password, newPassword: "different-reproof-password-72" },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe("RATE_LIMITED");
    const active = await app.inject({
      method: "GET",
      url: "/api/v1/account/security",
      headers: { cookie },
    });
    expect(active.statusCode).toBe(200);
    await dbCtx.handle.db.deleteFrom("users").where("id", "=", reproofUser.id).execute();
  });

  it("shows the signed-in user their own security state, including this session", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/account/security",
      headers: { cookie: userCookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      username: string;
      mfa: { enrolled: boolean };
      sessions: { id: string; current: boolean }[];
    }>();
    expect(body.username).toBe("operator");
    expect(body.mfa.enrolled).toBe(false);
    expect(body.sessions.filter((s) => s.current)).toHaveLength(1);
    // The listed id must be useless as a credential: it is a prefix of the token HASH, and the raw
    // token appears nowhere in the response.
    const raw = userCookie.split("=")[1]!;
    expect(res.body).not.toContain(raw.split(".")[0]);
  });

  it("refuses a password change that cannot prove the current password", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/account/password",
      headers: { cookie: userCookie },
      payload: { currentPassword: "not-the-password", newPassword: "a-brand-new-password-1" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("INVALID_CREDENTIALS");
    // and the old password still works
    await login("operator", USER_PASSWORD);
  });

  it("ends other sessions on a password change while keeping the acting one", async () => {
    const otherA = await login("operator", USER_PASSWORD);
    const otherB = await login("operator", USER_PASSWORD);
    const acting = await login("operator", USER_PASSWORD);

    const changed = await app.inject({
      method: "POST",
      url: "/api/v1/account/password",
      headers: { cookie: acting },
      payload: { currentPassword: USER_PASSWORD, newPassword: "second-password-choice-9" },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json<{ sessionsRevoked: number }>().sessionsRevoked).toBeGreaterThanOrEqual(2);

    // the acting session survives — a password change must not sign you out of the tab you used
    const still = await app.inject({
      method: "GET",
      url: "/api/v1/account/security",
      headers: { cookie: acting },
    });
    expect(still.statusCode).toBe(200);

    // every other session is gone
    for (const stale of [otherA, otherB]) {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/account/security",
        headers: { cookie: stale },
      });
      expect(res.statusCode).toBe(401);
    }

    userCookie = await login("operator", "second-password-choice-9");
  });

  it("refuses to reuse the current password as the new one", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/account/password",
      headers: { cookie: userCookie },
      payload: {
        currentPassword: "second-password-choice-9",
        newPassword: "second-password-choice-9",
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("lets a user revoke one of their own sessions but not somebody else's", async () => {
    const victim = await login("operator", "second-password-choice-9");
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/account/sessions",
      headers: { cookie: userCookie },
    });
    const target = list
      .json<{ sessions: { id: string; current: boolean }[] }>()
      .sessions.find((s) => !s.current)!;

    // the admin must not be able to kill it through the user-scoped route by guessing the id
    const crossAccount = await app.inject({
      method: "DELETE",
      url: `/api/v1/account/sessions/${target.id}`,
      headers: { cookie: adminCookie },
    });
    expect(crossAccount.statusCode).toBe(404);

    const own = await app.inject({
      method: "DELETE",
      url: `/api/v1/account/sessions/${target.id}`,
      headers: { cookie: userCookie },
    });
    expect(own.statusCode).toBe(200);

    const after = await app.inject({
      method: "GET",
      url: "/api/v1/account/security",
      headers: { cookie: victim },
    });
    expect(after.statusCode).toBe(401);
  });

  it("gives an admin MFA visibility across users without exposing any secret", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/users",
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      users: { username: string; mfa: { confirmed: boolean }; activeSessions: number }[];
      withoutMfa: number;
    }>();
    expect(body.users.map((u) => u.username).sort()).toEqual(["admin", "operator"]);
    expect(body.withoutMfa).toBe(2);
    expect(res.body).not.toContain("password_hash");
    expect(res.body).not.toContain("secret");
  });

  it("keeps the admin user view admin-only", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/users",
      headers: { cookie: userCookie },
    });
    expect(res.statusCode).toBe(403);
  });

  describe("admin MFA reset", () => {
    let secret: string;

    beforeAll(async () => {
      // enroll the operator for real, through the service, so the reset acts on genuine state
      const mfa = new MfaService(dbCtx.handle.db, runtime.secretBox);
      const offer = await mfa.beginEnrollment(userId, "operator");
      secret = offer.secret;
      const confirmed = await mfa.confirmEnrollment(userId, totpCodeForStep(secret, stepFor()));
      expect(confirmed).not.toBeNull();
      expect(await mfa.isRequired(userId)).toBe(true);
    });

    it("refuses without the acting admin's own password", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/users/${userId}/mfa/reset`,
        headers: { cookie: adminCookie },
        payload: { adminPassword: "wrong", reason: "user lost their phone" },
      });
      expect(res.statusCode).toBe(403);
      // the second factor is untouched
      const mfa = new MfaService(dbCtx.handle.db, runtime.secretBox);
      expect(await mfa.isRequired(userId)).toBe(true);
    });

    it("is refused for a non-admin outright", async () => {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/users/${userId}/mfa/reset`,
        headers: { cookie: userCookie },
        payload: { adminPassword: USER_PASSWORD, reason: "self-service reset attempt" },
      });
      expect(res.statusCode).toBe(403);
    });

    it("destroys the factor rather than bypassing it, and ends the target's sessions", async () => {
      // A live session for the enrolled account has to be obtained through the real two-step flow —
      // a password alone no longer buys one, which is the point of the second factor.
      const challenge = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "operator", password: "second-password-choice-9" },
      });
      expect(challenge.json<{ mfaRequired: boolean }>().mfaRequired).toBe(true);
      const verified = await app.inject({
        method: "POST",
        url: "/api/v1/auth/mfa/verify",
        payload: {
          challengeToken: challenge.json<{ challengeToken: string }>().challengeToken,
          // Enrollment already consumed the current step, and a used step is refused as a replay —
          // so the next step's code is what a real authenticator would show a moment later.
          code: totpCodeForStep(secret, stepFor() + 1),
        },
      });
      expect(verified.statusCode).toBe(200);
      const targetSession = `mediarr_session=${verified.cookies.find((c) => c.name === "mediarr_session")!.value}`;

      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/users/${userId}/mfa/reset`,
        headers: { cookie: adminCookie },
        payload: { adminPassword: ADMIN_PASSWORD, reason: "user lost their phone" },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ hadConfirmedMfa: boolean; sessionsRevoked: number }>();
      expect(body.hadConfirmedMfa).toBe(true);
      expect(body.sessionsRevoked).toBeGreaterThanOrEqual(1);

      // the OLD authenticator is now worthless — this is a reset, not a bypass
      const mfa = new MfaService(dbCtx.handle.db, runtime.secretBox);
      expect(await mfa.isRequired(userId)).toBe(false);
      const status = await mfa.status(userId);
      expect(status.enrolled).toBe(false);
      expect(status.recoveryCodesRemaining).toBe(0);

      // and whoever held a live session on that account no longer does
      const stale = await app.inject({
        method: "GET",
        url: "/api/v1/account/security",
        headers: { cookie: targetSession },
      });
      expect(stale.statusCode).toBe(401);
    });
  });

  it("stays reachable under SHADOW_OBSERVE — Observe must not trap a compromised account", async () => {
    await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie: adminCookie },
      payload: { enabled: true },
    });
    try {
      const cookie = await login("operator", "second-password-choice-9");
      const revoked = await app.inject({
        method: "POST",
        url: "/api/v1/account/sessions/revoke-others",
        headers: { cookie },
      });
      expect(revoked.statusCode).toBe(200);
      const changed = await app.inject({
        method: "POST",
        url: "/api/v1/account/password",
        headers: { cookie },
        payload: {
          currentPassword: "second-password-choice-9",
          newPassword: "third-password-choice-77",
        },
      });
      expect(changed.statusCode).toBe(200);
    } finally {
      await app.inject({
        method: "PUT",
        url: "/api/v1/operations/observe",
        headers: { cookie: adminCookie },
        payload: { enabled: false },
      });
    }
  });
});
