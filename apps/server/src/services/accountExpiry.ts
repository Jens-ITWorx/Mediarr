/**
 * FE072 — subscriptions that are about to end. Only dates a provider's own API reports are used
 * (today: Real-Debrid premium via its /user call); every other client, usenet block account or
 * indexer VIP status is "unknown" because no integration reports it, and is never guessed.
 */
export const EXPIRY_WARNING_DAYS = 14;

export type AccountExpiry =
  | { state: "unknown" }
  | { state: "ok"; expiresAt: string; daysLeft: number }
  | { state: "soon"; expiresAt: string; daysLeft: number }
  | { state: "expired"; expiresAt: string; daysLeft: 0 };

/** Pure: whole days left (rounded down) and whether that is inside the warning window. */
export function accountExpiry(expiresAt: string | null | undefined, now: Date): AccountExpiry {
  const at = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(at)) return { state: "unknown" };
  const iso = new Date(at).toISOString();
  const left = at - now.getTime();
  if (left <= 0) return { state: "expired", expiresAt: iso, daysLeft: 0 };
  const daysLeft = Math.floor(left / 86_400_000);
  return { state: daysLeft < EXPIRY_WARNING_DAYS ? "soon" : "ok", expiresAt: iso, daysLeft };
}
