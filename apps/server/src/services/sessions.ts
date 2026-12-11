import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { SessionUser } from "@mediarr/contracts";

export const SESSION_COOKIE = "mediarr_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, fixed expiry
export const MFA_STEP_UP_TTL_MS = 15 * 60 * 1_000;
/** MA100: "Stay signed in" moves the expiry forward, but never past this bound after sign-in. */
export const SESSION_MAX_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

/** Raw tokens are opaque 256-bit values; only their SHA-256 is stored. */
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface CreatedSession {
  token: string;
  expiresAt: string;
}

export async function createSession(
  db: Db,
  userId: string,
  meta: { ip?: string; userAgent?: string; mfaVerifiedAt?: string | null }
): Promise<CreatedSession> {
  const token = randomBytes(32).toString("base64url");
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db
    .insertInto("sessions")
    .values({
      token_hash: hashToken(token),
      user_id: userId,
      created_at: now,
      expires_at: expiresAt,
      last_seen_at: now,
      mfa_verified_at: meta.mfaVerifiedAt ?? null,
      ip: meta.ip ?? null,
      user_agent: meta.userAgent ?? null,
    })
    .execute();
  return { token, expiresAt };
}

export interface ValidSession {
  user: SessionUser;
  expiresAt: string;
  mfaRequired: boolean;
  mfaVerifiedAt: string | null;
}

export async function validateSession(db: Db, token: string): Promise<ValidSession | null> {
  if (!token) return null;
  const row = await db
    .selectFrom("sessions")
    .innerJoin("users", "users.id", "sessions.user_id")
    .leftJoin("user_mfa", "user_mfa.user_id", "sessions.user_id")
    .select([
      "sessions.token_hash",
      "sessions.expires_at",
      "sessions.last_seen_at",
      "sessions.mfa_verified_at",
      "users.id as user_id",
      "users.username",
      "users.role",
      "users.disabled_at",
      "user_mfa.confirmed_at as mfa_confirmed_at",
    ])
    .where("sessions.token_hash", "=", hashToken(token))
    .executeTakeFirst();

  if (!row) return null;
  if (row.disabled_at) return null;
  if (row.expires_at <= nowIso()) {
    await db.deleteFrom("sessions").where("token_hash", "=", row.token_hash).execute();
    return null;
  }
  // Sliding activity marker (not expiry extension), throttled to once per minute per session so
  // routine API traffic does not turn every read into a write.
  const now = nowIso();
  if (new Date(now).getTime() - new Date(row.last_seen_at).getTime() > 60_000) {
    await db
      .updateTable("sessions")
      .set({ last_seen_at: now })
      .where("token_hash", "=", row.token_hash)
      .execute();
  }

  // Read on every request, so granting or revoking a permission applies without a new login.
  const permissions = (
    await db
      .selectFrom("user_permissions")
      .select("permission")
      .where("user_id", "=", row.user_id)
      .execute()
  )
    .map((entry) => entry.permission)
    .filter((permission): permission is "adult" => permission === "adult");
  return {
    user: {
      id: row.user_id,
      username: row.username,
      role: row.role,
      ...(permissions.length ? { permissions } : {}),
    },
    expiresAt: row.expires_at,
    mfaRequired: row.mfa_confirmed_at !== null,
    mfaVerifiedAt: row.mfa_verified_at,
  };
}

export async function markSessionMfaVerified(db: Db, token: string): Promise<string | null> {
  if (!token) return null;
  const verifiedAt = nowIso();
  const result = await db
    .updateTable("sessions")
    .set({ mfa_verified_at: verifiedAt })
    .where("token_hash", "=", hashToken(token))
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) === 1 ? verifiedAt : null;
}

export async function clearSessionMfaAssurance(db: Db, userId: string): Promise<void> {
  await db
    .updateTable("sessions")
    .set({ mfa_verified_at: null })
    .where("user_id", "=", userId)
    .execute();
}

export async function revokeSession(db: Db, token: string): Promise<void> {
  await db.deleteFrom("sessions").where("token_hash", "=", hashToken(token)).execute();
}

export async function deleteExpiredSessions(db: Db): Promise<number> {
  const result = await db
    .deleteFrom("sessions")
    .where("expires_at", "<=", nowIso())
    .executeTakeFirst();
  return Number(result.numDeletedRows ?? 0);
}

export { randomUUID as newId };

/**
 * §12 — the sessions a user currently holds. The raw token is never stored, so a session is
 * identified to the UI by a short prefix of its hash: enough to tell two rows apart and to revoke
 * one, and useless as a credential.
 */
export interface SessionSummary {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  mfaVerifiedAt: string | null;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

export async function listSessions(
  db: Db,
  userId: string,
  currentToken: string | null
): Promise<SessionSummary[]> {
  const currentHash = currentToken ? hashToken(currentToken) : null;
  const rows = await db
    .selectFrom("sessions")
    .selectAll()
    .where("user_id", "=", userId)
    .orderBy("last_seen_at", "desc")
    .execute();
  return rows.map((r) => ({
    id: r.token_hash.slice(0, 16),
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    expiresAt: r.expires_at,
    mfaVerifiedAt: r.mfa_verified_at,
    ip: r.ip,
    userAgent: r.user_agent,
    current: currentHash !== null && r.token_hash === currentHash,
  }));
}

/**
 * Revoke one session of one user by its public id (hash prefix). Scoped to the owning user so a
 * guessed prefix cannot end somebody else's session. Returns whether anything was revoked.
 */
export async function revokeSessionById(db: Db, userId: string, id: string): Promise<boolean> {
  const rows = await db
    .selectFrom("sessions")
    .select(["token_hash"])
    .where("user_id", "=", userId)
    .execute();
  const match = rows.find((r) => r.token_hash.slice(0, 16) === id);
  if (!match) return false;
  await db.deleteFrom("sessions").where("token_hash", "=", match.token_hash).execute();
  return true;
}

/**
 * Revoke every session a user holds, optionally keeping the one making the request. Used when a
 * password changes, when MFA is reset, and by "sign out everywhere".
 */
export async function revokeAllSessions(
  db: Db,
  userId: string,
  keepToken?: string | null
): Promise<number> {
  let q = db.deleteFrom("sessions").where("user_id", "=", userId);
  if (keepToken) q = q.where("token_hash", "!=", hashToken(keepToken));
  const result = await q.executeTakeFirst();
  return Number(result.numDeletedRows ?? 0);
}

/**
 * MA100: extend the caller's own session by the normal term, capped at SESSION_MAX_LIFETIME_MS after
 * it was created. Returns the (possibly unchanged) expiry and whether it can still move, or null when
 * the session no longer exists or has expired.
 */
export async function extendSession(
  db: Db,
  token: string,
  now: number = Date.now()
): Promise<{ expiresAt: string; extendable: boolean } | null> {
  if (!token) return null;
  const row = await db
    .selectFrom("sessions")
    .select(["token_hash", "created_at", "expires_at"])
    .where("token_hash", "=", hashToken(token))
    .executeTakeFirst();
  if (!row || Date.parse(row.expires_at) <= now) return null;
  const cap = Date.parse(row.created_at) + SESSION_MAX_LIFETIME_MS;
  const target = Math.min(now + SESSION_TTL_MS, cap);
  let expiresAt = row.expires_at;
  if (target > Date.parse(row.expires_at)) {
    expiresAt = new Date(target).toISOString();
    await db
      .updateTable("sessions")
      .set({ expires_at: expiresAt })
      .where("token_hash", "=", row.token_hash)
      .execute();
  }
  return { expiresAt, extendable: Date.parse(expiresAt) < cap };
}
