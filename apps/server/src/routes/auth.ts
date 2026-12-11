import type { Secret, SecretBox } from "@mediarr/config";
import {
  AppError,
  ErrorCode,
  loginRequestSchema,
  sessionResponseSchema,
  setupRequestSchema,
  setupStatusResponseSchema,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  emptyResponse,
  postAuthMfaDisableBodySchema,
  postAuthMfaRecoveryCodesBodySchema,
  postAuthPasskeysRegisterOptionsBodySchema,
  postAuthMfaVerifyBodySchema,
  postAuthMfaPasskeyVerifyBodySchema,
  postAuthPasskeysRegisterVerifyBodySchema,
  postAuthMfaPasskeyOptionsBodySchema,
  postAuthMfaConfirmBodySchema,
  postAuthMfaStepUpBodySchema,
} from "@mediarr/contracts/requests/auth";
import type { Db } from "@mediarr/database";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { authorizeAction, requireFreshMfa } from "../plugins/auth.js";
import { hasAdultPermission, privacyScope } from "../services/adultScope.js";
import { LoginRateLimiter } from "../services/loginRateLimit.js";
import { MfaService } from "../services/mfa.js";
import { MFA_POLICIES, MfaPolicyService, type MfaPolicy } from "../services/mfaPolicy.js";
import {
  isLanAddress,
  MfaRemotePolicyService,
  remoteMfaBlocks,
} from "../services/mfaRemotePolicy.js";
import { passkeyReadiness } from "../services/passkeyReadiness.js";
import { PasskeyService, type PasskeyContext } from "../services/passkeys.js";
import { verifyAgainstDummy, verifyPassword } from "../services/passwords.js";
import { requirePasswordReproof } from "../services/passwordReproof.js";
import {
  createSession,
  extendSession,
  markSessionMfaVerified,
  MFA_STEP_UP_TTL_MS,
  revokeSession,
  SESSION_COOKIE,
} from "../services/sessions.js";
import { countUsers, createUser, findUserById, findUserByUsername } from "../services/users.js";
import { withBootstrapRestoreGate } from "../services/bootstrapRestore.js";
import { isNewAccount, readDisplayPrefs, readHomeLayout, readMediaTypes, readQuietHours, readShellPreferences } from "./accountPreferences.js";

