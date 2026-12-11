import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, ErrorCode, ROLE_ACTION_MATRIX, type SessionUser, type UserRole } from "@mediarr/contracts";
import { runAsActor, type Db } from "@mediarr/database";
import { MFA_STEP_UP_TTL_MS, SESSION_COOKIE, validateSession } from "../services/sessions.js";
import { MfaPolicyService, type MfaPolicy } from "../services/mfaPolicy.js";
import { MfaRemotePolicyService, remoteMfaBlocks } from "../services/mfaRemotePolicy.js";

declare module "fastify" {
  interface FastifyRequest {
    sessionUser: SessionUser | null;
    sessionExpiresAt: string | null;
    sessionMfaRequired: boolean;
    sessionMfaVerifiedAt: string | null;
    mfaEnrollmentRequired: boolean;
    mfaPolicy: MfaPolicy;
    /** ST096: a session existed but was set aside by the outside-LAN second-factor rule */
    remoteMfaBlocked: boolean;
  }
}

/**
 * Exposure model (deliberate — donor's 10 implicit unauthenticated paths are NOT inherited):
 * - `/api/v1/system/health` — unauthenticated: container healthchecks need it; returns check
 *   names/status only, no configuration or version detail.
 * - `/api/v1/auth/login|setup|setup-status` — unauthenticated by necessity.
 * - `/api/v1/auth/mfa/verify` — unauthenticated BY DESIGN: it is the second half of login, reached
 *   after a correct password but before any session exists. It is not a free pass: it requires a
 *   server-issued, single-use, short-lived challenge token that burns after a few wrong codes, and
 *   it is rate limited on the same limiter as password login.
 * - password-first passkey verification follows the same challenge boundary.
 * - OIDC status/login/callback/MFA bridge are pre-session protocol controls protected by PKCE,
 *   nonce, single-use state and (for the MFA bridge) a signed HttpOnly same-site cookie.
 * - Everything else under /api/v1 requires a valid session.
 * Future surfaces (feed tokens, webhook secrets, compat-API tokens) get their own explicit
 * mechanisms — never a master key in a query string.
 */
const UNAUTHENTICATED_PATHS = new Set([
  "/api/v1/system/health",
  "/api/v1/auth/login",
  "/api/v1/auth/setup",
  "/api/v1/auth/setup-status",
  // Bootstrap trust and empty-install proof; never ordinary unauthenticated restore.
  "/api/v1/auth/restore/list",
  "/api/v1/auth/restore/preview",
  "/api/v1/auth/restore/stage",
  // the second factor step of login — gated by a single-use challenge, not by a session
  "/api/v1/auth/mfa/verify",
  "/api/v1/auth/mfa/passkey/options",
  "/api/v1/auth/mfa/passkey/verify",
  // OIDC ceremony endpoints that necessarily run before a Mediarr session exists.
  "/api/v1/auth/oidc/status",
  "/api/v1/auth/oidc/login",
  "/api/v1/auth/oidc/callback",
  "/api/v1/auth/oidc/mfa",
]);

const MFA_ENROLLMENT_PATHS = new Set([
  "/api/v1/auth/session",
  "/api/v1/auth/logout",
  "/api/v1/auth/mfa",
  "/api/v1/auth/mfa/enroll",
  "/api/v1/auth/mfa/confirm",
  "/api/v1/auth/mfa-policy",
  // Linking SSO does not satisfy an enrollment policy; the resulting session remains enrollment-only.
  "/api/v1/auth/oidc/link",
  "/api/v1/account/security",
  "/api/v1/account/password",
  "/api/v1/account/sessions",
  "/api/v1/account/sessions/revoke-others",
]);

/**
 * Mediarr currently has exactly two durable roles. This is intentionally a small action policy, not
 * an invented enterprise-RBAC layer: normal users may inspect/search; effects and control-plane
 * changes remain admin-only until durable per-job ownership or a real operator role exists.
 */
export type AuthorizationAction =
  "READ_SEARCH" | "ACQUIRE_MUTATE" | "JOB_CONTROL" | "ADMIN_CONFIGURATION" | "SECURITY_CONTROL";

// The matrix lives in contracts so the web can show exactly what is enforced here (SN102).
export const AUTHORIZED_ROLES = ROLE_ACTION_MATRIX satisfies Record<AuthorizationAction, readonly UserRole[]>;

/** Explicit Wave-1 surface → action matrix. Routes use these values through authorizeAction. */
export const WAVE1_ROUTE_AUTHORIZATION = {
  interactiveSearch: { read: "READ_SEARCH", acquire: "ACQUIRE_MUTATE" },
  jobs: { read: "READ_SEARCH", cancel: "JOB_CONTROL" },
  collections: { read: "READ_SEARCH", acquire: "ACQUIRE_MUTATE" },
  downloadClientControls: "ADMIN_CONFIGURATION",
  workbench: "ADMIN_CONFIGURATION",
  recoveryAndQuarantine: "ADMIN_CONFIGURATION",
  importLists: "ADMIN_CONFIGURATION",
  notificationRules: "ADMIN_CONFIGURATION",
  desiredState: "ADMIN_CONFIGURATION",
  updateChecks: "ADMIN_CONFIGURATION",
  adminMfaActions: "SECURITY_CONTROL",
} as const satisfies Record<
  string,
  AuthorizationAction | Readonly<Record<string, AuthorizationAction>>
>;

export function isRoleAuthorized(role: UserRole, action: AuthorizationAction): boolean {
  return (AUTHORIZED_ROLES[action] as readonly UserRole[]).includes(role);
}

