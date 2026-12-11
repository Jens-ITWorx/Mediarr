import { generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OidcConfig } from "@mediarr/config";
import { Secret } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { HttpRequester, SafeRequestOptions, SafeResponse } from "@mediarr/networking";
import { OidcProtocolError, OidcService } from "./oidc.js";

const ISSUER = "https://id.example.test/";
const CLIENT_ID = "mediarr-client";
const PUBLIC_URL = "https://mediarr.example.test";

interface TokenClaims {
  sub: string;
  nonce: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
  azp?: string;
  email?: string;
  email_verified?: boolean;
  amr?: string[];
  acr?: string;
  auth_time?: number;
}

class FakeOidcHttp implements HttpRequester {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly jwk: JsonWebKey;
  nonce = "";
  claims: Omit<TokenClaims, "nonce"> = { sub: "subject-1" };
  tokenRequests = 0;

  constructor() {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
    this.jwk = this.publicKey.export({ format: "jwk" });
    this.jwk.kid = "test-key";
    this.jwk.use = "sig";
    this.jwk.alg = "RS256";
  }

  async request(rawUrl: string | URL, options: SafeRequestOptions = {}): Promise<SafeResponse> {
    const url = String(rawUrl);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return response(url, {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}authorize`,
        token_endpoint: `${ISSUER}token`,
        jwks_uri: `${ISSUER}jwks`,
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    }
    if (url === `${ISSUER}jwks`) return response(url, { keys: [this.jwk] });
    if (url === `${ISSUER}token`) {
      this.tokenRequests++;
      expect(options.method).toBe("POST");
      expect(options.headers?.authorization).toMatch(/^Basic /);
      const form = new URLSearchParams(String(options.body));
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{40,}$/);
      return response(url, {
        token_type: "Bearer",
        id_token: this.idToken({ nonce: this.nonce, ...this.claims }),
        access_token: "must-never-be-persisted",
        refresh_token: "must-never-be-persisted",
      });
    }
    throw new Error(`unexpected URL ${url}`);
  }

  idToken(input: TokenClaims): string {
    const now = Math.floor(Date.now() / 1000);
    const header = b64({ alg: "RS256", typ: "JWT", kid: "test-key" });
    const payload = b64({
      iss: input.iss ?? ISSUER,
      sub: input.sub,
      aud: input.aud ?? CLIENT_ID,
      exp: input.exp ?? now + 300,
      iat: now,
      nonce: input.nonce,
      ...(input.azp ? { azp: input.azp } : {}),
      ...(input.email ? { email: input.email } : {}),
      ...(input.email_verified !== undefined ? { email_verified: input.email_verified } : {}),
      ...(input.amr ? { amr: input.amr } : {}),
      ...(input.acr ? { acr: input.acr } : {}),
      ...(input.auth_time !== undefined ? { auth_time: input.auth_time } : {}),
    });
    const data = `${header}.${payload}`;
    const signature = sign("RSA-SHA256", Buffer.from(data), this.privateKey);
    return `${data}.${signature.toString("base64url")}`;
  }
}

let ctx: TestDbContext;
let http: FakeOidcHttp;
let service: OidcService;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  http = new FakeOidcHttp();
  const config: OidcConfig = {
    issuerUrl: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: new Secret("test-client-secret"),
    displayName: "Test SSO",
    scopes: ["openid", "profile", "email"],
    trustedAmr: ["mfa"],
    trustedAcr: ["urn:test:loa:2"],
  };
  service = new OidcService({
    db: ctx.handle.db,
    config,
    http,
    publicUrl: PUBLIC_URL,
    secretKey: "test-deployment-secret-key-at-least-32-bytes",
  });
  await sql`
    insert into users (id, username, password_hash, role, created_at, updated_at, disabled_at)
    values ('user-1', 'admin', 'unused', 'admin', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', null)
  `.execute(ctx.handle.db);
});

afterEach(async () => {
  await ctx.cleanup();
});

async function begin(purpose: "login" | "link" | "step-up", userId: string | null) {
  const { authorizationUrl, state: returnedState } = await service.begin(purpose, userId);
  const url = new URL(authorizationUrl);
  expect(url.searchParams.get("state")).toBe(returnedState);
  http.nonce = url.searchParams.get("nonce")!;
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("redirect_uri")).toBe(`${PUBLIC_URL}/api/v1/auth/oidc/callback`);
  if (purpose === "step-up") {
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.get("max_age")).toBe("0");
  }
  return { state: url.searchParams.get("state")!, authorizationUrl };
}

async function linkSubject(subject = "subject-1") {
  http.claims = {
    sub: subject,
    email: "admin@example.test",
    email_verified: true,
  };
  const { state } = await begin("link", "user-1");
  return service.complete({ state, code: "link-code", currentUserId: "user-1" });
}

describe("OIDC protocol and identity boundary", () => {
  it("uses PKCE + nonce, links only after an authenticated link ceremony, then logs in by issuer+subject", async () => {
    const linked = await linkSubject();
    expect(linked).toMatchObject({ purpose: "link", userId: "user-1" });

    const { state } = await begin("login", null);
    const login = await service.complete({ state, code: "login-code", currentUserId: null });
    expect(login).toMatchObject({
      purpose: "login",
      userId: "user-1",
      trustedExternalMfa: false,
      email: "admin@example.test",
    });

    const rows = await sql<{ subject: string; user_id: string }>`
      select subject, user_id from oidc_identities
    `.execute(ctx.handle.db);
    expect(rows.rows).toEqual([{ subject: "subject-1", user_id: "user-1" }]);
  });

  it("never auto-links an unknown subject merely because its verified email matches", async () => {
    await linkSubject("known-subject");
    http.claims = {
      sub: "different-subject",
      email: "admin@example.test",
      email_verified: true,
    };
    const { state } = await begin("login", null);
    await expect(
      service.complete({ state, code: "login-code", currentUserId: null })
    ).rejects.toMatchObject({ reason: "unlinked" });
  });

  it("consumes state exactly once so a callback replay cannot exchange a second code", async () => {
    await linkSubject();
    const { state } = await begin("login", null);
    await service.complete({ state, code: "first-code", currentUserId: null });
    const requests = http.tokenRequests;
    await expect(
      service.complete({ state, code: "replay-code", currentUserId: null })
    ).rejects.toMatchObject({ reason: "invalid-state" });
    expect(http.tokenRequests).toBe(requests);
  });

  it.each([
    ["issuer", { iss: "https://evil.example/" }],
    ["audience", { aud: "another-client" }],
    ["nonce", null],
  ])("fails closed on invalid %s evidence", async (_label, mutation) => {
    await linkSubject();
    const { state } = await begin("login", null);
    if (mutation) http.claims = { ...http.claims, ...mutation };
    else http.nonce = "wrong-nonce";
    await expect(
      service.complete({ state, code: "bad-code", currentUserId: null })
    ).rejects.toBeInstanceOf(OidcProtocolError);
  });

  it("accepts external MFA only for mapped assurance plus recent auth_time", async () => {
    await linkSubject();
    const now = Math.floor(Date.now() / 1000);

    http.claims = { sub: "subject-1", amr: ["pwd", "mfa"], auth_time: now - 30 };
    let started = await begin("login", null);
    let result = await service.complete({
      state: started.state,
      code: "fresh-amr",
      currentUserId: null,
    });
    expect(result).toMatchObject({ trustedExternalMfa: true });

    http.claims = { sub: "subject-1", amr: ["mfa"] };
    started = await begin("login", null);
    result = await service.complete({
      state: started.state,
      code: "no-auth-time",
      currentUserId: null,
    });
    expect(result).toMatchObject({ trustedExternalMfa: false });

    http.claims = { sub: "subject-1", amr: ["mfa"], auth_time: now - 3600 };
    started = await begin("login", null);
    result = await service.complete({
      state: started.state,
      code: "stale-mfa",
      currentUserId: null,
    });
    expect(result).toMatchObject({ trustedExternalMfa: false });

    http.claims = { sub: "subject-1", amr: ["pwd"], auth_time: now };
    started = await begin("login", null);
    result = await service.complete({
      state: started.state,
      code: "pwd-only",
      currentUserId: null,
    });
    expect(result).toMatchObject({ trustedExternalMfa: false });
  });

  it("requires fresh mapped assurance for provider-backed security step-up", async () => {
    await linkSubject();
    const now = Math.floor(Date.now() / 1000);

    http.claims = { sub: "subject-1", amr: ["mfa"], auth_time: now - 10 };
    let stepUp = await begin("step-up", "user-1");
    await expect(
      service.complete({
        state: stepUp.state,
        code: "fresh-step-up",
        currentUserId: "user-1",
      })
    ).resolves.toMatchObject({ purpose: "step-up", trustedExternalMfa: true });

    http.claims = { sub: "subject-1", amr: ["mfa"], auth_time: now - 3600 };
    stepUp = await begin("step-up", "user-1");
    await expect(
      service.complete({
        state: stepUp.state,
        code: "stale-step-up",
        currentUserId: "user-1",
      })
    ).rejects.toMatchObject({ reason: "assurance-insufficient" });
  });

  it("binds link and step-up state to the initiating Mediarr session identity", async () => {
    const link = await begin("link", "user-1");
    await expect(
      service.complete({ state: link.state, code: "code", currentUserId: "other-user" })
    ).rejects.toMatchObject({ reason: "session-mismatch" });

    await linkSubject();
    http.claims = {
      sub: "subject-1",
      amr: ["mfa"],
      auth_time: Math.floor(Date.now() / 1000),
    };
    const stepUp = await begin("step-up", "user-1");
    await expect(
      service.complete({ state: stepUp.state, code: "code", currentUserId: null })
    ).rejects.toMatchObject({ reason: "session-mismatch" });
  });

  it("deletes expired ceremony state opportunistically so the table stays bounded", async () => {
    await sql`
      insert into oidc_states (state_hash, purpose, user_id, created_at, expires_at, consumed_at)
      values
        ('expired-unconsumed', 'login', null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', null),
        ('expired-consumed', 'login', null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', '2026-01-01T00:05:00.000Z')
    `.execute(ctx.handle.db);
    await begin("login", null);
    const rows = await sql<{ state_hash: string }>`
      select state_hash from oidc_states order by state_hash
    `.execute(ctx.handle.db);
    // Both stale rows are gone; only the fresh ceremony from begin() remains.
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.state_hash).not.toMatch(/^expired-/);
  });
});

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function response(url: string, value: unknown): SafeResponse {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  return {
    statusCode: 200,
    headers: {},
    body,
    url,
    text: () => body.toString("utf8"),
    json: () => JSON.parse(body.toString("utf8")) as unknown,
  };
}
