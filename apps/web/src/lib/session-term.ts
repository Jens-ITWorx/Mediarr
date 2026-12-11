/**
 * SN085: how long a sign-in on this device lasts. The server issues every session with a fixed
 * 30-day expiry (apps/server/src/services/sessions.ts, SESSION_TTL_MS); it is never extended by use.
 */
export const SESSION_TERM_DAYS = 30;

/**
 * Whole days left before a session's recorded expiry, or null when the instant is unreadable so
 * an unknown expiry is never shown as a comfortable term. An expired session reads 0.
 */
export function sessionDaysLeft(expiresAt: string | null | undefined, now: number): number | null {
  if (typeof expiresAt !== "string") return null;
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 86_400_000));
}