export function registerAuth(app: FastifyInstance, db: Db): void {
  app.decorateRequest("sessionUser", null);
  app.decorateRequest("sessionExpiresAt", null);
  app.decorateRequest("sessionMfaRequired", false);
  app.decorateRequest("sessionMfaVerifiedAt", null);
  app.decorateRequest("mfaEnrollmentRequired", false);
  app.decorateRequest("mfaPolicy", "optional");
  app.decorateRequest("remoteMfaBlocked", false);
  const mfaPolicy = new MfaPolicyService(db);
  const remotePolicy = new MfaRemotePolicyService(db);

  app.addHook("onRequest", async (req) => {
    if (!req.url.startsWith("/api/")) return; // static assets — no session needed

    const routePath = req.url.split("?")[0] ?? req.url;

    // CSRF: for unsafe methods, a present Origin header must match this host. Session cookies
    // are SameSite=Lax; this check covers the remaining cross-origin POST vector.
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        // An opaque origin ("null" — sandboxed iframe, file://, data:, some cross-origin redirects)
        // is not this host and must be rejected for a mutation, not waved through. The Mediarr SPA
        // is served same-origin and always sends a real Origin. SameSite=Lax remains the primary
        // CSRF defense; this is the secondary layer and it should not carry a null-origin hole.
        if (origin === "null") {
          throw new AppError(ErrorCode.CSRF_REJECTED, applicationMessage("apiMessage.opaque_origin_request_rejected_7fad99d502"), 403);
        }
        let originHost: string;
        try {
          originHost = new URL(origin).host;
        } catch {
          throw new AppError(ErrorCode.CSRF_REJECTED, applicationMessage("apiMessage.malformed_origin_header_969a64aa3d"), 403);
        }
        if (originHost !== req.headers.host) {
          throw new AppError(ErrorCode.CSRF_REJECTED, applicationMessage("apiMessage.cross_origin_request_rejected_ac962954a6"), 403);
        }
      }
    }

    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const unsigned = req.unsignCookie(token);
      if (unsigned.valid && unsigned.value) {
        const session = await validateSession(db, unsigned.value);
        // ST096: from outside the LAN a session without a passed second factor counts as signed out
        if (session && remoteMfaBlocks(await remotePolicy.getCached(), req.ip, session.mfaRequired)) {
          req.remoteMfaBlocked = true;
        } else if (session) {
          req.sessionUser = session.user;
          req.sessionExpiresAt = session.expiresAt;
          req.sessionMfaRequired = session.mfaRequired;
          req.sessionMfaVerifiedAt = session.mfaVerifiedAt;
        }
      }
    }

    if (UNAUTHENTICATED_PATHS.has(routePath) || req.method === "POST" && /^\/api\/v1\/telegram\/download-actions\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/callback$/i.test(routePath)) return;
    if (!req.sessionUser) {
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.authentication_required_0fcfb12dfa"),
        401,
        req.remoteMfaBlocked ? { reason: "MFA_REQUIRED_OUTSIDE_LAN" } : undefined
      );
    }
    const policy = await mfaPolicy.getCached();
    req.mfaPolicy = policy;
    req.mfaEnrollmentRequired =
      mfaPolicy.applies(policy, req.sessionUser.role) && !req.sessionMfaRequired;
    if (
      req.mfaEnrollmentRequired &&
      !(
        MFA_ENROLLMENT_PATHS.has(routePath) &&
        !(routePath === "/api/v1/auth/mfa-policy" && req.method !== "GET")
      )
    ) {
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.multi_factor_enrollment_is_required_5f3fa19e26"), 403, {
        reason: "MFA_ENROLLMENT_REQUIRED",
        policy,
      });
    }
  });
}

/**
 * SN098: everything a signed-in request does runs in that person's actor context, so the jobs and
 * grabs it creates record who did it. Callback style so the route handler runs inside the context.
 */
export function registerActorContext(app: FastifyInstance): void {
  app.addHook("preHandler", (req, _reply, done) => {
    const userId = req.sessionUser?.id ?? null;
    if (!userId) return done();
    runAsActor(userId, () => done());
  });
}

export function requireAdmin(req: FastifyRequest): SessionUser {
  return authorizeAction(req, "ADMIN_CONFIGURATION");
}

export function authorizeAction(req: FastifyRequest, action: AuthorizationAction): SessionUser {
  const user = req.sessionUser;
  if (!user) throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.authentication_required_0fcfb12dfa"), 401);
  if (!isRoleAuthorized(user.role, action)) {
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.admin_access_required_812fc83710"), 403, { action });
  }
  if (action === "SECURITY_CONTROL") requireFreshMfa(req);
  return user;
}

/** Caller-owned credential controls need fresh MFA but are not admin-only configuration. */
export function requireFreshMfa(req: FastifyRequest): SessionUser {
  const user = req.sessionUser;
  if (!user) throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.authentication_required_0fcfb12dfa"), 401);
  if (!req.sessionMfaRequired) return user;
  const verifiedAt = req.sessionMfaVerifiedAt
    ? new Date(req.sessionMfaVerifiedAt).getTime()
    : Number.NaN;
  const age = Date.now() - verifiedAt;
  // This value is written by this server, not supplied by an external clock. Any future timestamp
  // is therefore corrupt or forged assurance and must fail closed without a skew allowance.
  if (!Number.isFinite(verifiedAt) || age < 0 || age > MFA_STEP_UP_TTL_MS) {
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.recent_mfa_verification_required_683c539599"), 403, {
      action: "SECURITY_CONTROL",
      reason: "MFA_STEP_UP_REQUIRED",
    });
  }
  return user;
}
