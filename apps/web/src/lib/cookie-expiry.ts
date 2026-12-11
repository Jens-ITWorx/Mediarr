/**
 * ST075: how close a pasted provider cookie is to expiring. Mirrors the server's warning window
 * (one day) so the provider card and the Attention notification agree.
 */
export const COOKIE_EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;

export type CookieExpiryState = "unknown" | "ok" | "soon" | "expired";

export function cookieExpiryState(expiresAt: string | null | undefined, now: Date): CookieExpiryState {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(at)) return "unknown";
  const left = at - now.getTime();
  return left <= 0 ? "expired" : left <= COOKIE_EXPIRY_WARNING_MS ? "soon" : "ok";
}

/**
 * A `datetime-local` value (browser-local wall time, no zone) as an ISO instant, or null when the
 * field is empty or not a real moment.
 */
export function dateTimeLocalToIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}
