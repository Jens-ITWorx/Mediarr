import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { ApiTokensTable, Db, Selectable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { UserRole } from "@mediarr/contracts";
import { isRoleAuthorized, type AuthorizationAction } from "../plugins/auth.js";

/**
 * Scoped API tokens — the only non-session credential class. Every token carries explicit
 * scopes (never an all-powerful default), only the sha256 lands in the database, and the raw
 * value is shown exactly once at issuance. Consumers: calendar feeds, compat personas
 * (Seerr), Prometheus metrics scraping, webhook ingestion.
 */

export type TokenScope =
  | "calendar-feed"
  | "compat:radarr"
  | "compat:radarr-4k"
  | "compat:radarr-library"
  | "compat:sonarr"
  | "compat:sonarr-4k"
  | "compat:sonarr-library"
  | "compat:lidarr"
  | "metrics"
  | "webhook-ingest"
  | "release-push"
  /** FE101 (owner decision 2026-11-11): pause or resume all downloads through a webhook, nothing else */
  | "action:downloads-pause";

/**
 * The authorization action a role needs to issue a scope — and, because a token never outlives
 * its owner's authority (D7), to keep using one. Every issuance route (`POST /tokens`,
 * `POST /calendar/feed-token`) is SECURITY_CONTROL today.
 */
export const TOKEN_SCOPE_ISSUE_ACTION: Readonly<Record<TokenScope, AuthorizationAction>> = {
  "calendar-feed": "SECURITY_CONTROL",
  "compat:radarr": "SECURITY_CONTROL",
  "compat:radarr-4k": "SECURITY_CONTROL",
  "compat:radarr-library": "SECURITY_CONTROL",
  "compat:sonarr": "SECURITY_CONTROL",
  "compat:sonarr-4k": "SECURITY_CONTROL",
  "compat:sonarr-library": "SECURITY_CONTROL",
  "compat:lidarr": "SECURITY_CONTROL",
  metrics: "SECURITY_CONTROL",
  "webhook-ingest": "SECURITY_CONTROL",
  "release-push": "SECURITY_CONTROL",
  "action:downloads-pause": "SECURITY_CONTROL",
};

/** True when `role` may issue (and keep using) `scope`; an unknown scope fails closed. */
export function roleMayIssueScope(role: UserRole, scope: string): boolean {
  const action = Object.prototype.hasOwnProperty.call(TOKEN_SCOPE_ISSUE_ACTION, scope)
    ? TOKEN_SCOPE_ISSUE_ACTION[scope as TokenScope]
    : undefined;
  return action !== undefined && isRoleAuthorized(role, action);
}

export const DEFAULT_TOKEN_LIFETIME_DAYS = 90;
export const MAX_TOKEN_LIFETIME_DAYS = 365;

export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function parseScopes(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((scope) => typeof scope === "string")
      ? parsed
      : [];
  } catch {
    return [];
  }
}

function isExpired(expiresAt: string | null, now = Date.now()): boolean {
  const timestamp = expiresAt === null ? Number.NaN : new Date(expiresAt).getTime();
  return !Number.isFinite(timestamp) || timestamp <= now;
}

export async function issueToken(
  db: Db,
  input: { userId: string; name: string; scopes: TokenScope[]; expiresInDays?: number }
): Promise<{ id: string; raw: string; expiresAt: string }> {
  const raw = randomBytes(24).toString("base64url");
  const id = randomUUID();
  const expiresInDays = input.expiresInDays ?? DEFAULT_TOKEN_LIFETIME_DAYS;
  if (
    !Number.isInteger(expiresInDays) ||
    expiresInDays < 1 ||
    expiresInDays > MAX_TOKEN_LIFETIME_DAYS
  ) {
    throw new RangeError(
      `expiresInDays must be an integer from 1 through ${MAX_TOKEN_LIFETIME_DAYS}`
    );
  }
  const createdAt = nowIso();
  const expiresAt = new Date(
    new Date(createdAt).getTime() + expiresInDays * 24 * 60 * 60 * 1_000
  ).toISOString();
  await db
    .insertInto("api_tokens")
    .values({
      id,
      user_id: input.userId,
      name: input.name,
      token_hash: hashToken(raw),
      scopes: JSON.stringify(input.scopes),
      created_at: createdAt,
      expires_at: expiresAt,
      last_used_at: null,
      revoked_at: null,
    })
    .execute();
  return { id, raw, expiresAt };
}

