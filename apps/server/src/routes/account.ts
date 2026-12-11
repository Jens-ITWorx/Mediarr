import type { SecretBox } from "@mediarr/config";
import { readMediaTypes } from "./accountPreferences.js";
import {
  AppError,
  ErrorCode,
  passwordSchema,
  userRoleSchema,
  usernameSchema,
  type UserRole,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  passwordBody,
  postAdminUsersBodySchema,
  putAdminUsersByIdAdultAccessBodySchema,
  postAdminUsersByIdMfaResetBodySchema,
  putAdminUsersByIdDisabledBodySchema,
  deleteAccountSessionsByIdParamsSchema,
} from "@mediarr/contracts/requests/account";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { WAVE1_ROUTE_AUTHORIZATION, authorizeAction, requireAdmin } from "../plugins/auth.js";
import { MfaService } from "../services/mfa.js";
import { hashPassword } from "../services/passwords.js";
import { requirePasswordReproof } from "../services/passwordReproof.js";
import {
  SESSION_COOKIE,
  listSessions,
  revokeAllSessions,
  revokeSessionById,
} from "../services/sessions.js";
import { revokeTokensBeyondRole } from "../services/tokens.js";
import { createUser, findUserById } from "../services/users.js";
/**
 * Account security (§9–§12).
 *
 * Three properties shape this surface:
 *  - **A password change is a security event, not a settings edit.** It requires the current
 *    password and, by default, ends every OTHER session — because the usual reason to change a
 *    password is that someone else may know it.
 *  - **Sessions are visible and individually revocable.** A user who cannot see where they are
 *    signed in cannot notice that they are signed in somewhere they should not be.
 *  - **An admin can restore access but never silently weaken it.** Admin MFA reset destroys the
 *    secret, every recovery code and every pending challenge, is recorded, and defaults to revoking
 *    the target's sessions — so it cannot be used to quietly ride an existing session.
 */

function currentUser(req: FastifyRequest): { id: string; username: string; role: string } {
  if (!req.sessionUser)
    throw new AppError(
      ErrorCode.UNAUTHENTICATED,
      applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
      401
    );
  return req.sessionUser as { id: string; username: string; role: string };
}

/** The raw session token of THIS request, so "current" can be marked and kept. */
function currentToken(req: FastifyRequest): string | null {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return null;
  const unsigned = req.unsignCookie(raw);
  return unsigned.valid && unsigned.value ? unsigned.value : null;
}

