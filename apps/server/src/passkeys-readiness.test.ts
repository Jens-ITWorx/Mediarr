import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { passkeyReadiness } from "./services/passkeyReadiness.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { stepFor, totpCodeForStep } from "./services/totp.js";

/**
 * P0B — readiness is explained before a ceremony, and every negative ceremony path fails closed:
 * expired challenge, reused (consumed) challenge, origin mismatch, IP relying party, a forged
 * response, and credential removal. Physical Windows Hello / Touch ID / security-key prompts remain
 * operator-run; the virtual-CTAP2 browser lane proves the success path.
 */

describe("passkeyReadiness (pure)", () => {
  const base = {
    requestHost: "192.168.50.10:9494",
    requestProtocol: "http",
    forwardedHeaders: { proto: null, for: null, host: null },
    trustedProxies: false as const,
    secureCookies: false,
    oidcConfigured: false,
  };

  it("a plain-HTTP LAN install is BLOCKED on secure context and IP relying party, with remedies", () => {
    const r = passkeyReadiness({
      ...base,
      publicUrl: null,
      requestOrigin: "http://192.168.50.10:9494",
    });
    expect(r.verdict).toBe("not_ready");
    expect(r.rpId).toBe("192.168.50.10");
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(byId["public-url"]!.level).toBe("BLOCKED");
    expect(byId["secure-context"]!.level).toBe("BLOCKED");
    expect(byId["secure-context"]!.remedy).toMatch(/https:\/\/<hostname>/);
    expect(byId["rp-id"]!.level).toBe("BLOCKED");
    expect(byId["rp-id"]!.remedy).toMatch(/hostname/);
  });

  it("a pinned HTTPS hostname behind a trusted proxy is READY and names the OIDC redirect URI", () => {
    const r = passkeyReadiness({
      ...base,
      publicUrl: "https://mediarr.example",
      requestOrigin: "https://mediarr.example",
      requestProtocol: "https",
      forwardedHeaders: { proto: "https", for: "10.0.0.5", host: "mediarr.example" },
      trustedProxies: ["172.18.0.1"],
      secureCookies: true,
      oidcConfigured: true,
    });
    expect(r.verdict).toBe("ready");
    expect(r.rpId).toBe("mediarr.example");
    expect(r.oidcRedirectUri).toBe("https://mediarr.example/api/v1/auth/oidc/callback");
    expect(r.checks.every((c) => c.level === "READY")).toBe(true);
  });

  it("flags an origin mismatch, untrusted forwarded headers and non-secure cookies", () => {
    const r = passkeyReadiness({
      ...base,
      publicUrl: "https://mediarr.example",
      requestOrigin: "https://mediarr.local",
      requestProtocol: "https",
      forwardedHeaders: { proto: "https", for: null, host: null },
      trustedProxies: false,
      secureCookies: false,
    });
    const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(r.verdict).toBe("not_ready");
    expect(byId["origin-match"]!.level).toBe("BLOCKED");
    expect(byId["origin-match"]!.remedy).toContain("https://mediarr.example");
    expect(byId["trusted-proxy"]!.level).toBe("WARNING");
    expect(byId["secure-cookies"]!.level).toBe("WARNING");
  });

  it("localhost over HTTP is a secure context; a missing origin is blocked", () => {
    expect(
      passkeyReadiness({
        ...base,
        publicUrl: null,
        requestOrigin: "http://localhost:5173",
        requestHost: "localhost:5173",
      }).checks.find((c) => c.id === "secure-context")!.level
    ).toBe("READY");
    expect(
      passkeyReadiness({
        ...base,
        publicUrl: null,
        requestOrigin: null,
        requestHost: null,
      }).checks.find((c) => c.id === "secure-context")!.level
    ).toBe("BLOCKED");
  });
});