/** Validates a raw token against a required scope; touches last_used_at on success. */
export async function validateToken(
  db: Db,
  raw: string,
  requiredScope: TokenScope,
  sourceIp?: string | null
): Promise<Selectable<ApiTokensTable> | null> {
  if (!raw) return null;
  const row = await db
    .selectFrom("api_tokens")
    .selectAll()
    .where("token_hash", "=", hashToken(raw))
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  if (!row) return null;
  if (isExpired(row.expires_at)) return null;
  if (!parseScopes(row.scopes).includes(requiredScope)) return null;
  // a disabled account's tokens stop with it (TODO 322); a missing owner fails closed too
  const owner = await db
    .selectFrom("users")
    .select(["disabled_at", "role"])
    .where("id", "=", row.user_id)
    .executeTakeFirst();
  if (!owner || owner.disabled_at) return null;
  // D7: the owner's current role must still allow the scope (a demotion ends the token).
  if (!roleMayIssueScope(owner.role, requiredScope)) return null;
  // D15: like sessions.last_seen_at, last_used_at is touched at most once a minute — a busy compat
  // client (Seerr polls every few seconds) must not turn every read into a DB write.
  const now = nowIso();
  const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : Number.NaN;
  if (!Number.isFinite(lastUsed) || new Date(now).getTime() - lastUsed > TOKEN_TOUCH_INTERVAL_MS) {
    await db
      .updateTable("api_tokens")
      .set({ last_used_at: now, last_used_ip: sourceIp && sourceIp.length <= 64 && isIP(sourceIp) !== 0 ? sourceIp : null })
      .where("id", "=", row.id)
      .where("last_used_at", row.last_used_at === null ? "is" : "=", row.last_used_at)
      .execute();
  }
  return row;
}

/** Minimum interval between two last_used_at writes for one token (D15). */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;

/**
 * Revoke every live token of `userId` carrying a scope `role` may not issue. Called inside the
 * role-change transaction so a demotion and its token revocation commit together (D7).
 */
export async function revokeTokensBeyondRole(
  db: Db,
  userId: string,
  role: UserRole
): Promise<number> {
  const rows = await db
    .selectFrom("api_tokens")
    .select(["id", "scopes"])
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .execute();
  const ids = rows
    .filter((row) => parseScopes(row.scopes).some((scope) => !roleMayIssueScope(role, scope)))
    .map((row) => row.id);
  if (ids.length === 0) return 0;
  await db
    .updateTable("api_tokens")
    .set({ revoked_at: nowIso() })
    .where("id", "in", ids)
    .where("revoked_at", "is", null)
    .execute();
  return ids.length;
}

/**
 * FE121: revoke one person's own live tokens that carry exactly `scope` and nothing else (the
 * personal calendar feed). Never touches another person's tokens or a broader token.
 */
export async function revokeOwnScopedTokens(
  db: Db,
  userId: string,
  scope: TokenScope
): Promise<number> {
  const rows = await db
    .selectFrom("api_tokens")
    .select(["id", "scopes"])
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .execute();
  const ids = rows
    .filter((row) => {
      const scopes = parseScopes(row.scopes);
      return scopes.length === 1 && scopes[0] === scope;
    })
    .map((row) => row.id);
  if (ids.length === 0) return 0;
  await db
    .updateTable("api_tokens")
    .set({ revoked_at: nowIso() })
    .where("id", "in", ids)
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .execute();
  return ids.length;
}

export async function revokeToken(db: Db, id: string): Promise<void> {
  await db.updateTable("api_tokens").set({ revoked_at: nowIso() }).where("id", "=", id).execute();
}

export async function listTokens(db: Db): Promise<
  {
    id: string;
    name: string;
    scopes: string[];
    createdAt: string;
    expiresAt: string | null;
    expired: boolean;
    lastUsedAt: string | null;
    lastUsedIp: string | null;
    revokedAt: string | null;
  }[]
> {
  const rows = await db
    .selectFrom("api_tokens")
    .selectAll()
    .orderBy("created_at", "desc")
    .execute();
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    scopes: parseScopes(r.scopes),
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    expired: isExpired(r.expires_at, now),
    lastUsedAt: r.last_used_at,
    lastUsedIp: r.last_used_ip,
    revokedAt: r.revoked_at,
  }));
}