export function registerAccountRoutes(
  app: FastifyInstance,
  db: Db,
  options: { secretBox?: SecretBox | undefined } = {}
): void {
  const mfa = new MfaService(db, options.secretBox);

  // ---- the signed-in user's own account -----------------------------------

  app.get("/account/security", { schema: { tags: ["account"] } }, async (req) => {
    const user = currentUser(req);
    const row = await findUserById(db, user.id);
    if (!row)
      throw new AppError(
        ErrorCode.UNAUTHENTICATED,
        applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
        401
      );
    return {
      username: row.username,
      role: row.role,
      createdAt: row.created_at,
      mfa: await mfa.status(user.id),
      sessions: await listSessions(db, user.id, currentToken(req)),
    };
  });

  app.post(
    "/account/password",
    { schema: { body: passwordBody, tags: ["account"] } },
    async (req) => {
      const user = currentUser(req);
      const body = req.body as z.infer<typeof passwordBody>;
      const row = await findUserById(db, user.id);
      if (!row)
        throw new AppError(
          ErrorCode.UNAUTHENTICATED,
          applicationMessage("apiMessage.no_active_session_1f9dae2d58"),
          401
        );
      // Proving the CURRENT password is what stops a hijacked session from locking the owner out.
      await requirePasswordReproof(
        db,
        {
          ip: req.ip,
          actorId: user.id,
          passwordHash: row.password_hash,
          password: body.currentPassword,
        },
        applicationMessage("apiMessage.current_password_is_incorrect_6958aed8d4")
      );
      if (body.newPassword === body.currentPassword) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.the_new_password_must_differ_897af66c48"),
          400
        );
      }
      await db
        .updateTable("users")
        .set({ password_hash: await hashPassword(body.newPassword), updated_at: nowIso() })
        .where("id", "=", user.id)
        .execute();
      const revoked = body.revokeOtherSessions
        ? await revokeAllSessions(db, user.id, currentToken(req))
        : 0;
      req.log.warn({ userId: user.id, revoked }, "password changed");
      return { ok: true as const, sessionsRevoked: revoked };
    }
  );

  app.get("/account/sessions", { schema: { tags: ["account"] } }, async (req) => {
    const user = currentUser(req);
    return { sessions: await listSessions(db, user.id, currentToken(req)) };
  });

  app.delete(
    "/account/sessions/:id",
    { schema: { params: deleteAccountSessionsByIdParamsSchema, tags: ["account"] } },
    async (req) => {
      const user = currentUser(req);
      const { id } = req.params as { id: string };
      // Scoped to the caller's own sessions: a guessed id cannot end someone else's.
      const revoked = await revokeSessionById(db, user.id, id);
      if (!revoked)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.session_not_found_2c17579207"),
          404
        );
      return { ok: true as const };
    }
  );

  app.post("/account/sessions/revoke-others", { schema: { tags: ["account"] } }, async (req) => {
    const user = currentUser(req);
    const revoked = await revokeAllSessions(db, user.id, currentToken(req));
    return { ok: true as const, sessionsRevoked: revoked };
  });

  // ---- admin view of everyone else ----------------------------------------

  /**
   * §10 — who actually has a second factor. Without this an operator cannot answer "is this
   * deployment protected?" without asking every user. It reports STATE only: no secret, no recovery
   * code and no password material is exposed by design.
   */
  app.get("/admin/users", { schema: { tags: ["account"] } }, async (req) => {
    requireAdmin(req);
    const users = await db
      .selectFrom("users")
      .select(["id", "username", "role", "created_at", "disabled_at"])
      .orderBy("username")
      .execute();
    const adultAccess = new Set(
      (
        await db
          .selectFrom("user_permissions")
          .select("user_id")
          .where("permission", "=", "adult")
          .execute()
      ).map((row) => row.user_id)
    );
    const out = [];
    for (const u of users) {
      const status = await mfa.status(u.id);
      const sessions = await db
        .selectFrom("sessions")
        .select(["last_seen_at"])
        .where("user_id", "=", u.id)
        .execute();
      out.push({
        id: u.id,
        username: u.username,
        role: u.role,
        createdAt: u.created_at,
        disabled: u.disabled_at !== null,
        adultAccess: adultAccess.has(u.id),
        // SN097: the media types the account sees (null = all)
        mediaTypes: await readMediaTypes(db, u.id).catch(() => null),
        mfa: {
          enrolled: status.enrolled,
          confirmed: status.confirmed,
          recoveryCodesRemaining: status.recoveryCodesRemaining,
        },
        activeSessions: sessions.length,
        lastSeenAt:
          sessions
            .map((s) => s.last_seen_at)
            .sort()
            .at(-1) ?? null,
      });
    }
    return {
      users: out,
      /** the number that actually matters when judging the deployment's exposure */
      withoutMfa: out.filter((u) => !u.mfa.confirmed && !u.disabled).length,
    };
  });

  /**
   * §11 — the controlled admin reset: the answer to "my phone is gone". It is a RESET, not a
   * bypass — it destroys the secret, every recovery code and every pending challenge, so the user
   * must enroll again from scratch. Revoking the target's sessions defaults ON: whoever held that
   * account's second factor may also be holding a live session.
   */
  app.post(
    "/admin/users/:id/mfa/reset",
    {
      schema: {
        params: deleteAccountSessionsByIdParamsSchema,
        body: postAdminUsersByIdMfaResetBodySchema,
        tags: ["account"],
      },
    },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.adminMfaActions);
      const actor = currentUser(req);
      const body = req.body as {
        adminPassword: string;
        reason: string;
        revokeSessions: boolean;
      };
      const actorRow = await findUserById(db, actor.id);
      await requirePasswordReproof(
        db,
        {
          ip: req.ip,
          actorId: actor.id,
          passwordHash: actorRow?.password_hash,
          password: body.adminPassword,
        },
        applicationMessage("apiMessage.admin_password_is_incorrect_a597759c1a")
      );
      const { id } = req.params as { id: string };
      const target = await findUserById(db, id);
      if (!target)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.user_not_found_036932891f"),
          404
        );

      const before = await mfa.status(id);
      await mfa.disable(id);
      const revoked = body.revokeSessions ? await revokeAllSessions(db, id, null) : 0;
      // An MFA reset that leaves no trace is indistinguishable from an attack.
      req.log.warn(
        {
          actorId: actor.id,
          targetId: id,
          targetUsername: target.username,
          reason: body.reason,
          hadConfirmedMfa: before.confirmed,
          sessionsRevoked: revoked,
        },
        "admin reset MFA"
      );
      return {
        ok: true as const,
        hadConfirmedMfa: before.confirmed,
        sessionsRevoked: revoked,
        note: "The user must enroll a new authenticator; the previous secret and every recovery code are destroyed.",
      };
    }
  );

  /** §12 — an admin can end another account's sessions without touching its credentials. */
  app.post(
    "/admin/users/:id/sessions/revoke",
    { schema: { params: deleteAccountSessionsByIdParamsSchema, tags: ["account"] } },
    async (req) => {
      authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.adminMfaActions);
      const { id } = req.params as { id: string };
      const target = await findUserById(db, id);
      if (!target)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.user_not_found_036932891f"),
          404
        );
      const revoked = await revokeAllSessions(db, id, null);
      req.log.warn(
        { actorId: currentUser(req).id, targetId: id, revoked },
        "admin revoked sessions"
      );
      return { ok: true as const, sessionsRevoked: revoked };
    }
  );

  // ---- account management (TODO 322) ------------------------------------------------------
  // Roles: admin (everything), operator (search, acquire, job control), user (viewer, read-only).
  // Every change re-proves the acting admin's password and needs recent MFA (SECURITY_CONTROL);
  // the last active admin can be neither demoted nor disabled.
  const reproveAdmin = async (req: FastifyRequest, password: string) => {
    authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.adminMfaActions);
    const actor = currentUser(req);
    const actorRow = await findUserById(db, actor.id);
    await requirePasswordReproof(
      db,
      {
        ip: req.ip,
        actorId: actor.id,
        passwordHash: actorRow?.password_hash,
        password,
      },
      applicationMessage("apiMessage.admin_password_is_incorrect_a597759c1a")
    );
    return actor;
  };
  /**
   * Apply one account change unless it would leave no active admin. The admin rows are locked
   * (PostgreSQL) and the count and update share one transaction, so two admins demoting or
   * disabling each other at the same moment cannot both succeed.
   */
  const changeAccount = async (
    id: string,
    set: { role?: UserRole; disabled_at?: string | null },
    removesAdmin: (target: { role: UserRole; disabled_at: string | null }) => boolean,
    refusal: string
  ) =>
    db.transaction().execute(async (trx) => {
      let admins = trx
        .selectFrom("users")
        .select("id")
        .where("role", "=", "admin")
        .where("disabled_at", "is", null);
      if (isPostgresDb(trx)) admins = admins.forUpdate();
      const activeAdmins = (await admins.execute()).map((row) => row.id);
      const target = await trx
        .selectFrom("users")
        .select(["role", "disabled_at"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!target)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.user_not_found_036932891f"),
          404
        );
      if (removesAdmin(target) && activeAdmins.filter((admin) => admin !== id).length === 0)
        throw new AppError(ErrorCode.CONFLICT, refusal, 409);
      await trx
        .updateTable("users")
        .set({ ...set, updated_at: nowIso() })
        .where("id", "=", id)
        .execute();
      // D7: a token never outlives its owner's authority — revoke, in the same transaction as
      // the role change, every token carrying a scope the new role may not issue.
      const tokensRevoked =
        set.role !== undefined && set.role !== target.role
          ? await revokeTokensBeyondRole(trx, id, set.role)
          : 0;
      return { ...target, tokensRevoked };
    });

  app.post(
    "/admin/users",
    {
      schema: {
        body: z.object({
          username: usernameSchema,
          password: passwordSchema,
          role: userRoleSchema,
          adminPassword: postAdminUsersBodySchema,
        }),
        tags: ["account"],
      },
    },
    async (req, reply) => {
      const body = req.body as {
        username: string;
        password: string;
        role: UserRole;
        adminPassword: string;
      };
      const actor = await reproveAdmin(req, body.adminPassword);
      const taken = await db
        .selectFrom("users")
        .select("id")
        .where("username", "=", body.username.toLowerCase())
        .executeTakeFirst();
      if (taken)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.that_username_is_taken_d44fe75475"),
          409
        );
      const user = await createUser(db, {
        username: body.username,
        password: body.password,
        role: body.role,
      });
      req.log.warn({ actorId: actor.id, targetId: user.id, role: user.role }, "admin created user");
      reply.code(201);
      return { id: user.id, username: user.username, role: user.role };
    }
  );

  app.put(
    "/admin/users/:id/role",
    {
      schema: {
        params: deleteAccountSessionsByIdParamsSchema,
        body: z.object({ role: userRoleSchema, adminPassword: postAdminUsersBodySchema }),
        tags: ["account"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const body = req.body as { role: UserRole; adminPassword: string };
      const actor = await reproveAdmin(req, body.adminPassword);
      const target = await changeAccount(
        id,
        { role: body.role },
        (current) => current.role === "admin" && !current.disabled_at && body.role !== "admin",
        "the last active admin cannot be demoted"
      );
      // a role change takes effect at once: the target signs in again under the new role
      const revoked = target.role !== body.role ? await revokeAllSessions(db, id, null) : 0;
      req.log.warn(
        {
          actorId: actor.id,
          targetId: id,
          from: target.role,
          to: body.role,
          revoked,
          tokensRevoked: target.tokensRevoked,
        },
        "admin changed user role"
      );
      return { id, role: body.role, sessionsRevoked: revoked, tokensRevoked: target.tokensRevoked };
    }
  );

  /**
   * Adult content access (TODO 259) is an explicit, audited per-user permission; the admin role
   * never implies it. Granting or revoking reverifies the admin password and applies on the
   * target's next request (sessions read permissions on every request).
   */
  app.put(
    "/admin/users/:id/adult-access",
    {
      schema: {
        params: deleteAccountSessionsByIdParamsSchema,
        body: putAdminUsersByIdAdultAccessBodySchema,
        tags: ["account"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const body = req.body as { granted: boolean; adminPassword: string };
      const actor = await reproveAdmin(req, body.adminPassword);
      const target = await findUserById(db, id);
      if (!target)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.user_not_found_036932891f"),
          404
        );
      if (body.granted)
        await db
          .insertInto("user_permissions")
          .values({ user_id: id, permission: "adult", granted_by: actor.id, granted_at: nowIso() })
          .onConflict((conflict) => conflict.columns(["user_id", "permission"]).doNothing())
          .execute();
      else
        await db
          .deleteFrom("user_permissions")
          .where("user_id", "=", id)
          .where("permission", "=", "adult")
          .execute();
      req.log.warn(
        { actorId: actor.id, targetId: id, granted: body.granted },
        "admin changed adult content access"
      );
      return { id, adultAccess: body.granted };
    }
  );

  app.put(
    "/admin/users/:id/disabled",
    {
      schema: {
        params: deleteAccountSessionsByIdParamsSchema,
        body: putAdminUsersByIdDisabledBodySchema,
        tags: ["account"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const body = req.body as { disabled: boolean; adminPassword: string };
      const actor = await reproveAdmin(req, body.adminPassword);
      await changeAccount(
        id,
        { disabled_at: body.disabled ? nowIso() : null },
        (current) => body.disabled && current.role === "admin" && !current.disabled_at,
        "the last active admin cannot be disabled"
      );
      const revoked = body.disabled ? await revokeAllSessions(db, id, null) : 0;
      req.log.warn(
        { actorId: actor.id, targetId: id, disabled: body.disabled, revoked },
        "admin changed user access"
      );
      return { id, disabled: body.disabled, sessionsRevoked: revoked };
    }
  );
}
