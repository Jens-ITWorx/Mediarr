import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { stepFor, totpCodeForStep } from "./services/totp.js";

/**
 * Route-level OIDC integration tests against a REAL local identity provider stub served over
 * loopback HTTP (the explicit localhost development carve-out). Unlike the protocol unit tests,
 * these exercise the full production wiring: config parsing, SafeHttpClient egress, cookie
 * signing, the login-CSRF transaction cookie, session issuance and the local-MFA bridge.
 */

interface IdpState {
  privateKey: KeyObject;
  nonce: string;
  claims: Record<string, unknown>;
  tokenRequests: number;
}

let idp: Server;
let idpIssuer: string;
let idpState: IdpState;
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let sessionCookie: string;
let totpSecret: string;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signIdToken(state: IdpState): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: "RS256", typ: "JWT", kid: "idp-key" });
  const payload = b64({
    iss: idpIssuer,
    aud: "mediarr-test",
    exp: now + 300,
    iat: now,
    nonce: state.nonce,
    ...state.claims,
  });
  const data = `${header}.${payload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), state.privateKey).toString("base64url")}`;
}

beforeAll(async () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  jwk.kid = "idp-key";
  jwk.use = "sig";
  jwk.alg = "RS256";
  idpState = { privateKey: pair.privateKey, nonce: "", claims: { sub: "subject-1" }, tokenRequests: 0 };

  idp = createServer((req, res) => {
    const url = new URL(req.url ?? "/", idpIssuer);
    const json = (value: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({
        issuer: idpIssuer,
        authorization_endpoint: `${idpIssuer}/authorize`,
        token_endpoint: `${idpIssuer}/token`,
        jwks_uri: `${idpIssuer}/jwks`,
        // Public client: Mediarr must tolerate providers that only support PKCE without a secret.
        token_endpoint_auth_methods_supported: ["none"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    }
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/token" && req.method === "POST") {
      idpState.tokenRequests++;
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") !== "authorization_code" || !form.get("code_verifier")) {
          return res.writeHead(400).end("{}");
        }
        json({ token_type: "Bearer", id_token: signIdToken(idpState) });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
  idpIssuer = `http://localhost:${(idp.address() as AddressInfo).port}`;

  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-oidc-routes-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_PUBLIC_URL: "http://localhost",
    MEDIARR_OIDC_ISSUER_URL: idpIssuer,
    MEDIARR_OIDC_CLIENT_ID: "mediarr-test",
    MEDIARR_OIDC_TRUSTED_AMR: "mfa",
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
  sessionCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  // Enroll TOTP so link (fresh-MFA gated) and the OIDC→local-MFA bridge are both exercised.
  const enrollment = await app.inject({
    method: "POST",
    url: "/api/v1/auth/mfa/enroll",
    headers: { cookie: sessionCookie },
  });
  totpSecret = enrollment.json<{ secret: string }>().secret;
  const confirmed = await app.inject({
    method: "POST",
    url: "/api/v1/auth/mfa/confirm",
    headers: { cookie: sessionCookie },
    payload: { code: totpCodeForStep(totpSecret, stepFor()) },
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((resolve, reject) => idp.close((err) => (err ? reject(err) : resolve())));
  rmSync(tmp, { recursive: true, force: true });
});

function txnCookieOf(res: { cookies: Array<{ name: string; value: string }> }): string {
  const cookie = res.cookies.find((c) => c.name === "mediarr_oidc_txn");
  expect(cookie, "begin must bind the ceremony to this browser").toBeDefined();
  return `mediarr_oidc_txn=${cookie!.value}`;
}

/**
 * Begin a ceremony through the real route. The caller assigns `idpState.nonce` from the returned
 * value right before the callback that performs the code exchange, because concurrent ceremonies
 * each carry their own nonce.
 */
async function beginLogin(): Promise<{ state: string; nonce: string; txnCookie: string }> {
  const res = await app.inject({ method: "POST", url: "/api/v1/auth/oidc/login" });
  expect(res.statusCode, res.body).toBe(200);
  const url = new URL(res.json<{ authorizationUrl: string }>().authorizationUrl);
  idpState.nonce = url.searchParams.get("nonce")!;
  return {
    state: url.searchParams.get("state")!,
    nonce: url.searchParams.get("nonce")!,
    txnCookie: txnCookieOf(res),
  };
}

describe("OIDC routes end-to-end against a live loopback IdP", () => {
  it("links the current account after password + fresh MFA, through the real begin route", async () => {
    idpState.claims = { sub: "subject-1", email: "admin@example.test", email_verified: true };
    const begin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/oidc/link",
      headers: { cookie: sessionCookie },
      payload: { password: "correct-horse-battery" },
    });
    expect(begin.statusCode, begin.body).toBe(200);
    const url = new URL(begin.json<{ authorizationUrl: string }>().authorizationUrl);
    idpState.nonce = url.searchParams.get("nonce")!;
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");

    const callback = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(url.searchParams.get("state")!)}&code=idp-code`,
      headers: { cookie: `${sessionCookie}; ${txnCookieOf(begin)}` },
    });
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe("/security/sso?oidc=linked");

    const summary = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oidc/link",
      headers: { cookie: sessionCookie },
    });
    expect(summary.json<{ linked: boolean; email: string | null }>()).toMatchObject({
      linked: true,
      email: "admin@example.test",
    });
  });

  it("rejects a forged callback in a browser that never began the ceremony (login CSRF)", async () => {
    idpState.claims = { sub: "subject-1" };
    const { state, nonce, txnCookie } = await beginLogin();
    const exchangesBefore = idpState.tokenRequests;

    // The victim's browser is forced onto the attacker's callback: no transaction cookie.
    const forged = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(state)}&code=idp-code`,
    });
    expect(forged.statusCode).toBe(302);
    expect(forged.headers.location).toBe("/login?oidc=state");
    expect(forged.cookies.find((c) => c.name === "mediarr_session")).toBeUndefined();

    // A cookie from a DIFFERENT ceremony must not authorize this one.
    const other = await beginLogin();
    const mismatched = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(state)}&code=idp-code`,
      headers: { cookie: other.txnCookie },
    });
    expect(mismatched.headers.location).toBe("/login?oidc=state");
    expect(idpState.tokenRequests, "no code exchange may happen for a foreign browser").toBe(
      exchangesBefore
    );

    // The initiating browser can still complete: the forged attempts consumed nothing. Because the
    // account is MFA-enrolled and the IdP asserted no trusted assurance, the callback must yield the
    // local-MFA bridge, not a session.
    idpState.nonce = nonce;
    const genuine = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(state)}&code=idp-code`,
      headers: { cookie: txnCookie },
    });
    expect(genuine.statusCode).toBe(302);
    expect(genuine.headers.location).toBe("/login?oidc=mfa");
    expect(genuine.cookies.find((c) => c.name === "mediarr_session")).toBeUndefined();
    const bridge = genuine.cookies.find((c) => c.name === "mediarr_oidc_mfa");
    expect(bridge).toBeDefined();

    // The bridge hands the ordinary challenge to the login form exactly once…
    const bridgeRes = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oidc/mfa",
      headers: { cookie: `mediarr_oidc_mfa=${bridge!.value}` },
    });
    expect(bridgeRes.statusCode, bridgeRes.body).toBe(200);
    const challengeToken = bridgeRes.json<{ challengeToken: string }>().challengeToken;

    // …and the existing second factor completes the login with a session. The +1 step stays inside
    // the ±1 skew window while clearing the replay fence left by the enrollment confirm.
    const verified = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/verify",
      payload: { challengeToken, code: totpCodeForStep(totpSecret, stepFor() + 1) },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.cookies.find((c) => c.name === "mediarr_session")).toBeDefined();
  });

  it("mints a session directly when the IdP asserts allowlisted fresh external MFA", async () => {
    idpState.claims = {
      sub: "subject-1",
      amr: ["mfa"],
      auth_time: Math.floor(Date.now() / 1000) - 5,
    };
    const { state, txnCookie } = await beginLogin();
    const callback = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(state)}&code=idp-code`,
      headers: { cookie: txnCookie },
    });
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe("/");
    expect(callback.cookies.find((c) => c.name === "mediarr_session")).toBeDefined();
  });

  it("refuses an unlinked external identity and a replayed state", async () => {
    idpState.claims = { sub: "nobody-linked-this" };
    const { state, txnCookie } = await beginLogin();
    const callback = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(state)}&code=idp-code`,
      headers: { cookie: txnCookie },
    });
    expect(callback.headers.location).toBe("/login?oidc=unlinked");

    // The state was consumed by the completed exchange above — replaying it (same browser!) fails.
    const replay = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oidc/callback?state=${encodeURIComponent(state)}&code=idp-code`,
      headers: { cookie: txnCookie },
    });
    expect(replay.headers.location).toBe("/login?oidc=state");
  });
});

describe("OIDC-disabled deployments", () => {
  it("advertises disabled status and refuses to begin", async () => {
    const tmp2 = mkdtempSync(path.join(tmpdir(), "mediarr-oidc-off-"));
    const db2 = await createSqliteTestDb();
    const app2 = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: tmp2,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: db2.handle,
      runtime: createRuntime(db2.handle.db, { pollMs: 10_000, dataDir: tmp2 }),
      webDistDir: path.join(tmp2, "no-dist"),
    });
    await app2.ready();
    try {
      const status = await app2.inject({ method: "GET", url: "/api/v1/auth/oidc/status" });
      expect(status.json()).toEqual({
        enabled: false,
        providerName: null,
        externalMfaMappingConfigured: false,
      });
      const login = await app2.inject({ method: "POST", url: "/api/v1/auth/oidc/login" });
      expect(login.statusCode).toBe(409);
    } finally {
      await app2.close();
      await db2.cleanup();
      rmSync(tmp2, { recursive: true, force: true });
    }
  });
});
