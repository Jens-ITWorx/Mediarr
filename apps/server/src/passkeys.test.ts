import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { stepFor, totpCodeForStep } from "./services/totp.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

const origin = "http://localhost:80";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-passkeys-"));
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

describe("passkey API", () => {
  it("keeps registration authenticated, step-up gated, origin-bound and login-challenge scoped", async () => {
    const anonymous = await app.inject({ method: "GET", url: "/api/v1/auth/passkeys" });
    expect(anonymous.statusCode).toBe(401);

    const beforeMfa = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/options",
      headers: { cookie, origin, host: "localhost" },
      payload: { preferredAuthenticatorType: "localDevice" },
    });
    expect(beforeMfa.statusCode).toBe(409);

    const enrollment = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enroll",
      headers: { cookie },
    });
    const secret = enrollment.json<{ secret: string }>().secret;
    const confirmed = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/confirm",
      headers: { cookie },
      payload: { code: totpCodeForStep(secret, stepFor()) },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);

    const options = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/options",
      headers: { cookie, origin, host: "localhost" },
      payload: { preferredAuthenticatorType: "securityKey" },
    });
    expect(options.statusCode, options.body).toBe(200);
    const ceremony = options.json<{
      ceremonyId: string;
      options: { challenge: string; rp: { id: string }; user: { name: string } };
    }>();
    expect(ceremony.options.rp.id).toBe("localhost");
    expect(ceremony.options.user.name).toBe("admin");
    expect(ceremony.options.challenge).toBeTruthy();
    const persisted = await dbCtx.handle.db
      .selectFrom("webauthn_challenges")
      .selectAll()
      .where("id", "=", ceremony.ceremonyId)
      .executeTakeFirstOrThrow();
    expect(persisted.origin).toBe(new URL(origin).origin);
    expect(persisted.purpose).toBe("registration");

    const ipOrigin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/options",
      headers: { cookie, origin: "https://192.168.1.10", host: "192.168.1.10" },
      payload: { preferredAuthenticatorType: "localDevice" },
    });
    expect(ipOrigin.statusCode).toBe(409);
    expect(ipOrigin.body).toMatch(/require a hostname/);

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/verify",
      headers: { cookie, origin, host: "localhost" },
      payload: { ceremonyId: ceremony.ceremonyId, name: "Laptop", response: {} },
    });
    expect(invalid.statusCode).toBe(400);
    expect(
      await dbCtx.handle.db.selectFrom("webauthn_credentials").select("id").execute()
    ).toHaveLength(0);

    // A stored credential is only disclosed through allowCredentials AFTER password proof.
    const user = await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .insertInto("webauthn_credentials")
      .values({
        id: "AbCdEfGhIjKlMnOp",
        user_id: user.id,
        name: "Laptop",
        public_key: "AA",
        counter: 0,
        device_type: "multiDevice",
        backed_up: 1,
        transports: JSON.stringify(["internal"]),
        created_at: nowIso(),
        last_used_at: null,
      })
      .execute();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const challenge = login.json<{
      mfaRequired: true;
      challengeToken: string;
      passkeyAvailable: boolean;
    }>();
    expect(challenge.passkeyAvailable).toBe(true);
    const authOptions = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/passkey/options",
      headers: { origin, host: "localhost" },
      payload: { challengeToken: challenge.challengeToken },
    });
    expect(authOptions.statusCode, authOptions.body).toBe(200);
    expect(authOptions.json().options.allowCredentials).toEqual([
      expect.objectContaining({ id: "AbCdEfGhIjKlMnOp" }),
    ]);

    const disabled = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/disable",
      headers: { cookie },
      payload: {
        password: "correct-horse-battery",
        code: totpCodeForStep(secret, stepFor() + 1),
      },
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(
      await dbCtx.handle.db.selectFrom("webauthn_credentials").select("id").execute()
    ).toHaveLength(0);
    expect(
      await dbCtx.handle.db.selectFrom("webauthn_challenges").select("id").execute()
    ).toHaveLength(0);
  });
});