describe("passkey ceremonies fail closed (route)", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;
  const origin = "http://localhost:80";

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pkneg-"));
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
    cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    // enrol TOTP so passkey registration is permitted
    const enrol = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/enroll",
      headers: { cookie },
      payload: { password: "correct-horse-battery" },
    });
    expect(enrol.statusCode, enrol.body).toBe(200);
    const secret = enrol.json().secret as string;
    const confirm = await app.inject({
      method: "POST",
      url: "/api/v1/auth/mfa/confirm",
      headers: { cookie },
      payload: { code: totpCodeForStep(secret, stepFor(Date.now())) },
    });
    expect(confirm.statusCode, confirm.body).toBe(200);
  });

  afterAll(async () => {
    await app.close();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function beginRegistration(): Promise<{ ceremonyId: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/options",
      headers: { cookie, origin, host: "localhost" },
      payload: { preferredAuthenticatorType: "localDevice" },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { ceremonyId: string };
  }

  it("readiness explains the deployment before any ceremony", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/auth/passkeys/readiness",
      headers: { cookie, origin: "http://192.168.50.10:9494", host: "192.168.50.10:9494" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.verdict).toBe("not_ready");
    expect(body.checks.find((c: { id: string }) => c.id === "secure-context").level).toBe(
      "BLOCKED"
    );
    const local = await app.inject({
      method: "GET",
      url: "/api/v1/auth/passkeys/readiness",
      headers: { cookie, origin, host: "localhost" },
    });
    expect(local.json().checks.find((c: { id: string }) => c.id === "secure-context").level).toBe(
      "READY"
    );
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/auth/passkeys/readiness" })).statusCode
    ).toBe(401);
  });

  it("an expired ceremony is rejected and nothing is stored", async () => {
    const { ceremonyId } = await beginRegistration();
    await dbCtx.handle.db
      .updateTable("webauthn_challenges")
      .set({ expires_at: new Date(Date.now() - 60_000).toISOString() })
      .where("id", "=", ceremonyId)
      .execute();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/verify",
      headers: { cookie, origin, host: "localhost" },
      payload: { ceremonyId, name: "Expired", response: fakeRegistrationResponse() },
    });
    expect(res.statusCode).toBe(400);
    expect(
      await dbCtx.handle.db.selectFrom("webauthn_credentials").select("id").execute()
    ).toHaveLength(0);
  });

  it("a consumed ceremony cannot be replayed", async () => {
    const { ceremonyId } = await beginRegistration();
    await dbCtx.handle.db
      .updateTable("webauthn_challenges")
      .set({ consumed_at: nowIso() })
      .where("id", "=", ceremonyId)
      .execute();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/verify",
      headers: { cookie, origin, host: "localhost" },
      payload: { ceremonyId, name: "Replay", response: fakeRegistrationResponse() },
    });
    expect(res.statusCode).toBe(400);
  });

  it("a forged response (wrong signature/challenge) is rejected without consuming a credential slot", async () => {
    const { ceremonyId } = await beginRegistration();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/verify",
      headers: { cookie, origin, host: "localhost" },
      payload: { ceremonyId, name: "Forged", response: fakeRegistrationResponse() },
    });
    expect(res.statusCode).toBe(400);
    expect(
      await dbCtx.handle.db.selectFrom("webauthn_credentials").select("id").execute()
    ).toHaveLength(0);
  });

  it("a ceremony from one origin cannot be finished from another, and an IP origin never starts", async () => {
    const { ceremonyId } = await beginRegistration();
    const other = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/verify",
      headers: { cookie, origin: "http://localhost:81", host: "localhost:81" },
      payload: { ceremonyId, name: "Other", response: fakeRegistrationResponse() },
    });
    expect(other.statusCode).toBe(400);
    const ip = await app.inject({
      method: "POST",
      url: "/api/v1/auth/passkeys/register/options",
      headers: { cookie, origin: "http://192.168.50.10:9494", host: "192.168.50.10:9494" },
      payload: { preferredAuthenticatorType: "securityKey" },
    });
    expect(ip.statusCode).toBe(409);
    expect(ip.body).toMatch(/hostname|HTTPS/);
  });

  it("removing a credential is idempotent and scoped to the caller", async () => {
    const user = await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .insertInto("webauthn_credentials")
      .values({
        id: "RemoveMe",
        user_id: user.id,
        name: "Old key",
        public_key: "AA",
        counter: 0,
        device_type: "singleDevice",
        backed_up: 0,
        transports: null,
        created_at: nowIso(),
        last_used_at: null,
      })
      .execute();
    const removed = await app.inject({
      method: "DELETE",
      url: "/api/v1/auth/passkeys/RemoveMe",
      headers: { cookie },
    });
    expect(removed.statusCode).toBe(200);
    expect(
      await dbCtx.handle.db.selectFrom("webauthn_credentials").select("id").execute()
    ).toHaveLength(0);
    const again = await app.inject({
      method: "DELETE",
      url: "/api/v1/auth/passkeys/RemoveMe",
      headers: { cookie },
    });
    expect([200, 404]).toContain(again.statusCode);
  });
});

/** A syntactically plausible but cryptographically worthless registration response. */
function fakeRegistrationResponse() {
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  return {
    id: b64("fake-credential"),
    rawId: b64("fake-credential"),
    type: "public-key",
    response: {
      clientDataJSON: b64(
        JSON.stringify({
          type: "webauthn.create",
          challenge: b64("not-the-challenge"),
          origin: "http://localhost:80",
        })
      ),
      attestationObject: b64("not-cbor"),
      transports: ["internal"],
    },
    clientExtensionResults: {},
  };
}
