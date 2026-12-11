import type { AppConfig, SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  getAuthOidcCallbackQuerySchema,
  postAuthOidcLinkBodySchema,
} from "@mediarr/contracts/requests/oidc";
import type { Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { requireFreshMfa } from "../plugins/auth.js";
import { MfaService } from "../services/mfa.js";
import { OidcProtocolError, OidcService, type OidcCompletion } from "../services/oidc.js";
import { PasskeyService } from "../services/passkeys.js";
import { requirePasswordReproof } from "../services/passwordReproof.js";
import {
  createSession,
  markSessionMfaVerified,
  MFA_STEP_UP_TTL_MS,
  SESSION_COOKIE,
} from "../services/sessions.js";
import { findUserById } from "../services/users.js";

const OIDC_MFA_COOKIE = "mediarr_oidc_mfa";
const OIDC_TXN_COOKIE = "mediarr_oidc_txn";
const OIDC_BRIDGE_TTL_SECONDS = 10 * 60;

/** Length-safe constant-time string comparison for browser-supplied ceremony values. */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function registerOidcRoutes(
  app: FastifyInstance,
  db: Db,
  config: AppConfig,
  options: { secretBox?: SecretBox | undefined } = {}
): void {
  const oidcConfig = config.oidc;
  const http = oidcConfig
    ? new SafeHttpClient({
        allowPrivateHosts: [
          ...new Set([...config.allowPrivateHosts, new URL(oidcConfig.issuerUrl).hostname]),
        ],
        userAgent: "Mediarr/OIDC",
        timeoutMs: 8_000,
        maxResponseBytes: 1024 * 1024,
        // OIDC discovery/token/JWKS endpoints are issuer metadata, not navigation. Never follow a
        // redirect carrying a client secret, authorization code or other backchannel material.
        maxRedirects: 0,
        retries: 1,
        maxConcurrencyPerHost: 2,
      })
    : null;
  const oidc =
    oidcConfig && config.publicUrl && http
      ? new OidcService({
          db,
          config: oidcConfig,
          http,
          publicUrl: config.publicUrl,
          secretKey: config.secretKey.reveal(),
        })
      : null;
  const mfa = new MfaService(db, options.secretBox);
  const passkeys = new PasskeyService(db);

  if (http) app.addHook("onClose", async () => http.close());

  const cookieOptions = {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.secureCookies === true,
    signed: true,
  } as const;

  function requireOidc(): OidcService {
    if (!oidc) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.openid_connect_is_not_configured_1eef674b68"),
        409,
        {
          reason: "OIDC_DISABLED",
        }
      );
    }
    return oidc;
  }

  function currentUser(req: FastifyRequest): { id: string; username: string; role: string } {
    if (!req.sessionUser) {
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.authentication_required_0fcfb12dfa"),
        401
      );
    }
    return req.sessionUser;
  }

  function currentSessionToken(req: FastifyRequest): string | null {
    const signed = req.cookies[SESSION_COOKIE];
    if (!signed) return null;
    const unsigned = req.unsignCookie(signed);
    return unsigned.valid ? (unsigned.value ?? null) : null;
  }

  function setSessionCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 });
  }

  function setMfaBridgeCookie(reply: FastifyReply, challengeToken: string): void {
    reply.setCookie(OIDC_MFA_COOKIE, challengeToken, {
      ...cookieOptions,
      maxAge: OIDC_BRIDGE_TTL_SECONDS,
    });
  }

  function clearMfaBridgeCookie(reply: FastifyReply): void {
    reply.clearCookie(OIDC_MFA_COOKIE, { path: "/" });
  }

  /**
   * Login-CSRF defense: the server-side state row is single-use, but on its own it cannot tell
   * WHICH browser began the ceremony — an attacker could start a flow, authenticate at the IdP as
   * themselves, withhold their callback, and force the victim's browser onto it, silently signing
   * the victim into the attacker's account. Binding the raw state to a signed, HttpOnly, SameSite
   * cookie set at begin time means the callback only completes in the browser that initiated it.
   * SameSite=Lax still sends the cookie on the IdP's top-level GET redirect back to Mediarr.
   */
  function setTxnCookie(reply: FastifyReply, state: string): void {
    reply.setCookie(OIDC_TXN_COOKIE, state, {
      ...cookieOptions,
      maxAge: OIDC_BRIDGE_TTL_SECONDS,
    });
  }

  function txnCookieMatches(req: FastifyRequest, state: string): boolean {
    const signed = req.cookies[OIDC_TXN_COOKIE];
    if (!signed) return false;
    const unsigned = req.unsignCookie(signed);
    return unsigned.valid && !!unsigned.value && safeEqual(unsigned.value, state);
  }

  function clearTxnCookie(reply: FastifyReply): void {
    reply.clearCookie(OIDC_TXN_COOKIE, { path: "/" });
  }

  app.get("/auth/oidc/status", { schema: { tags: ["auth"] } }, async () =>
    oidc
      ? oidc.publicStatus()
      : {
          enabled: false as const,
          providerName: null,
          externalMfaMappingConfigured: false,
        }
  );

  app.post("/auth/oidc/login", { schema: { tags: ["auth"] } }, async (_req, reply) => {
    const { authorizationUrl, state } = await requireOidc().begin("login", null);
    setTxnCookie(reply, state);
    return { authorizationUrl };
  });

  /**
   * OIDC authorization callbacks are top-level GETs by protocol convention. Three independent fences
   * apply: the state row is single-use server-side; every callback must arrive in the browser that
   * began the ceremony (signed txn cookie — the login-CSRF defense); and link/step-up callbacks
   * additionally require the same signed Mediarr session that initiated them. Observe/DENY_ALL
   * intentionally keeps authentication control reachable, matching password/MFA/passkey behavior.
   */
  app.get(
    "/auth/oidc/callback",
    {
      schema: {
        querystring: getAuthOidcCallbackQuerySchema,
        tags: ["auth"],
      },
    },
    async (req, reply) => {
      const query = req.query as { state?: string; code?: string; error?: string };
      clearTxnCookie(reply);
      if (query.error || !query.state || !query.code) {
        req.log.warn(
          { oidcError: query.error ? "provider_rejected" : "incomplete" },
          "OIDC callback rejected"
        );
        return reply.redirect("/login?oidc=error");
      }
      if (!txnCookieMatches(req, query.state)) {
        // The state row stays unconsumed on purpose: the browser that actually began the flow can
        // still complete it, while the forced callback in a foreign browser does nothing.
        req.log.warn({ reason: "browser-mismatch" }, "OIDC callback rejected");
        return reply.redirect("/login?oidc=state");
      }

      let completion: OidcCompletion;
      try {
        completion = await requireOidc().complete({
          state: query.state,
          code: query.code,
          currentUserId: req.sessionUser?.id ?? null,
        });
      } catch (cause) {
        const reason = cause instanceof OidcProtocolError ? cause.reason : "provider-error";
        req.log.warn({ reason }, "OIDC callback failed");
        if (reason === "unlinked") return reply.redirect("/login?oidc=unlinked");
        if (reason === "invalid-state") return reply.redirect("/login?oidc=state");
        if (reason === "link-conflict") return reply.redirect("/security/sso?oidc=conflict");
        if (reason === "session-mismatch") return reply.redirect("/security/sso?oidc=session");
        if (reason === "assurance-insufficient") {
          return reply.redirect("/security/sso?oidc=assurance");
        }
        return reply.redirect("/login?oidc=error");
      }

      if (completion.purpose === "link") {
        req.log.info({ userId: completion.userId }, "OIDC identity linked");
        return reply.redirect("/security/sso?oidc=linked");
      }

      if (completion.purpose === "step-up") {
        const rawSession = currentSessionToken(req);
        if (!rawSession || !(await markSessionMfaVerified(db, rawSession))) {
          return reply.redirect("/login?oidc=session");
        }
        req.log.info({ userId: completion.userId }, "OIDC assurance accepted for step-up");
        return reply.redirect("/security/sso?oidc=verified");
      }

      const user = await findUserById(db, completion.userId);
      if (!user || user.disabled_at) return reply.redirect("/login?oidc=account");
      const localMfaRequired = await mfa.isRequired(user.id);
      if (localMfaRequired && !completion.trustedExternalMfa) {
        const challenge = await mfa.createChallenge(user.id, req.ip);
        setMfaBridgeCookie(reply, challenge.token);
        return reply.redirect("/login?oidc=mfa");
      }

      const mfaVerifiedAt =
        localMfaRequired && completion.trustedExternalMfa ? new Date().toISOString() : null;
      const session = await createSession(db, user.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
        mfaVerifiedAt,
      });
      setSessionCookie(reply, session.token);
      req.log.info(
        { userId: user.id, trustedExternalMfa: completion.trustedExternalMfa },
        "OIDC login completed"
      );
      return reply.redirect("/");
    }
  );

  /** Same-origin, one-time transfer from the HttpOnly OIDC bridge cookie into the existing MFA flow. */
  app.get("/auth/oidc/mfa", { schema: { tags: ["auth"] } }, async (req, reply) => {
    const signed = req.cookies[OIDC_MFA_COOKIE];
    clearMfaBridgeCookie(reply);
    if (!signed) {
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.oidc_mfa_continuation_is_unavailable_13567381ce"),
        401
      );
    }
    const unsigned = req.unsignCookie(signed);
    if (!unsigned.valid || !unsigned.value) {
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.oidc_mfa_continuation_is_unavailable_13567381ce"),
        401
      );
    }
    return {
      challengeToken: unsigned.value,
      passkeyAvailable: (await passkeys.hasForChallenge(unsigned.value)) === true,
    };
  });

  app.get("/auth/oidc/link", { schema: { tags: ["auth"] } }, async (req) =>
    requireOidc().linkSummary(currentUser(req).id)
  );

  app.post(
    "/auth/oidc/link",
    {
      schema: { body: postAuthOidcLinkBodySchema, tags: ["auth"] },
    },
    async (req, reply) => {
      const user = currentUser(req);
      requireFreshMfa(req);
      const record = await findUserById(db, user.id);
      const password = (req.body as { password: string }).password;
      await requirePasswordReproof(db, {
        ip: req.ip,
        actorId: user.id,
        passwordHash: record?.password_hash,
        password,
      });
      const { authorizationUrl, state } = await requireOidc().begin("link", user.id);
      setTxnCookie(reply, state);
      return { authorizationUrl };
    }
  );

  app.delete(
    "/auth/oidc/link",
    {
      schema: { body: postAuthOidcLinkBodySchema, tags: ["auth"] },
    },
    async (req) => {
      const user = currentUser(req);
      requireFreshMfa(req);
      const record = await findUserById(db, user.id);
      const password = (req.body as { password: string }).password;
      await requirePasswordReproof(db, {
        ip: req.ip,
        actorId: user.id,
        passwordHash: record?.password_hash,
        password,
      });
      const removed = await requireOidc().unlink(user.id);
      if (!removed) {
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.oidc_identity_is_not_linked_e3c62b35d1"),
          404
        );
      }
      req.log.warn({ userId: user.id }, "OIDC identity unlinked");
      return { ok: true as const };
    }
  );

  app.post("/auth/oidc/step-up", { schema: { tags: ["auth"] } }, async (req, reply) => {
    const user = currentUser(req);
    const summary = await requireOidc().linkSummary(user.id);
    if (!summary.linked) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.link_this_account_to_the_23425e2de2"),
        409,
        { reason: "OIDC_UNLINKED" }
      );
    }
    const { authorizationUrl, state } = await requireOidc().begin("step-up", user.id);
    setTxnCookie(reply, state);
    return {
      authorizationUrl,
      assuranceWindowSeconds: Math.floor(MFA_STEP_UP_TTL_MS / 1000),
    };
  });
}