export function registerAuthRoutes(
  app: FastifyInstance,
  db: Db,
  options: {
    secureCookies?: boolean;
    secretBox?: SecretBox | undefined;
    publicUrl?: string | null;
    /** fastify trustProxy value — reported by the passkey readiness diagnostics */
    trustedProxies?: boolean | string[];
    oidcConfigured?: boolean;
    bootstrapToken?: Secret | null;
    requireBootstrapToken?: boolean;
    assertSetupAvailable?: () => Promise<void>;
  } = {}
): void {
  const limiter = new LoginRateLimiter(db);
  const mfa = new MfaService(db, options.secretBox);
  const mfaPolicy = new MfaPolicyService(db);
  const remotePolicy = new MfaRemotePolicyService(db);
  const passkeys = new PasskeyService(db);

  const cookieOptions = {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    // Plain-HTTP LAN deployments are the default; HTTPS deployments (direct or behind a
    // TLS-terminating proxy) set MEDIARR_SECURE_COOKIES=1 — see docs/deployment.
    secure: options.secureCookies === true,
    signed: true,
  } as const;

  function setSessionCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 });
  }

  function currentSessionToken(req: FastifyRequest): string | null {
    const signed = req.cookies[SESSION_COOKIE];
    if (!signed) return null;
    const unsigned = req.unsignCookie(signed);
    return unsigned.valid ? (unsigned.value ?? null) : null;
  }

  function passkeyContext(req: FastifyRequest): PasskeyContext {
    const rawOrigin = req.headers.origin;
    if (!rawOrigin || rawOrigin === "null") {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.passkey_ceremonies_require_a_browser_5a099ae9a5"),
        400
      );
    }
    let origin: URL;
    try {
      origin = new URL(rawOrigin);
    } catch {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.invalid_passkey_origin_e4c1005dd0"),
        400
      );
    }
    if (options.publicUrl && origin.origin !== options.publicUrl) {
      throw new AppError(
        ErrorCode.CSRF_REJECTED,
        applicationMessage("apiMessage.browser_origin_does_not_match_8c5e50c69f"),
        403
      );
    }
    const canonical = options.publicUrl ? new URL(options.publicUrl) : origin;
    if (isIP(canonical.hostname) !== 0) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.passkeys_require_a_hostname_localhost_1cd1dc425b"),
        409
      );
    }
    if (canonical.protocol !== "https:" && canonical.hostname !== "localhost") {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.passkeys_require_https_http_is_f98c7e9cfa"),
        409
      );
    }
    return { rpID: canonical.hostname, origin: canonical.origin };
  }

  function assurance(verifiedAt: string | null, required: boolean) {
    return {
      mfaRequired: required,
      mfaVerifiedAt: verifiedAt,
      stepUpExpiresAt: verifiedAt
        ? new Date(new Date(verifiedAt).getTime() + MFA_STEP_UP_TTL_MS).toISOString()
        : null,
    };
  }

  async function sessionPolicy(role: string, mfaRequired: boolean) {
    const policy = await mfaPolicy.get();
    return {
      mfaPolicy: policy,
      mfaEnrollmentRequired: mfaPolicy.applies(policy, role) && !mfaRequired,
    };
  }

  app.get(
    "/auth/setup-status",
    { schema: { response: { 200: setupStatusResponseSchema }, tags: ["auth"] } },
    async () => ({ setupComplete: (await countUsers(db)) > 0 })
  );

  // Serializes concurrent first-boot setup attempts (single-process deployment model); the
  // countUsers check inside the chain makes the second concurrent attempt fail cleanly.
  let setupChain: Promise<unknown> = Promise.resolve();

  app.post(
    "/auth/setup",
    {
      schema: {
        body: setupRequestSchema,
        response: { 200: sessionResponseSchema },
        tags: ["auth"],
      },
    },
    async (req, reply) => {
      const body = req.body as z.infer<typeof setupRequestSchema>;
      const run = setupChain.then(() => withBootstrapRestoreGate(async () => {
        await options.assertSetupAvailable?.();
        if ((await countUsers(db)) > 0) {
          throw new AppError(
            ErrorCode.SETUP_ALREADY_COMPLETE,
            applicationMessage("apiMessage.initial_setup_was_already_completed_1ce2916995"),
            409
          );
        }
        if (options.requireBootstrapToken) {
          const expected = options.bootstrapToken?.reveal();
          if (!expected) {
            throw new AppError(
              ErrorCode.FORBIDDEN,
              applicationMessage("apiMessage.initial_setup_is_locked_configure_32923de3d8"),
              503
            );
          }
          const supplied = body.bootstrapToken ?? "";
          const expectedHash = createHash("sha256").update(expected).digest();
          const suppliedHash = createHash("sha256").update(supplied).digest();
          if (!timingSafeEqual(expectedHash, suppliedHash)) {
            throw new AppError(
              ErrorCode.INVALID_CREDENTIALS,
              applicationMessage("apiMessage.invalid_bootstrap_token_f44f0a12a3"),
              401
            );
          }
        }
        return createUser(db, { username: body.username, password: body.password, role: "admin" });
      }));
      setupChain = run.catch(() => undefined);
      const user = await run;
      const session = await createSession(db, user.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
      });
      setSessionCookie(reply, session.token);
      req.log.info({ userId: user.id }, "initial admin created");
      return {
        user: { id: user.id, username: user.username, role: user.role },
        expiresAt: session.expiresAt,
        ...assurance(null, false),
        ...(await sessionPolicy(user.role, false)),
      };
    }
  );

  app.post(
    "/auth/login",
    // the response is EITHER a session or an MFA challenge, so no single fixed response schema
    { schema: { body: loginRequestSchema, tags: ["auth"] } },
    async (req, reply) => {
      const body = req.body as z.infer<typeof loginRequestSchema>;
      // D14: pair/IP locks refuse outright. An account-only lock (cross-address spray) still lets
      // an address without failures of its own prove the correct password, so a spray can never
      // keep the owner out; a spraying address loses that after its first miss.
      const admission = await limiter.assess(req.ip, body.username);
      const rateLimited = (seconds: number) =>
        new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: seconds,
          }
        );
      if (admission.blockedSeconds > 0) throw rateLimited(admission.blockedSeconds);
      const accountLocked = admission.accountLockedSeconds > 0;
      if (accountLocked && !admission.cleanAddress)
        throw rateLimited(admission.accountLockedSeconds);

      const user = await findUserByUsername(db, body.username);
      // D14: an unknown or disabled account still pays one argon2 verify (dummy hash), so the
      // response time does not reveal which usernames exist.
      const valid =
        user && !user.disabled_at
          ? await verifyPassword(user.password_hash, body.password)
          : await verifyAgainstDummy(body.password);
      if (!valid || !user) {
        await limiter.recordFailure(req.ip, body.username, { account: true });
        if (accountLocked) throw rateLimited(admission.accountLockedSeconds);
        // identical response for unknown user vs wrong password — no username oracle
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_username_or_password_87703d6859"),
          401
        );
      }

      await limiter.recordSuccess(req.ip, body.username, { account: true });

      // §32 — a correct password is NOT a session for an MFA-enrolled user. It buys a short-lived,
      // single-use challenge; only a valid second factor exchanges that challenge for a session.
      if (await mfa.isRequired(user.id)) {
        const challenge = await mfa.createChallenge(user.id, req.ip);
        return {
          mfaRequired: true as const,
          challengeToken: challenge.token,
          expiresAt: challenge.expiresAt,
          passkeyAvailable: (await passkeys.list(user.id)).length > 0,
        };
      }

      // ST096: outside the LAN, an account without a second factor cannot sign in at all
      if (remoteMfaBlocks(await remotePolicy.get(), req.ip, false))
        throw new AppError(
          ErrorCode.FORBIDDEN,
          applicationMessage("apiMessage.mfaRemote.signInRefused"),
          403,
          { reason: "MFA_REQUIRED_OUTSIDE_LAN" }
        );

      const session = await createSession(db, user.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
      });
      setSessionCookie(reply, session.token);
      return {
        user: { id: user.id, username: user.username, role: user.role },
        expiresAt: session.expiresAt,
        ...assurance(null, false),
        ...(await sessionPolicy(user.role, false)),
      };
    }
  );

  /**
   * Second-factor exchange. Rate limited on the same limiter as passwords so a stolen challenge is no
   * cheaper to brute-force than a password, and the challenge itself burns after a few attempts.
   * Every failure returns the same error — no oracle for which part was wrong.
   */
  app.post(
    "/auth/mfa/verify",
    {
      schema: {
        body: postAuthMfaVerifyBodySchema,
        tags: ["auth"],
      },
    },
    async (req, reply) => {
      const body = req.body as { challengeToken: string; code: string };
      const lockSeconds = await limiter.check(req.ip, "mfa");
      if (lockSeconds > 0) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: lockSeconds,
          }
        );
      }
      const result = await mfa.verifySecondFactor(body.challengeToken, body.code);
      if (!result.ok) {
        await limiter.recordFailure(req.ip, "mfa");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_verification_code_4ed23ad3f0"),
          401
        );
      }
      await limiter.recordSuccess(req.ip, "mfa");
      const user = await findUserById(db, result.userId);
      if (!user || user.disabled_at) {
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_verification_code_4ed23ad3f0"),
          401
        );
      }
      const mfaVerifiedAt = new Date().toISOString();
      const session = await createSession(db, user.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
        mfaVerifiedAt,
      });
      setSessionCookie(reply, session.token);
      req.log.info(
        { userId: user.id, recovery: result.usedRecoveryCode },
        "second factor accepted"
      );
      return {
        user: { id: user.id, username: user.username, role: user.role },
        expiresAt: session.expiresAt,
        ...assurance(mfaVerifiedAt, true),
        ...(await sessionPolicy(user.role, true)),
        usedRecoveryCode: result.usedRecoveryCode,
      };
    }
  );

  /** Begin a password-first passkey assertion without exposing credential ids before password proof. */
  app.post(
    "/auth/mfa/passkey/options",
    {
      schema: {
        body: postAuthMfaPasskeyOptionsBodySchema,
        tags: ["auth"],
      },
    },
    async (req) => {
      const lockSeconds = await limiter.check(req.ip, "mfa");
      if (lockSeconds > 0) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: lockSeconds,
          }
        );
      }
      const result = await passkeys.authenticationOptions(
        (req.body as { challengeToken: string }).challengeToken,
        passkeyContext(req)
      );
      if (!result) {
        await limiter.recordFailure(req.ip, "mfa");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.passkey_verification_unavailable_3d26e14987"),
          401
        );
      }
      return result;
    }
  );

  /** Verify the signed assertion, consume both challenges, and only then mint the session. */
  app.post(
    "/auth/mfa/passkey/verify",
    {
      schema: {
        body: postAuthMfaPasskeyVerifyBodySchema,
        tags: ["auth"],
      },
    },
    async (req, reply) => {
      const lockSeconds = await limiter.check(req.ip, "mfa");
      if (lockSeconds > 0) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: lockSeconds,
          }
        );
      }
      const body = req.body as {
        ceremonyId: string;
        response: AuthenticationResponseJSON;
      };
      let result: { userId: string; purpose: "authentication" | "step-up" } | null = null;
      try {
        result = await passkeys.verifyAuthentication(body.ceremonyId, body.response);
      } catch {
        // Verification failures are deliberately neutral; authenticator details are not an oracle.
      }
      if (!result || result.purpose !== "authentication") {
        await limiter.recordFailure(req.ip, "mfa");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.passkey_verification_failed_eeac29469f"),
          401
        );
      }
      await limiter.recordSuccess(req.ip, "mfa");
      const user = await findUserById(db, result.userId);
      if (!user || user.disabled_at) {
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.passkey_verification_failed_eeac29469f"),
          401
        );
      }
      const mfaVerifiedAt = new Date().toISOString();
      const session = await createSession(db, user.id, {
        ip: req.ip,
        userAgent: req.headers["user-agent"] ?? "",
        mfaVerifiedAt,
      });
      setSessionCookie(reply, session.token);
      return {
        user: { id: user.id, username: user.username, role: user.role },
        expiresAt: session.expiresAt,
        ...assurance(mfaVerifiedAt, true),
        ...(await sessionPolicy(user.role, true)),
        usedPasskey: true,
      };
    }
  );

  // MA100: "Stay signed in" before the session runs out. Only the caller's own session moves, and
  // never past its absolute bound after sign-in; the answer says whether it can move again.
  app.post("/auth/session/extend", { schema: { tags: ["auth"] } }, async (req, reply) => {
    const token = currentSessionToken(req);
    if (!req.sessionUser || !token)
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
        401
      );
    const extended = await extendSession(db, token);
    if (!extended)
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
        401
      );
    const seconds = Math.max(1, Math.floor((Date.parse(extended.expiresAt) - Date.now()) / 1000));
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: seconds });
    return extended;
  });

  app.post(
    "/auth/logout",
    { schema: { response: { 200: emptyResponse }, tags: ["auth"] } },
    async (req, reply) => {
      const raw = req.cookies[SESSION_COOKIE];
      if (raw) {
        const unsigned = req.unsignCookie(raw);
        if (unsigned.valid && unsigned.value) await revokeSession(db, unsigned.value);
      }
      reply.clearCookie(SESSION_COOKIE, { path: "/" });
      // Artwork may sit in this browser's private cache; drop it on sign-out. Browsers honour this
      // over HTTPS only; on plain HTTP the one-day artwork lifetime is the bound.
      reply.header("clear-site-data", '"cache"');
      return { ok: true as const };
    }
  );

  app.get(
    "/auth/session",
    { schema: { response: { 200: sessionResponseSchema }, tags: ["auth"] } },
    async (req) => {
      if (!req.sessionUser || !req.sessionExpiresAt) {
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
          401
        );
      }
      // Private features are named only to a user who holds their permission.
      const features = hasAdultPermission(req.sessionUser)
        ? { features: { adult: (await privacyScope(req, db)).adult } }
        : {};
      return {
        user: req.sessionUser,
        expiresAt: req.sessionExpiresAt,
        ...assurance(req.sessionMfaVerifiedAt, req.sessionMfaRequired),
        mfaEnrollmentRequired: req.mfaEnrollmentRequired,
        mfaPolicy: req.mfaPolicy,
        ...features,
        // SN004: the account's saved Start layout rides along, so Start needs no extra request
        preferences: {
          homeLayout: (await readHomeLayout(db, req.sessionUser.id).catch(() => ({ layout: null }))).layout,
          // SN097: the media types this account sees (null = all); presentation only
          mediaTypes: await readMediaTypes(db, req.sessionUser.id).catch(() => null),
          // SN025/SN033/SN059/SN075: own shortcut keys, menu order and seen cards (null = none)
          shell: await readShellPreferences(db, req.sessionUser.id).catch(() => null),
          // SN075: a recently created account may be offered the short tour
          newAccount: await isNewAccount(db, req.sessionUser.id).catch(() => false),
          // SN092: quiet hours of the notification rules, for the administrators who manage them
          quiet: req.sessionUser.role === "admin" ? await readQuietHours(db).catch(() => null) : null,
          // ST103: language and density saved for this account
          display: await readDisplayPrefs(db, req.sessionUser.id).catch(() => null),
        },
      };
    }
  );

  app.get("/auth/mfa-policy", { schema: { tags: ["auth"] } }, async (req) => {
    if (!req.sessionUser)
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
        401
      );
    const policy = await mfaPolicy.get();
    const canManage = req.sessionUser.role === "admin" && !req.mfaEnrollmentRequired;
    const forwardedFor = req.headers["x-forwarded-for"];
    return {
      policy,
      appliesToCurrentUser: mfaPolicy.applies(policy, req.sessionUser.role),
      enrollmentRequired: req.mfaEnrollmentRequired,
      canManage,
      // ST096: the outside-LAN rule, and for administrators how Mediarr sees this request's address
      outsideLan: {
        required: await remotePolicy.get(),
        ...(canManage
          ? {
              requestAddress: req.ip,
              requestIsLan: isLanAddress(req.ip),
              trustedProxiesConfigured:
                options.trustedProxies === true ||
                (Array.isArray(options.trustedProxies) && options.trustedProxies.length > 0),
              forwardedHeaderPresent:
                typeof forwardedFor === "string" ? forwardedFor.length > 0 : Array.isArray(forwardedFor),
              sessionHasSecondFactor: req.sessionMfaRequired,
            }
          : {}),
      },
    };
  });

  app.put(
    "/auth/mfa-policy",
    {
      schema: {
        body: z
          .object({ policy: z.enum(MFA_POLICIES).optional(), outsideLan: z.boolean().optional() })
          .strict()
          .refine((body) => body.policy !== undefined || body.outsideLan !== undefined),
        tags: ["auth"],
      },
    },
    async (req) => {
      authorizeAction(req, "SECURITY_CONTROL");
      const body = req.body as { policy?: MfaPolicy; outsideLan?: boolean };
      // ST096: the outside-LAN rule. Turning it on from outside without a second factor would
      // sign the administrator out on the next request, so that is refused.
      if (body.outsideLan !== undefined) {
        if (body.outsideLan && remoteMfaBlocks(true, req.ip, req.sessionMfaRequired))
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.mfaRemote.selfLockout"),
            409,
            { reason: "MFA_REMOTE_SELF_LOCKOUT" }
          );
        await remotePolicy.set(body.outsideLan);
        req.log.warn(
          { actorId: req.sessionUser?.id, outsideLan: body.outsideLan },
          "MFA outside-LAN policy changed"
        );
        if (body.policy === undefined)
          return { policy: await mfaPolicy.get(), outsideLan: body.outsideLan, affectedAccountsWithoutMfa: 0 };
      }
      const policy = body.policy!;
      const missing = await mfaPolicy.usersMissingMfa(policy);
      if (missing.length > 0) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.every_affected_account_must_enroll_88968bd5b4"),
          409,
          { reason: "MFA_ENFORCEMENT_PREREQUISITES", users: missing }
        );
      }
      await mfaPolicy.set(policy);
      req.log.warn({ actorId: req.sessionUser?.id, policy }, "MFA enforcement policy changed");
      return { policy, affectedAccountsWithoutMfa: 0 };
    }
  );

  // ---- MFA enrollment (authenticated) --------------------------------------

  function currentUser(req: FastifyRequest): { id: string; username: string } {
    if (!req.sessionUser)
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
        401
      );
    return req.sessionUser;
  }

  app.get("/auth/mfa", { schema: { tags: ["auth"] } }, async (req) =>
    mfa.status(currentUser(req).id)
  );

  /**
   * P0B — passkey readiness diagnostics: explains, before any ceremony, whether this deployment and
   * this browser origin can register/use passkeys (secure context, hostname RP id, pinned origin,
   * proxy trust, secure cookies, OIDC redirect URI) and what to change when they cannot.
   */
  app.get("/auth/passkeys/readiness", { schema: { tags: ["auth"] } }, async (req) => {
    currentUser(req);
    const header = (name: string): string | null => {
      const v = req.headers[name];
      return typeof v === "string" && v.length > 0 ? v : Array.isArray(v) ? (v[0] ?? null) : null;
    };
    return passkeyReadiness({
      publicUrl: options.publicUrl ?? null,
      requestOrigin: header("origin"),
      requestHost: header("host"),
      requestProtocol: req.protocol,
      forwardedHeaders: {
        proto: header("x-forwarded-proto"),
        for: header("x-forwarded-for"),
        host: header("x-forwarded-host"),
      },
      trustedProxies: options.trustedProxies ?? false,
      secureCookies: options.secureCookies === true,
      oidcConfigured: options.oidcConfigured === true,
    });
  });

  app.get("/auth/passkeys", { schema: { tags: ["auth"] } }, async (req) => ({
    passkeys: await passkeys.list(currentUser(req).id),
  }));

  app.post("/auth/passkeys/step-up/options", { schema: { tags: ["auth"] } }, async (req) => {
    const user = currentUser(req);
    const lockSeconds = await limiter.check(req.ip, "mfa-step-up");
    if (lockSeconds > 0) {
      throw new AppError(
        ErrorCode.RATE_LIMITED,
        applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
        429,
        {
          retryAfterSeconds: lockSeconds,
        }
      );
    }
    const result = await passkeys.stepUpOptions(user.id, passkeyContext(req));
    if (!result) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.no_passkey_is_registered_5ca8d785af"),
        409
      );
    }
    return result;
  });

  app.post(
    "/auth/passkeys/step-up/verify",
    {
      schema: {
        body: postAuthMfaPasskeyVerifyBodySchema,
        tags: ["auth"],
      },
    },
    async (req) => {
      const user = currentUser(req);
      const lockSeconds = await limiter.check(req.ip, "mfa-step-up");
      if (lockSeconds > 0) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: lockSeconds,
          }
        );
      }
      const body = req.body as {
        ceremonyId: string;
        response: AuthenticationResponseJSON;
      };
      let result: { userId: string; purpose: "authentication" | "step-up" } | null = null;
      try {
        result = await passkeys.verifyAuthentication(body.ceremonyId, body.response);
      } catch {
        // Keep authenticator/parser failure details out of the account surface.
      }
      if (!result || result.userId !== user.id || result.purpose !== "step-up") {
        await limiter.recordFailure(req.ip, "mfa-step-up");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.passkey_verification_failed_eeac29469f"),
          401
        );
      }
      await limiter.recordSuccess(req.ip, "mfa-step-up");
      const token = currentSessionToken(req);
      const verifiedAt = token ? await markSessionMfaVerified(db, token) : null;
      if (!verifiedAt) {
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.active_session_is_no_longer_8bc5bd3de1"),
          401
        );
      }
      return assurance(verifiedAt, true);
    }
  );

  app.post(
    "/auth/passkeys/register/options",
    {
      schema: {
        body: postAuthPasskeysRegisterOptionsBodySchema,
        tags: ["auth"],
      },
    },
    async (req) => {
      const user = currentUser(req);
      if (!(await mfa.isRequired(user.id))) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.enable_an_authenticator_and_recovery_b5960d70fd"),
          409
        );
      }
      requireFreshMfa(req);
      return passkeys.registrationOptions(
        user,
        passkeyContext(req),
        (req.body as { preferredAuthenticatorType: "localDevice" | "securityKey" })
          .preferredAuthenticatorType
      );
    }
  );

  app.post(
    "/auth/passkeys/register/verify",
    {
      schema: {
        body: postAuthPasskeysRegisterVerifyBodySchema,
        tags: ["auth"],
      },
    },
    async (req) => {
      const user = currentUser(req);
      requireFreshMfa(req);
      const body = req.body as {
        ceremonyId: string;
        name: string;
        response: RegistrationResponseJSON;
      };
      let passkey = null;
      try {
        passkey = await passkeys.verifyRegistration(
          user.id,
          body.ceremonyId,
          body.name,
          body.response
        );
      } catch {
        // Do not expose attestation parser or authenticator-specific failure detail.
      }
      if (!passkey) {
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.passkey_registration_failed_99df31be25"),
          400
        );
      }
      req.log.info({ userId: user.id, credentialId: passkey.id }, "passkey registered");
      return { passkey };
    }
  );

  app.delete("/auth/passkeys/:id", { schema: { tags: ["auth"] } }, async (req) => {
    const user = currentUser(req);
    requireFreshMfa(req);
    const removed = await passkeys.remove(user.id, (req.params as { id: string }).id);
    if (!removed)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.passkey_not_found_2146b779f8"),
        404
      );
    req.log.warn({ userId: user.id }, "passkey removed");
    return { ok: true as const };
  });

  /** Begin enrollment. The secret is returned exactly once, here, and is never readable again. */
  app.post("/auth/mfa/enroll", { schema: { tags: ["auth"] } }, async (req) => {
    const user = currentUser(req);
    try {
      return await mfa.beginEnrollment(user.id, user.username);
    } catch (err) {
      // re-enrolling over a CONFIRMED factor would silently downgrade it
      throw new AppError(ErrorCode.VALIDATION_FAILED, (err as Error).message, 409);
    }
  });

  /** Confirm with a live code, proving the authenticator works before the account depends on it. */
  app.post(
    "/auth/mfa/confirm",
    { schema: { body: postAuthMfaConfirmBodySchema, tags: ["auth"] } },
    async (req) => {
      const user = currentUser(req);
      const result = await mfa.confirmEnrollment(user.id, (req.body as { code: string }).code);
      if (!result) {
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_verification_code_4ed23ad3f0"),
          400
        );
      }
      const token = currentSessionToken(req);
      if (!token || !(await markSessionMfaVerified(db, token))) {
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.active_session_is_no_longer_8bc5bd3de1"),
          401
        );
      }
      return { enabled: true as const, recoveryCodes: result.recoveryCodes };
    }
  );

  /** Re-prove a second factor for sensitive controls without replacing the current session. */
  app.post(
    "/auth/mfa/step-up",
    { schema: { body: postAuthMfaStepUpBodySchema, tags: ["auth"] } },
    async (req) => {
      const user = currentUser(req);
      if (!(await mfa.isRequired(user.id))) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.mfa_is_not_enabled_e335dbf9c4"),
          409
        );
      }
      const lockSeconds = await limiter.check(req.ip, "mfa-step-up");
      if (lockSeconds > 0) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: lockSeconds,
          }
        );
      }
      const challenge = await mfa.createChallenge(user.id, req.ip);
      const result = await mfa.verifySecondFactor(
        challenge.token,
        (req.body as { code: string }).code
      );
      if (!result.ok) {
        await limiter.recordFailure(req.ip, "mfa-step-up");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_verification_code_4ed23ad3f0"),
          401
        );
      }
      await limiter.recordSuccess(req.ip, "mfa-step-up");
      const token = currentSessionToken(req);
      const verifiedAt = token ? await markSessionMfaVerified(db, token) : null;
      if (!verifiedAt) {
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.active_session_is_no_longer_8bc5bd3de1"),
          401
        );
      }
      return assurance(verifiedAt, true);
    }
  );

  /**
   * Disabling a second factor requires BOTH the password and a live second factor: a hijacked session
   * alone must never be able to strip MFA off an account. Rate limited on the login limiter: each
   * request mints a FRESH challenge, so the per-challenge attempt counter never accumulates here and
   * only the limiter stands between a hijacked session plus a known password and an unthrottled
   * brute force of the six-digit code.
   */
  app.post(
    "/auth/mfa/disable",
    {
      schema: {
        body: postAuthMfaDisableBodySchema,
        tags: ["auth"],
      },
    },
    async (req) => {
      authorizeAction(req, "SECURITY_CONTROL");
      const sessionUser = currentUser(req);
      const policy = await mfaPolicy.get();
      if (mfaPolicy.applies(policy, req.sessionUser?.role ?? "user")) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.mfa_cannot_be_disabled_while_370b87a18b"),
          409,
          { reason: "MFA_ENFORCEMENT_ACTIVE", policy }
        );
      }
      const lockSeconds = await limiter.check(req.ip, "mfa-disable");
      if (lockSeconds > 0) {
        throw new AppError(
          ErrorCode.RATE_LIMITED,
          applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
          429,
          {
            retryAfterSeconds: lockSeconds,
          }
        );
      }
      const body = req.body as { password: string; code: string };
      const user = await findUserById(db, sessionUser.id);
      if (!user || !(await verifyPassword(user.password_hash, body.password))) {
        await limiter.recordFailure(req.ip, "mfa-disable");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_credentials_7ec371a97f"),
          401
        );
      }
      const challenge = await mfa.createChallenge(user.id, req.ip);
      const verified = await mfa.verifySecondFactor(challenge.token, body.code);
      if (!verified.ok) {
        await limiter.recordFailure(req.ip, "mfa-disable");
        throw new AppError(
          ErrorCode.INVALID_CREDENTIALS,
          applicationMessage("apiMessage.invalid_verification_code_4ed23ad3f0"),
          401
        );
      }
      await limiter.recordSuccess(req.ip, "mfa-disable");
      await mfa.disable(user.id);
      req.log.warn({ userId: user.id }, "MFA disabled");
      return { enabled: false as const };
    }
  );

  /** Regenerate recovery codes; the previous set is invalidated. Returned exactly once. */
  app.post(
    "/auth/mfa/recovery-codes",
    { schema: { body: postAuthMfaRecoveryCodesBodySchema, tags: ["auth"] } },
    async (req) => {
      const sessionUser = currentUser(req);
      requireFreshMfa(req);
      const user = await findUserById(db, sessionUser.id);
      const { password } = req.body as { password: string };
      await requirePasswordReproof(db, {
        ip: req.ip,
        actorId: sessionUser.id,
        passwordHash: user?.password_hash,
        password,
      });
      const codes = await mfa.regenerateRecoveryCodes(sessionUser.id);
      if (!codes)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.mfa_is_not_enabled_e335dbf9c4"),
          409
        );
      req.log.warn({ userId: sessionUser.id }, "MFA recovery codes regenerated");
      return { recoveryCodes: codes };
    }
  );
}
