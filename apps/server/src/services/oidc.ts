import {
  constants,
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as verifySignature,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import type { OidcConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";

const STATE_TTL_MS = 10 * 60 * 1_000;
const DISCOVERY_TTL_MS = 60 * 60 * 1_000;
const JWKS_TTL_MS = 5 * 60 * 1_000;
const CLOCK_SKEW_SECONDS = 60;
const EXTERNAL_MFA_MAX_AGE_SECONDS = 15 * 60;
const MAX_JWT_SEGMENT = 128 * 1024;

export type OidcPurpose = "login" | "link" | "step-up";

interface OidcStateRow {
  state_hash: string;
  purpose: OidcPurpose;
  user_id: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

interface OidcIdentityRow {
  id: string;
  issuer: string;
  subject: string;
  user_id: string;
  email: string | null;
  display_name: string | null;
  linked_at: string;
  last_login_at: string | null;
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
}

interface OidcTokenResponse {
  id_token?: string;
  token_type?: string;
}

interface OidcClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  auth_time?: number;
  nonce: string;
  azp?: string;
  email?: string;
  email_verified?: boolean;
  preferred_username?: string;
  name?: string;
  amr?: string[];
  acr?: string;
}

interface JwkSet {
  keys: JsonWebKey[];
}

export interface OidcLinkSummary {
  linked: boolean;
  issuer: string;
  providerName: string;
  email: string | null;
  displayName: string | null;
  linkedAt: string | null;
  lastLoginAt: string | null;
}

export type OidcCompletion =
  | {
      purpose: "login";
      userId: string;
      trustedExternalMfa: boolean;
      email: string | null;
      displayName: string | null;
    }
  | {
      purpose: "link";
      userId: string;
      email: string | null;
      displayName: string | null;
    }
  | {
      purpose: "step-up";
      userId: string;
      trustedExternalMfa: true;
    };

export class OidcProtocolError extends Error {
  constructor(
    message: string,
    readonly reason:
      | "disabled"
      | "invalid-state"
      | "provider-error"
      | "invalid-token"
      | "unlinked"
      | "link-conflict"
      | "session-mismatch"
      | "assurance-insufficient"
  ) {
    super(message);
    this.name = "OidcProtocolError";
  }
}

/**
 * Minimal OIDC Authorization Code + PKCE client for one deployment-configured provider.
 *
 * Security properties:
 * - state is 256-bit, stored only as SHA-256, single-use and expires after ten minutes;
 * - PKCE verifier + nonce are deterministically derived from state with the deployment secret, so
 *   neither secret is persisted;
 * - discovery, token and JWKS calls use Mediarr's bounded SSRF/rebinding-safe HTTP primitive;
 * - ID tokens are locally signature-verified and issuer/audience/time/nonce checked;
 * - account identity is issuer + subject. Email is display evidence only and NEVER auto-links;
 * - access and refresh tokens are ignored and never persisted;
 * - only explicitly configured AMR/ACR values backed by recent auth_time may substitute local MFA.
 */
export class OidcService {
  readonly #db: Db;
  readonly #config: OidcConfig;
  readonly #http: HttpRequester;
  readonly #publicUrl: string;
  readonly #secretKey: string;
  readonly #now: () => number;
  #discovery: { value: OidcDiscovery; expiresAt: number } | null = null;
  readonly #jwks = new Map<string, { value: JwkSet; expiresAt: number }>();

  constructor(options: {
    db: Db;
    config: OidcConfig;
    http: HttpRequester;
    publicUrl: string;
    secretKey: string;
    now?: () => number;
  }) {
    this.#db = options.db;
    this.#config = options.config;
    this.#http = options.http;
    this.#publicUrl = options.publicUrl;
    this.#secretKey = options.secretKey;
    this.#now = options.now ?? Date.now;
  }

  publicStatus() {
    return {
      enabled: true as const,
      providerName: this.#config.displayName,
      externalMfaMappingConfigured:
        this.#config.trustedAmr.length > 0 || this.#config.trustedAcr.length > 0,
    };
  }

  callbackUrl(): string {
    return `${this.#publicUrl}/api/v1/auth/oidc/callback`;
  }

  async begin(
    purpose: OidcPurpose,
    userId: string | null
  ): Promise<{ authorizationUrl: string; state: string }> {
    if ((purpose === "link" || purpose === "step-up") && !userId) {
      throw new OidcProtocolError("Authenticated account is required", "session-mismatch");
    }
    const discovery = await this.#getDiscovery();
    const state = randomBytes(32).toString("base64url");
    const stateHash = sha256(state);
    const createdAt = new Date(this.#now()).toISOString();
    const expiresAt = new Date(this.#now() + STATE_TTL_MS).toISOString();
    // Opportunistic cleanup keeps the ceremony table bounded to the active TTL window without a
    // dedicated scheduler: consumed rows expire too, so deleting by expiry covers both.
    await sql`delete from oidc_states where expires_at <= ${createdAt}`.execute(this.#db);
    await sql`
      insert into oidc_states (state_hash, purpose, user_id, created_at, expires_at, consumed_at)
      values (${stateHash}, ${purpose}, ${userId}, ${createdAt}, ${expiresAt}, null)
    `.execute(this.#db);

    const verifier = this.#derive("pkce", state);
    const nonce = this.#derive("nonce", state);
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set("client_id", this.#config.clientId);
    url.searchParams.set("redirect_uri", this.callbackUrl());
    url.searchParams.set("response_type", "code");
    url.searchParams.set("response_mode", "query");
    url.searchParams.set("scope", this.#config.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", sha256Base64url(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (purpose !== "login") url.searchParams.set("prompt", "login");
    if (purpose === "step-up") url.searchParams.set("max_age", "0");
    // The raw state is returned so the transport layer can additionally bind the ceremony to the
    // initiating browser (signed cookie). The server-side row alone prevents replay but not a
    // login-CSRF callback forced onto a DIFFERENT browser than the one that began the flow.
    return { authorizationUrl: url.toString(), state };
  }

  async complete(input: {
    state: string;
    code: string;
    currentUserId: string | null;
  }): Promise<OidcCompletion> {
    if (!input.state || !input.code) {
      throw new OidcProtocolError("OIDC callback is incomplete", "invalid-state");
    }
    const state = await this.#consumeState(input.state);
    if (
      (state.purpose === "link" || state.purpose === "step-up") &&
      state.user_id !== input.currentUserId
    ) {
      throw new OidcProtocolError(
        "OIDC authorization is not bound to the current session",
        "session-mismatch"
      );
    }

    const discovery = await this.#getDiscovery();
    const tokens = await this.#exchangeCode(discovery, input.code, input.state);
    if (!tokens.id_token) {
      throw new OidcProtocolError("OIDC provider returned no ID token", "provider-error");
    }
    const claims = await this.#verifyIdToken(
      tokens.id_token,
      discovery,
      this.#derive("nonce", input.state)
    );
    const email =
      claims.email_verified === true && typeof claims.email === "string" ? claims.email : null;
    const displayName = cleanClaim(claims.name) ?? cleanClaim(claims.preferred_username) ?? email;

    if (state.purpose === "link") {
      const userId = state.user_id!;
      await this.#linkIdentity(userId, claims.sub, email, displayName);
      return { purpose: "link", userId, email, displayName };
    }

    const identity = await this.#identityBySubject(claims.sub);
    if (!identity) {
      throw new OidcProtocolError(
        "This external identity is not linked to a Mediarr account",
        "unlinked"
      );
    }

    if (state.purpose === "step-up") {
      if (identity.user_id !== state.user_id) {
        throw new OidcProtocolError("OIDC identity belongs to another account", "session-mismatch");
      }
      if (!this.#trustedExternalMfa(claims)) {
        throw new OidcProtocolError(
          "The provider did not return fresh configured MFA assurance",
          "assurance-insufficient"
        );
      }
      return { purpose: "step-up", userId: identity.user_id, trustedExternalMfa: true };
    }

    const lastLoginAt = new Date(this.#now()).toISOString();
    await sql`
      update oidc_identities
      set last_login_at = ${lastLoginAt}, email = ${email}, display_name = ${displayName}
      where id = ${identity.id}
    `.execute(this.#db);
    return {
      purpose: "login",
      userId: identity.user_id,
      trustedExternalMfa: this.#trustedExternalMfa(claims),
      email,
      displayName,
    };
  }

  async linkSummary(userId: string): Promise<OidcLinkSummary> {
    const identity = await this.#identityByUser(userId);
    return {
      linked: identity !== null,
      issuer: this.#config.issuerUrl,
      providerName: this.#config.displayName,
      email: identity?.email ?? null,
      displayName: identity?.display_name ?? null,
      linkedAt: identity?.linked_at ?? null,
      lastLoginAt: identity?.last_login_at ?? null,
    };
  }

  async unlink(userId: string): Promise<boolean> {
    const before = await this.#identityByUser(userId);
    if (!before) return false;
    await sql`delete from oidc_identities where id = ${before.id} and user_id = ${userId}`.execute(
      this.#db
    );
    return true;
  }

  async #linkIdentity(
    userId: string,
    subject: string,
    email: string | null,
    displayName: string | null
  ): Promise<void> {
    const bySubject = await this.#identityBySubject(subject);
    if (bySubject && bySubject.user_id !== userId) {
      throw new OidcProtocolError("OIDC identity is already linked", "link-conflict");
    }
    const byUser = await this.#identityByUser(userId);
    if (byUser && byUser.subject !== subject) {
      throw new OidcProtocolError(
        "This Mediarr account is already linked to another identity at this issuer",
        "link-conflict"
      );
    }
    if (bySubject) {
      await sql`
        update oidc_identities
        set email = ${email}, display_name = ${displayName}
        where id = ${bySubject.id}
      `.execute(this.#db);
      return;
    }
    const linkedAt = new Date(this.#now()).toISOString();
    try {
      await sql`
        insert into oidc_identities
          (id, issuer, subject, user_id, email, display_name, linked_at, last_login_at)
        values
          (${randomUUID()}, ${this.#config.issuerUrl}, ${subject}, ${userId}, ${email}, ${displayName}, ${linkedAt}, null)
      `.execute(this.#db);
    } catch (cause) {
      throw new OidcProtocolError(
        `OIDC identity link conflicted with an existing mapping: ${cause instanceof Error ? cause.name : "constraint"}`,
        "link-conflict"
      );
    }
  }

  async #identityBySubject(subject: string): Promise<OidcIdentityRow | null> {
    const result = await sql<OidcIdentityRow>`
      select id, issuer, subject, user_id, email, display_name, linked_at, last_login_at
      from oidc_identities
      where issuer = ${this.#config.issuerUrl} and subject = ${subject}
      limit 1
    `.execute(this.#db);
    return result.rows[0] ?? null;
  }

  async #identityByUser(userId: string): Promise<OidcIdentityRow | null> {
    const result = await sql<OidcIdentityRow>`
      select id, issuer, subject, user_id, email, display_name, linked_at, last_login_at
      from oidc_identities
      where issuer = ${this.#config.issuerUrl} and user_id = ${userId}
      limit 1
    `.execute(this.#db);
    return result.rows[0] ?? null;
  }

  async #consumeState(rawState: string): Promise<OidcStateRow> {
    if (rawState.length < 32 || rawState.length > 256) {
      throw new OidcProtocolError("OIDC state is malformed", "invalid-state");
    }
    const now = new Date(this.#now()).toISOString();
    const result = await sql<OidcStateRow>`
      update oidc_states
      set consumed_at = ${now}
      where state_hash = ${sha256(rawState)}
        and consumed_at is null
        and expires_at > ${now}
      returning state_hash, purpose, user_id, created_at, expires_at, consumed_at
    `.execute(this.#db);
    const row = result.rows[0];
    if (!row || !["login", "link", "step-up"].includes(row.purpose)) {
      throw new OidcProtocolError("OIDC state is expired, replayed or unknown", "invalid-state");
    }
    return row;
  }

  async #getDiscovery(): Promise<OidcDiscovery> {
    if (this.#discovery && this.#discovery.expiresAt > this.#now()) return this.#discovery.value;
    const base = this.#config.issuerUrl.endsWith("/")
      ? this.#config.issuerUrl
      : `${this.#config.issuerUrl}/`;
    const discoveryUrl = new URL(".well-known/openid-configuration", base);
    const response = await this.#http.request(discoveryUrl, {
      method: "GET",
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
    });
    if (response.statusCode !== 200) {
      throw new OidcProtocolError("OIDC discovery request failed", "provider-error");
    }
    const raw = response.json();
    if (!isRecord(raw)) {
      throw new OidcProtocolError("OIDC discovery was not an object", "provider-error");
    }
    const value: OidcDiscovery = {
      issuer: requiredString(raw, "issuer"),
      authorization_endpoint: requiredString(raw, "authorization_endpoint"),
      token_endpoint: requiredString(raw, "token_endpoint"),
      jwks_uri: requiredString(raw, "jwks_uri"),
      ...(stringArray(raw.token_endpoint_auth_methods_supported)
        ? { token_endpoint_auth_methods_supported: stringArray(raw.token_endpoint_auth_methods_supported)! }
        : {}),
      ...(stringArray(raw.id_token_signing_alg_values_supported)
        ? { id_token_signing_alg_values_supported: stringArray(raw.id_token_signing_alg_values_supported)! }
        : {}),
    };
    if (value.issuer !== this.#config.issuerUrl) {
      throw new OidcProtocolError("OIDC discovery issuer does not match configuration", "provider-error");
    }
    for (const endpoint of [value.authorization_endpoint, value.token_endpoint, value.jwks_uri]) {
      assertEndpoint(endpoint);
    }
    this.#discovery = { value, expiresAt: this.#now() + DISCOVERY_TTL_MS };
    return value;
  }

  async #exchangeCode(
    discovery: OidcDiscovery,
    code: string,
    state: string
  ): Promise<OidcTokenResponse> {
    if (code.length > 8_192) {
      throw new OidcProtocolError("OIDC code is too large", "provider-error");
    }
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.callbackUrl(),
      client_id: this.#config.clientId,
      code_verifier: this.#derive("pkce", state),
    });
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    };
    const methods = discovery.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    if (this.#config.clientSecret) {
      if (methods.includes("client_secret_basic")) {
        const user = encodeURIComponent(this.#config.clientId);
        const pass = encodeURIComponent(this.#config.clientSecret.reveal());
        headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
      } else if (methods.includes("client_secret_post")) {
        form.set("client_secret", this.#config.clientSecret.reveal());
      } else {
        throw new OidcProtocolError(
          "OIDC provider does not advertise a supported client authentication method",
          "provider-error"
        );
      }
    } else if (!methods.includes("none")) {
      throw new OidcProtocolError(
        "OIDC provider requires confidential-client authentication but no client secret is configured",
        "provider-error"
      );
    }

    const response = await this.#http.request(discovery.token_endpoint, {
      method: "POST",
      headers,
      body: form.toString(),
      timeoutMs: 8_000,
      maxResponseBytes: 512 * 1024,
    });
    if (response.statusCode !== 200) {
      throw new OidcProtocolError("OIDC token exchange failed", "provider-error");
    }
    const raw = response.json();
    if (!isRecord(raw)) {
      throw new OidcProtocolError("OIDC token response was not an object", "provider-error");
    }
    return {
      ...(typeof raw.id_token === "string" ? { id_token: raw.id_token } : {}),
      ...(typeof raw.token_type === "string" ? { token_type: raw.token_type } : {}),
    };
  }

  async #verifyIdToken(
    token: string,
    discovery: OidcDiscovery,
    expectedNonce: string
  ): Promise<OidcClaims> {
    if (token.length > 512 * 1024) {
      throw new OidcProtocolError("OIDC ID token exceeds the safety limit", "invalid-token");
    }
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((p) => p.length === 0 || p.length > MAX_JWT_SEGMENT)) {
      throw new OidcProtocolError("OIDC ID token is malformed", "invalid-token");
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
    const header = parseJsonSegment(encodedHeader);
    const payload = parseJsonSegment(encodedPayload);
    if (!isRecord(header) || !isRecord(payload)) {
      throw new OidcProtocolError("OIDC ID token JSON is malformed", "invalid-token");
    }
    const alg = requiredString(header, "alg");
    if (!(["RS256", "PS256", "ES256"] as const).includes(alg as "RS256" | "PS256" | "ES256")) {
      throw new OidcProtocolError(`OIDC ID token algorithm ${alg} is not allowed`, "invalid-token");
    }
    if (
      discovery.id_token_signing_alg_values_supported &&
      !discovery.id_token_signing_alg_values_supported.includes(alg)
    ) {
      throw new OidcProtocolError(
        "OIDC ID token uses an algorithm not advertised by the issuer",
        "invalid-token"
      );
    }
    const kid = typeof header.kid === "string" ? header.kid : null;
    const key = await this.#verificationKey(discovery.jwks_uri, kid, alg);
    const data = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");
    const signature = Buffer.from(encodedSignature, "base64url");
    const valid = verifyJwtSignature(alg, data, key, signature);
    if (!valid) {
      throw new OidcProtocolError("OIDC ID token signature is invalid", "invalid-token");
    }

    const claims = coerceClaims(payload);
    const now = Math.floor(this.#now() / 1000);
    if (claims.iss !== this.#config.issuerUrl) {
      throw new OidcProtocolError("OIDC ID token issuer is invalid", "invalid-token");
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(this.#config.clientId)) {
      throw new OidcProtocolError("OIDC ID token audience is invalid", "invalid-token");
    }
    if (audiences.length > 1 && claims.azp !== this.#config.clientId) {
      throw new OidcProtocolError("OIDC ID token authorized party is invalid", "invalid-token");
    }
    if (claims.exp < now - CLOCK_SKEW_SECONDS) {
      throw new OidcProtocolError("OIDC ID token is expired", "invalid-token");
    }
    if (claims.nbf !== undefined && claims.nbf > now + CLOCK_SKEW_SECONDS) {
      throw new OidcProtocolError("OIDC ID token is not valid yet", "invalid-token");
    }
    if (claims.iat !== undefined && claims.iat > now + CLOCK_SKEW_SECONDS) {
      throw new OidcProtocolError("OIDC ID token was issued in the future", "invalid-token");
    }
    if (!constantTimeEqual(claims.nonce, expectedNonce)) {
      throw new OidcProtocolError("OIDC ID token nonce is invalid", "invalid-token");
    }
    return claims;
  }

  async #verificationKey(jwksUri: string, kid: string | null, alg: string): Promise<KeyObject> {
    let cached = this.#jwks.get(jwksUri);
    if (!cached || cached.expiresAt <= this.#now()) {
      const response = await this.#http.request(jwksUri, {
        method: "GET",
        timeoutMs: 5_000,
        maxResponseBytes: 1024 * 1024,
      });
      if (response.statusCode !== 200) {
        throw new OidcProtocolError("OIDC JWKS request failed", "provider-error");
      }
      const raw = response.json();
      if (!isRecord(raw) || !Array.isArray(raw.keys) || raw.keys.length === 0 || raw.keys.length > 50) {
        throw new OidcProtocolError("OIDC JWKS is malformed", "provider-error");
      }
      const value: JwkSet = { keys: raw.keys.filter(isRecord) as JsonWebKey[] };
      cached = { value, expiresAt: this.#now() + JWKS_TTL_MS };
      this.#jwks.set(jwksUri, cached);
    }
    const candidates = cached.value.keys.filter((key) => {
      if (kid && key.kid !== kid) return false;
      if (key.use && key.use !== "sig") return false;
      if (key.alg && key.alg !== alg) return false;
      return true;
    });
    if (candidates.length !== 1) {
      throw new OidcProtocolError("OIDC signing key is missing or ambiguous", "invalid-token");
    }
    try {
      return createPublicKey({ key: candidates[0]!, format: "jwk" });
    } catch {
      throw new OidcProtocolError("OIDC signing key cannot be imported", "invalid-token");
    }
  }

  #trustedExternalMfa(claims: OidcClaims): boolean {
    const amr = claims.amr ?? [];
    const mapped =
      this.#config.trustedAmr.some((value) => amr.includes(value)) ||
      (typeof claims.acr === "string" && this.#config.trustedAcr.includes(claims.acr));
    if (!mapped || typeof claims.auth_time !== "number" || !Number.isFinite(claims.auth_time)) {
      return false;
    }
    const now = Math.floor(this.#now() / 1000);
    const age = now - claims.auth_time;
    return age >= -CLOCK_SKEW_SECONDS && age <= EXTERNAL_MFA_MAX_AGE_SECONDS;
  }

  #derive(label: "pkce" | "nonce", state: string): string {
    return createHmac("sha256", this.#secretKey).update(`oidc:${label}:${state}`).digest("base64url");
  }
}

function verifyJwtSignature(alg: string, data: Buffer, key: KeyObject, signature: Buffer): boolean {
  if (alg === "RS256") return verifySignature("RSA-SHA256", data, key, signature);
  if (alg === "PS256") {
    return verifySignature(
      "sha256",
      data,
      {
        key,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
      },
      signature
    );
  }
  if (alg === "ES256") {
    return verifySignature("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature);
  }
  return false;
}

function coerceClaims(raw: Record<string, unknown>): OidcClaims {
  const iss = requiredString(raw, "iss");
  const sub = requiredString(raw, "sub");
  if (sub.length > 1024) {
    throw new OidcProtocolError("OIDC subject is too large", "invalid-token");
  }
  const aud = raw.aud;
  if (
    !(
      typeof aud === "string" ||
      (Array.isArray(aud) && aud.length > 0 && aud.every((v) => typeof v === "string"))
    )
  ) {
    throw new OidcProtocolError("OIDC audience claim is malformed", "invalid-token");
  }
  if (typeof raw.exp !== "number" || !Number.isFinite(raw.exp)) {
    throw new OidcProtocolError("OIDC expiry claim is missing", "invalid-token");
  }
  const nonce = requiredString(raw, "nonce");
  return {
    iss,
    sub,
    aud: aud as string | string[],
    exp: raw.exp,
    ...(typeof raw.iat === "number" && Number.isFinite(raw.iat) ? { iat: raw.iat } : {}),
    ...(typeof raw.nbf === "number" && Number.isFinite(raw.nbf) ? { nbf: raw.nbf } : {}),
    ...(typeof raw.auth_time === "number" && Number.isFinite(raw.auth_time)
      ? { auth_time: raw.auth_time }
      : {}),
    nonce,
    ...(typeof raw.azp === "string" ? { azp: raw.azp } : {}),
    ...(typeof raw.email === "string" ? { email: raw.email } : {}),
    ...(typeof raw.email_verified === "boolean" ? { email_verified: raw.email_verified } : {}),
    ...(typeof raw.preferred_username === "string"
      ? { preferred_username: raw.preferred_username }
      : {}),
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    ...(stringArray(raw.amr) ? { amr: stringArray(raw.amr)! } : {}),
    ...(typeof raw.acr === "string" ? { acr: raw.acr } : {}),
  };
}

function parseJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new OidcProtocolError("OIDC ID token JSON cannot be decoded", "invalid-token");
  }
}

function requiredString(object: Record<string, unknown>, key: string): string {
  const value = object[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new OidcProtocolError(`OIDC ${key} is missing`, "provider-error");
  }
  return value;
}

function assertEndpoint(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OidcProtocolError("OIDC discovery contains an invalid endpoint", "provider-error");
  }
  const localhost = url.hostname === "localhost";
  if (url.protocol !== "https:" && !(localhost && url.protocol === "http:")) {
    throw new OidcProtocolError("OIDC endpoints must use HTTPS", "provider-error");
  }
  if (url.username || url.password || url.hash) {
    throw new OidcProtocolError("OIDC endpoint contains forbidden URL components", "provider-error");
  }
}

function cleanClaim(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 512) : null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Base64url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? (value as string[])
    : null;
}
